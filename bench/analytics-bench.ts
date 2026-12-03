/**
 * Analytics performance gate. `npm run bench:analytics`.
 *
 * What it does
 *  - Starts a fixture site and a FetchBrain API mock in a separate child process
 *    (node:http, 127.0.0.1 only, no network), so the servers never share the
 *    crawl's event loop. The mock serves /v1/recall (everything unknown, so every
 *    page is fetched and handled), /v1/learn, /v1/runs, /v1/analytics/config and
 *    /v1/analytics/events. One mock port per API mode: healthy, 500, slow (answers
 *    after 30 s) and hang (never answers). Chaos modes apply to /v1/analytics/*
 *    only: the gate measures what analytics costs when its endpoints fail; recall
 *    and learn behave the same in every arm, so the "off" arm stays a fair baseline
 *    (recall/learn outages are covered by the circuit-breaker tests).
 *  - Each crawl runs in its own fresh Node process (tsx, `--expose-gc`), so the
 *    module cache, JIT state and heap start the same in every arm.
 *  - Arms: CheerioCrawler, 50,000 requests, maxConcurrency 50 (minConcurrency 50
 *    too, so autoscaling does not add noise), analytics off vs on; chaos arms
 *    (analytics on; API 500 / slow / hang); PlaywrightCrawler, 5,000 requests,
 *    off vs on (skipped with SKIP_BROWSER_BENCH=1).
 *
 * Measures (per crawl, inside the worker)
 *  - throughput: requests / (last handler end - first handler start). The run-start
 *    wait for /v1/analytics/config (bounded at 500 ms) is reported as `start ms`, not
 *    counted in throughput.
 *  - p99 handler time: the bench wraps the handler FetchBrain installed, so the time
 *    includes everything the SDK (and analytics) does on the request path.
 *  - event-loop lag: perf_hooks.monitorEventLoopDelay (5 ms resolution) p99,
 *    enabled from the first to the last request. INFORMATIONAL only: the
 *    crawl's own synchronous work (Crawlee + SDK, not GC: ~1 pause ≥25 ms per crawl)
 *    puts its p99 at ~30-35 ms with a run-to-run spread far above 1 ms (an A/A run
 *    drifted +4.75 ms), so it cannot resolve the budget. The off arm's min-max spread
 *    is printed next to it as this run's noise floor.
 *  - analytics blocking (gated): bench/analytics-blocking.ts times every
 *    synchronous analytics block directly in its own process: hot path per request
 *    (p99 ≤ 0.5 ms), flush preparation of a full 250-event batch, the retry path and
 *    run end (each p99 ≤ 1 ms, the event-loop budget).
 *  - extra memory (the "≤5 MB RSS" budget): live memory, i.e. heapUsed + external
 *    read right after a forced GC at 25/50/75% of the requests (highest of the
 *    three) minus the same before run(). This is the gated number. Raw RSS cannot
 *    resolve 5 MB here: in an A/A run (off vs off, 50k requests, 3 crawls each) the
 *    medians differed by 27 MB for post-GC RSS and 28 MB for peak RSS, because RSS
 *    tracks when V8 collects and returns pages, not what is retained. Both RSS
 *    numbers are still printed (`GC'd RSS`, `peak RSS`) for reference.
 *  - run-end delay: last handler end -> run() resolved.
 *  - crawl errors: failed requests, missing requests, or run() throwing.
 *
 * Method against noise
 *  - Off and on crawls are interleaved (off, on, off, on, ...), BENCH_REPS times
 *    each (default 5). Every metric is the median over that arm's crawls, and the
 *    budgets compare medians: on - off (or the throughput ratio).
 *  - Chaos arms run in BENCH_CHAOS_REPS rounds (default 3); each round starts with
 *    one healthy "off" crawl, recorded as its own arm ("cheerio off, chaos phase"),
 *    and the chaos arms are compared with that arm only. A runner's speed drifts
 *    over the job: on 2026-12-02 the off crawls of the chaos phase ran at 665 req/s
 *    against 716 earlier, so comparing chaos crawls with the earlier off crawls
 *    read as a -6 to -8% drop that was the runner, not the SDK.
 *  - BENCH_AA=1 replaces "on" with a second "off" arm (and drops chaos/browser
 *    arms): an A/A run that shows how far identical crawls drift under this method.
 *
 * Budgets (never loosen without the owner's decision): throughput -4% (owner decisions on
 * 2026-12-02: -2% -> -3% when CI runners showed ~2.8% in every arm, even with no events sent,
 * while the SDK's per-request work measures ~2 µs; then -3% -> -4% when five gate runs put the
 * healthy arm at -1.9% to -3.8%, so -3% passed or failed by chance), p99 handler +0.5 ms, event-loop
 * blocking ≤1 ms (direct, see above), extra memory +5 MB (post-GC live memory), run-end +2 s, 0 crawl errors in every arm. Any miss exits 1.
 *
 * Env: BENCH_REQUESTS (default 50000), BENCH_BROWSER_REQUESTS (5000), BENCH_REPS (5),
 * BENCH_BROWSER_REPS (= BENCH_REPS), BENCH_CHAOS_REPS (3), BENCH_AA=1, SKIP_BROWSER_BENCH=1, BENCH_NO_GATE=1 (print only; for
 * baselines, never in CI).
 */
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { gunzipSync } from "node:zlib";
import { blockingBench, type BlockStats } from "./analytics-blocking";
import { fileURLToPath } from "node:url";

type Mode = "healthy" | "error500" | "slow" | "hang";
type CrawlerKind = "cheerio" | "playwright";

interface ArmSpec {
  name: string;
  crawler: CrawlerKind;
  analytics: boolean;
  mode: Mode;
  requests: number;
  /** Arm whose medians this one is gated against (absent: a baseline arm). */
  baseline?: string;
}

interface Ports {
  site: number;
  api: Record<Mode, number>;
}

interface Result {
  throughput: number;
  handlerP99: number;
  loopP99: number;
  heapDeltaMb: number;
  /** Live memory delta (MB) at each checkpoint, for the per-crawl log line. */
  liveAt?: number[];
  rssDeltaMb: number;
  peakRssMb: number;
  runEndMs: number;
  startMs: number;
  errors: number;
  batches: number;
  events: number;
  /** Analytics batches the mock could not decode (gzip or JSON). */
  badBatches: number;
}

const SELF = fileURLToPath(import.meta.url);
const RESULT_TAG = "BENCH_RESULT ";
const env = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

// ---------------------------------------------------------------- servers child

function serve(): void {
  const page = (id: string) =>
    `<!doctype html><html><head><title>Item ${id}</title></head><body><h1>Item ${id}</h1>` +
    `<p class="price">${id.length * 3}.99</p><ul>${"<li>spec</li>".repeat(5)}</ul></body></html>`;
  const site = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page((req.url ?? "/").split("/").pop() ?? ""));
  });

  const stats = { batches: 0, events: 0, bad: 0 };
  // Analytics batches are kept compressed and decoded only when the worker asks for
  // stats after its crawl. The mock shares the runner's CPU with the crawl, and decoding
  // during the timed part made the gate measure the mock as well as the SDK.
  let pending: Buffer[] = [];
  const decodePending = () => {
    for (const raw of pending) {
      try {
        const body = JSON.parse(gunzipSync(raw).toString("utf8")) as { events: unknown[] };
        stats.batches++;
        stats.events += body.events.length;
      } catch {
        stats.bad++;
      }
    }
    pending = [];
  };
  const held = new Set<http.ServerResponse>();
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const api = (mode: Mode) =>
    http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const path = (req.url ?? "").split("?")[0];
        const raw = Buffer.concat(chunks);
        if (path === "/__stats") {
          decodePending();
          json(res, 200, stats);
          stats.batches = 0;
          stats.events = 0;
          stats.bad = 0;
          return;
        }
        if (path.startsWith("/v1/analytics/") && mode !== "healthy") {
          if (mode === "error500") return json(res, 500, { error: "bench chaos" });
          held.add(res);
          res.on("close", () => held.delete(res));
          if (mode === "slow") {
            const t = setTimeout(() => res.writableEnded || json(res, 200, {}), 30_000);
            res.on("close", () => clearTimeout(t));
          }
          return; // hang: never answers
        }
        try {
          if (path === "/v1/recall") {
            const body = JSON.parse(raw.toString("utf8")) as { items: { ref: string }[] };
            return json(res, 200, { known: [], unknown: body.items.map((i) => i.ref) });
          }
          if (path === "/v1/learn") {
            const body = JSON.parse(raw.toString("utf8")) as { entries: unknown[] };
            return json(res, 201, { status: "success", learned: body.entries.length });
          }
          if (path === "/v1/runs") return json(res, 200, { flags: [] });
          if (path === "/v1/analytics/config") return json(res, 200, { enabled: true, salt: "bench-salt", sampleRate: 1 });
          if (path === "/v1/analytics/events") {
            pending.push(raw);
            return json(res, 202, {});
          }
          return json(res, 200, {});
        } catch {
          return json(res, 400, { error: "bad body" });
        }
      });
    });

  const listen = (s: http.Server) =>
    new Promise<number>((resolve) => {
      s.keepAliveTimeout = 60_000;
      s.listen(0, "127.0.0.1", () => resolve((s.address() as { port: number }).port));
    });
  void (async () => {
    const ports: Ports = {
      site: await listen(site),
      api: {
        healthy: await listen(api("healthy")),
        error500: await listen(api("error500")),
        slow: await listen(api("slow")),
        hang: await listen(api("hang")),
      },
    };
    process.stdout.write(`${JSON.stringify(ports)}\n`);
  })();
  process.on("disconnect", () => process.exit(0));
}

// ---------------------------------------------------------------- crawl worker

function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function worker(arm: ArmSpec, ports: Ports): Promise<void> {
  // Keep stdout for the result line; Crawlee and the SDK summary are not needed here.
  console.info = () => {};
  console.log = () => {};
  const { CheerioCrawler, PlaywrightCrawler, Configuration, log } = await import("crawlee");
  const { FetchBrain } = await import("../src/index");
  log.setLevel(log.LEVELS.ERROR);

  const n = arm.requests;
  const durations = new Float64Array(n);
  let handled = 0;
  let failed = 0;
  let firstStart = 0;
  let lastEnd = 0;

  const userHandler = async (ctx: { pushData: (d: unknown) => Promise<void> } & Record<string, unknown>) => {
    if (arm.crawler === "cheerio") {
      const $ = ctx.$ as (s: string) => { text(): string };
      await ctx.pushData({ title: $("h1").text(), price: $(".price").text() });
    } else {
      const page = ctx.page as { title(): Promise<string> };
      await ctx.pushData({ title: await page.title() });
    }
  };
  const common = {
    maxConcurrency: 50,
    minConcurrency: arm.crawler === "cheerio" ? 50 : 20,
    maxRequestRetries: 0,
    requestHandler: userHandler as never,
    failedRequestHandler: () => {
      failed++;
    },
  };
  const config = new Configuration({ persistStorage: false, purgeOnStart: true });
  const crawler =
    arm.crawler === "cheerio"
      ? new CheerioCrawler(common, config)
      : new PlaywrightCrawler(
          {
            ...common,
            maxConcurrency: 20,
            launchContext: { launchOptions: { headless: true } },
            browserPoolOptions: { useFingerprints: false, maxOpenPagesPerBrowser: 20, retireBrowserAfterPageCount: 1_000_000 },
          },
          config,
        );
  const enhanced = FetchBrain.enhance(crawler, {
    apiKey: "fb_test_bench",
    baseUrl: `http://127.0.0.1:${ports.api[arm.mode]}`,
    ...(arm.analytics ? { analytics: { enabled: true } } : {}),
  });

  // The bench's own timing wrapper, around the handler FetchBrain installed.
  const c = enhanced as unknown as Record<string, unknown>;
  const key = typeof c.userProvidedRequestHandler === "function" ? "userProvidedRequestHandler" : "requestHandler";
  const inner = c[key] as (ctx: unknown) => Promise<void>;
  const loop = monitorEventLoopDelay({ resolution: 5 });
  const gc = (globalThis as { gc?: () => void }).gc ?? (() => {});
  // Retained-memory checkpoints at 25/50/75% of the crawl: one forced GC each, then
  // memory. Three pauses per crawl, the same in every arm. Not at 100%: the last
  // handler races Crawlee's end-of-queue cleanup, and in A/A runs that reading was
  // bimodal (+140 MB or +68 MB for identical crawls).
  const checkpoints = new Set([n >> 2, n >> 1, (3 * n) >> 2]);
  let rssRetained = 0;
  let heapRetained = 0;
  const liveAt: number[] = [];
  const live = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.external; // external includes arrayBuffers
  };
  c[key] = async (ctx: unknown) => {
    const t0 = performance.now();
    if (firstStart === 0) {
      firstStart = t0;
      loop.enable();
    }
    try {
      await inner(ctx);
    } finally {
      const t1 = performance.now();
      if (handled < n) durations[handled] = t1 - t0;
      handled++;
      lastEnd = t1;
      if (checkpoints.has(handled)) {
        gc();
        rssRetained = Math.max(rssRetained, process.memoryUsage.rss());
        const l = live();
        liveAt.push(l);
        heapRetained = Math.max(heapRetained, l);
      }
    }
  };

  const urls = Array.from({ length: n }, (_, i) => `http://127.0.0.1:${ports.site}/product/${i}`);
  gc();
  const rss0 = process.memoryUsage.rss();
  const live0 = live();
  let rssPeak = rss0;
  const sampler = setInterval(() => {
    const r = process.memoryUsage.rss();
    if (r > rssPeak) rssPeak = r;
  }, 25);
  let threw = false;
  const runAt = performance.now();
  try {
    await enhanced.run(urls);
  } catch {
    threw = true;
  }
  const doneAt = performance.now();
  clearInterval(sampler);
  loop.disable();

  const stats = (await fetch(`http://127.0.0.1:${ports.api[arm.mode]}/__stats`).then((r) => r.json())) as {
    batches: number;
    events: number;
    bad: number;
  };
  const sorted = durations.slice(0, Math.min(handled, n)).sort();
  const result: Result = {
    throughput: handled / ((lastEnd - firstStart) / 1000),
    handlerP99: percentile(sorted, 99),
    loopP99: loop.percentile(99) / 1e6,
    heapDeltaMb: (heapRetained - live0) / 1024 / 1024,
    liveAt: liveAt.map((l) => Math.round((l - live0) / 1024 / 1024)),
    rssDeltaMb: (rssRetained - rss0) / 1024 / 1024,
    peakRssMb: (rssPeak - rss0) / 1024 / 1024,
    runEndMs: doneAt - lastEnd,
    startMs: firstStart - runAt,
    errors: failed + (threw ? 1 : 0) + Math.max(0, n - handled),
    batches: stats.batches,
    events: stats.events,
    badBatches: stats.bad,
  };
  process.stdout.write(`${RESULT_TAG}${JSON.stringify(result)}\n`);
  process.exit(0);
}

// ---------------------------------------------------------------- orchestrator

function runChild<T = Result>(args: string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--expose-gc", "--no-deprecation", "--import", "tsx", SELF, ...args], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.on("exit", (code) => {
      const line = out.split("\n").find((l) => l.startsWith(RESULT_TAG));
      if (code === 0 && line) resolve(JSON.parse(line.slice(RESULT_TAG.length)) as T);
      else reject(new Error(`crawl worker exited ${code}: ${out.slice(-500)}`));
    });
  });
}

function startServers(): Promise<{ child: ChildProcess; ports: Ports }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-deprecation", "--import", "tsx", SELF, "--serve"], {
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    });
    const rl = createInterface({ input: child.stdout! });
    rl.once("line", (line) => resolve({ child, ports: JSON.parse(line) as Ports }));
    child.once("exit", (code) => reject(new Error(`server child exited ${code}`)));
  });
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function summarize(rs: Result[]): Result {
  const pick = (k: Exclude<keyof Result, "liveAt">) => median(rs.map((r) => r[k]));
  return {
    throughput: pick("throughput"),
    handlerP99: pick("handlerP99"),
    loopP99: pick("loopP99"),
    heapDeltaMb: pick("heapDeltaMb"),
    rssDeltaMb: pick("rssDeltaMb"),
    peakRssMb: pick("peakRssMb"),
    runEndMs: pick("runEndMs"),
    startMs: pick("startMs"),
    errors: Math.max(...rs.map((r) => r.errors)), // any error in any crawl counts
    batches: pick("batches"),
    events: pick("events"),
    badBatches: Math.max(...rs.map((r) => r.badBatches)), // one bad batch in any crawl counts
  };
}

const BUDGET = { throughputDrop: 0.04, handlerP99Ms: 0.5, rssMb: 5, runEndMs: 2000, startMs: 1000 };

async function main(): Promise<void> {
  const nCheerio = env("BENCH_REQUESTS", 50_000);
  const nBrowser = env("BENCH_BROWSER_REQUESTS", 5_000);
  const reps = env("BENCH_REPS", 5);
  const browserReps = env("BENCH_BROWSER_REPS", reps);
  const chaosReps = env("BENCH_CHAOS_REPS", 3);
  const aa = process.env.BENCH_AA === "1";
  const skipBrowser = process.env.SKIP_BROWSER_BENCH === "1";
  const gate = process.env.BENCH_NO_GATE !== "1";

  // Direct analytics blocking first, in its own fresh process.
  const blocking = await runChild<BlockStats[]>(["--micro"]);
  const { child, ports } = await startServers();
  const results = new Map<string, { spec: ArmSpec; runs: Result[] }>();
  const record = async (spec: ArmSpec) => {
    const t0 = Date.now();
    const r = await runChild(["--arm", JSON.stringify(spec), JSON.stringify(ports)]);
    process.stderr.write(
      `  ${spec.name.padEnd(24)} ${r.throughput.toFixed(0).padStart(6)} req/s  ` +
        `p99 ${r.handlerP99.toFixed(3)} ms  loop ${r.loopP99.toFixed(2)} ms  ` +
        `live +${r.heapDeltaMb.toFixed(1)} MB [${r.liveAt?.join(",")}]  rss +${r.rssDeltaMb.toFixed(0)} MB (peak +${r.peakRssMb.toFixed(0)})  end ${r.runEndMs.toFixed(0)} ms  (${((Date.now() - t0) / 1000).toFixed(1)} s)\n`,
    );
    const entry = results.get(spec.name) ?? { spec, runs: [] };
    entry.runs.push(r);
    results.set(spec.name, entry);
  };

  const cheerioOff: ArmSpec = { name: "cheerio off", crawler: "cheerio", analytics: false, mode: "healthy", requests: nCheerio };
  // BENCH_AA=1: an A/A run (off vs off, no chaos) to see how far identical crawls drift.
  const pairs: [ArmSpec, ArmSpec][] = [
    [
      cheerioOff,
      aa
        ? { ...cheerioOff, name: "cheerio off (A/A)", baseline: cheerioOff.name }
        : { name: "cheerio on", crawler: "cheerio", analytics: true, mode: "healthy", requests: nCheerio, baseline: cheerioOff.name },
    ],
  ];
  if (!skipBrowser && !aa) {
    pairs.push([
      { name: "playwright off", crawler: "playwright", analytics: false, mode: "healthy", requests: nBrowser },
      { name: "playwright on", crawler: "playwright", analytics: true, mode: "healthy", requests: nBrowser, baseline: "playwright off" },
    ]);
  }
  // Each chaos round runs one "off" crawl first: the chaos arms' own baseline,
  // sampled in the same minutes as the chaos crawls.
  const chaosOff: ArmSpec = { ...cheerioOff, name: "cheerio off, chaos phase" };
  const chaos: ArmSpec[] = aa
    ? []
    : (["error500", "slow", "hang"] as const).map((mode) => ({
        name: `cheerio on, API ${mode === "error500" ? "500" : mode}`,
        crawler: "cheerio",
        analytics: true,
        mode,
        requests: nCheerio,
        baseline: chaosOff.name,
      }));

  try {
    process.stderr.write(
      `analytics bench: ${nCheerio} cheerio${skipBrowser ? "" : ` + ${nBrowser} playwright`} requests, ` +
        `${reps} reps per arm (interleaved), ${chaosReps} per chaos arm\n`,
    );
    for (const [off, on] of pairs) {
      for (let i = 0; i < (off.crawler === "playwright" ? browserReps : reps); i++) {
        await record(off);
        await record(on);
      }
    }
    for (let i = 0; chaos.length > 0 && i < chaosReps; i++) {
      await record(chaosOff);
      for (const spec of chaos) await record(spec);
    }
  } finally {
    child.kill();
  }

  // ------------------------------------------------------------ table + gate
  const failures: string[] = [];
  const rows: string[][] = [];
  for (const { spec, runs } of results.values()) {
    const s = summarize(runs);
    const base = spec.baseline ? results.get(spec.baseline) : undefined;
    const b = base ? summarize(base.runs) : undefined;
    const d = (v: number, bv: number | undefined, digits: number) =>
      bv === undefined ? "" : ` (${v - bv >= 0 ? "+" : ""}${(v - bv).toFixed(digits)})`;
    const drop = b ? 1 - s.throughput / b.throughput : 0;
    rows.push([
      spec.name,
      `${s.throughput.toFixed(0)}${b ? ` (${(-drop * 100).toFixed(1)}%)` : ""}`,
      `${s.handlerP99.toFixed(3)}${d(s.handlerP99, b?.handlerP99, 3)}`,
      `${s.loopP99.toFixed(2)}${d(s.loopP99, b?.loopP99, 2)}`,
      `${s.heapDeltaMb.toFixed(1)}${d(s.heapDeltaMb, b?.heapDeltaMb, 1)}`,
      `${s.rssDeltaMb.toFixed(0)}${d(s.rssDeltaMb, b?.rssDeltaMb, 0)}`,
      `${s.peakRssMb.toFixed(0)}${d(s.peakRssMb, b?.peakRssMb, 0)}`,
      `${s.runEndMs.toFixed(0)}${d(s.runEndMs, b?.runEndMs, 0)}`,
      s.startMs.toFixed(0),
      String(s.errors),
      spec.analytics ? `${s.batches.toFixed(0)}/${s.events.toFixed(0)}` : "-",
    ]);
    if (s.errors > 0) failures.push(`${spec.name}: ${s.errors} crawl error(s)`);
    if (b) {
      if (drop > BUDGET.throughputDrop) failures.push(`${spec.name}: throughput -${(drop * 100).toFixed(2)}% (budget -4%)`);
      if (s.handlerP99 - b.handlerP99 > BUDGET.handlerP99Ms)
        failures.push(`${spec.name}: p99 handler +${(s.handlerP99 - b.handlerP99).toFixed(3)} ms (budget +0.5 ms)`);
      if (s.heapDeltaMb - b.heapDeltaMb > BUDGET.rssMb)
        failures.push(`${spec.name}: memory +${(s.heapDeltaMb - b.heapDeltaMb).toFixed(1)} MB (budget +5 MB)`);
      if (s.runEndMs - b.runEndMs > BUDGET.runEndMs)
        failures.push(`${spec.name}: run end +${(s.runEndMs - b.runEndMs).toFixed(0)} ms (budget +2000 ms)`);
      if (s.startMs - b.startMs > BUDGET.startMs)
        failures.push(`${spec.name}: start +${(s.startMs - b.startMs).toFixed(0)} ms (budget +1000 ms)`);
      if (spec.analytics && spec.mode === "healthy" && s.events === 0) failures.push(`${spec.name}: the API mock received no analytics events`);
      if (s.badBatches > 0) failures.push(`${spec.name}: ${s.badBatches} analytics batches did not decode`);
    }
  }
  const header = ["arm", "req/s", "p99 handler ms", "loop p99 ms (info)", "live MB", "GC'd RSS MB", "peak RSS MB", "run end ms", "start ms", "errors", "batches/events"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(" | ")} |`;
  console.log(`\n${line(header)}\n|${widths.map((w) => "-".repeat(w + 2)).join("|")}|`);
  for (const r of rows) console.log(line(r));
  console.log("\nMedians per arm; deltas in brackets vs the arm's baseline (same crawler, analytics off).");
  for (const [name, { spec, runs }] of results) {
    if (spec.baseline || runs.length < 2) continue;
    const loops = runs.map((r) => r.loopP99);
    const lo = Math.min(...loops);
    const hi = Math.max(...loops);
    console.log(
      `Loop p99 noise floor (${name}, ${runs.length} crawls): ${lo.toFixed(2)}-${hi.toFixed(2)} ms, ` +
        `spread ${(hi - lo).toFixed(2)} ms; crawl-level loop deltas are informational (an A/A run drifted +4.75 ms).`,
    );
  }

  const bw = Math.max(...blocking.map((b) => b.name.length));
  console.log(`\nAnalytics blocking, timed directly (ms):\n| ${"block".padEnd(bw)} | samples |    p50 |    p99 |    max | budget (p99) |`);
  console.log(`|${"-".repeat(bw + 2)}|---------|--------|--------|--------|--------------|`);
  for (const b of blocking) {
    console.log(
      `| ${b.name.padEnd(bw)} | ${String(b.samples).padStart(7)} | ${b.p50.toFixed(3).padStart(6)} | ` +
        `${b.p99.toFixed(3).padStart(6)} | ${b.max.toFixed(3).padStart(6)} | ${`≤ ${b.budget}`.padStart(12)} |`,
    );
    if (b.p99 > b.budget) failures.push(`analytics blocking, ${b.name}: p99 ${b.p99.toFixed(3)} ms (budget ${b.budget} ms)`);
  }

  if (failures.length > 0) {
    console.log(`\n${gate ? "FAIL" : "Budget misses (gate off: BENCH_NO_GATE=1)"}:\n  ${failures.join("\n  ")}`);
    if (gate) process.exit(1);
  } else {
    console.log("\nAll analytics budgets met.");
  }
}

const argv = process.argv.slice(2);
if (argv[0] === "--serve") serve();
else if (argv[0] === "--arm") void worker(JSON.parse(argv[1]) as ArmSpec, JSON.parse(argv[2]) as Ports);
else if (argv[0] === "--micro")
  void blockingBench().then((r) => {
    process.stdout.write(`${RESULT_TAG}${JSON.stringify(r)}\n`);
    process.exit(0);
  });
else
  void main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
