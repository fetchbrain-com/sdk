/**
 * Run-level profile reports: field names and counts (never values) go to
 * POST /v1/profiles at run end, hourly on long runs, and on abort/migration.
 * Real Crawlee against a local fixture server; the SDK's API traffic goes to a stubbed fetch.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain, pushData as fbPushData, getCurrentContext } from "../src/enhance";
import { FetchBrainClient, describeDrift } from "../src/client";

type Rec = Record<string, unknown>;

interface FakeApiOpts {
  known?: boolean;
  profileStatus?: number;
  profileReply?: Rec;
  profileDelayMs?: number;
}

function fakeApi(opts: FakeApiOpts = {}) {
  const profiles: any[] = [];
  const runReports: any[] = [];
  const learns: any[] = [];
  const recalls: any[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (path === "/v1/profiles") {
      profiles.push({ body, raw: init?.body as string });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (opts.profileDelayMs) await new Promise((r) => setTimeout(r, opts.profileDelayMs));
        return new Response(JSON.stringify(opts.profileReply ?? { drift: [] }), { status: opts.profileStatus ?? 200 });
      } finally {
        inFlight--;
      }
    }
    if (path === "/v1/runs") runReports.push(body);
    if (path === "/v1/recall") {
      recalls.push(body);
      const refs: string[] = body.items.map((i: { ref: string }) => i.ref);
      return new Response(
        JSON.stringify(
          opts.known ? { known: refs.map((ref) => ({ ref, data: { remembered: 1 } })), unknown: [] } : { known: [], unknown: refs },
        ),
        { status: 200 },
      );
    }
    if (path === "/v1/learn") {
      learns.push(body);
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  return { profiles, runReports, learns, recalls, fetchImpl, maxInFlight: () => maxInFlight };
}

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<html><body><h1>page</h1></body></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const storage = () => new Configuration({ persistStorage: false, purgeOnStart: true });

// Sentinel values that can never collide with a field name.
const SECRET = (n: number) => `VALUE_SENTINEL_${n}_zq9`;
const item = (n: number): Rec => ({ title: SECRET(n), price: 1000 + n, nested: { sku: SECRET(n + 500) } });

async function crawl(
  handler: (ctx: any, i: number) => Promise<void>,
  urls: number,
  extra: Record<string, unknown>,
  apiOpts: FakeApiOpts = {},
  label = "detail",
) {
  const api = fakeApi(apiOpts);
  vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
  let i = 0;
  const crawler = new CheerioCrawler(
    {
      requestHandler: async (ctx) => handler(ctx, i++),
      maxRequestRetries: 0,
      maxConcurrency: 1,
    },
    storage(),
  );
  FetchBrain.enhance(crawler, { apiKey: "fb_test_key", scraper: "shop", ...extra });
  await crawler.run(Array.from({ length: urls }, (_, n) => ({ url: `${base}/p${n}`, label })));
  return { api, crawler };
}

const totalOf = (profiles: any[], label = "detail") =>
  profiles.reduce((s, p) => s + (p.body.report.profiles[label]?.total ?? 0), 0);

describe("profile reports in a crawl", () => {
  it("a run pushing 25 items sends exactly one report at run end, with counts and no values", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async (ctx, i) => ctx.pushData(Array.from({ length: 5 }, (_, k) => item(i * 5 + k))), 5, {});
    expect(api.profiles).toHaveLength(1);
    const body = api.profiles[0].body;
    expect(body.report.profiles.detail.total).toBe(25);
    expect(body.report.profiles.detail.fields.title).toEqual({ filled: 25, type: "string" });
    expect(body.report.profiles.detail.fields["nested.sku"]).toEqual({ filled: 25, type: "string" });
    expect(body.report.breaches).toEqual([]);
    // Same run id as the run report.
    expect(api.runReports).toHaveLength(1);
    expect(body.runId).toBe(api.runReports[0].runId);
    // No value of any record leaves the process in the profile report.
    expect(api.profiles[0].raw).not.toMatch(/VALUE_SENTINEL/);
    // Values only within the report (the run id is random and may contain any digits).
    expect(JSON.stringify(api.profiles[0].body.report)).not.toMatch(/10[0-2]\d/);
  });

  it("sends nothing when no records were pushed", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async () => {}, 2, {});
    expect(api.profiles).toHaveLength(0);
    expect(api.runReports).toHaveLength(1);
  });

  it("profiles: false sends nothing", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async (ctx, i) => ctx.pushData(item(i)), 2, { profiles: false });
    expect(api.profiles).toHaveLength(0);
    expect(api.learns).toHaveLength(1);
  });

  it("a 500 from /v1/profiles does not fail the run", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async (ctx, i) => ctx.pushData(item(i)), 2, {}, { profileStatus: 500 });
    expect(api.profiles).toHaveLength(1);
    expect(api.runReports).toHaveLength(1);
    expect(api.runReports[0].status).toBe("succeeded");
  });

  it("counts each record once with learning on, across push paths", { timeout: 30_000 }, async () => {
    const { api } = await crawl(
      async (ctx, i) => {
        await ctx.pushData([item(i), item(i + 10)]);
        await fbPushData(item(i + 20), await ctx.crawler.getDataset());
        await ctx.crawler.pushData(item(i + 30)); // captured push (crawler.pushData)
      },
      3,
      { captureDatasetPushes: true },
    );
    expect(totalOf(api.profiles)).toBe(12);
    expect(api.learns.flatMap((l) => l.entries)).toHaveLength(3);
  });

  it("a page re-scraped while known (alwaysRun) is profiled but not learned", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async (ctx, i) => ctx.pushData([item(i), item(i + 1)]), 2, { alwaysRun: true }, { known: true });
    expect(api.learns).toHaveLength(0);
    expect(totalOf(api.profiles)).toBe(4);
  });

  it("learning: false without a profiles option sends no profile", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async (ctx, i) => ctx.pushData(item(i)), 3, { learning: false, recall: false });
    expect(api.learns).toHaveLength(0);
    expect(api.profiles).toHaveLength(0);
  });

  it("learning: false with profiles: true profiles every page", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async (ctx, i) => ctx.pushData(item(i)), 3, { learning: false, recall: false, profiles: true });
    expect(api.learns).toHaveLength(0);
    expect(totalOf(api.profiles)).toBe(3);
  });

  it("skipLabels pages stay fully bypassed by default: not profiled, handler untouched", { timeout: 30_000 }, async () => {
    const seen: unknown[] = [];
    const { api } = await crawl(
      async (ctx, i) => {
        seen.push(getCurrentContext());
        await ctx.pushData(item(i));
      },
      2,
      { skipLabels: ["detail"] },
    );
    expect(seen).toEqual([undefined, undefined]);
    expect(api.recalls).toHaveLength(0);
    expect(api.learns).toHaveLength(0);
    expect(api.profiles).toHaveLength(0);
  });

  it("skipLabels pages are profiled with profiles: true (analytics off)", { timeout: 30_000 }, async () => {
    const { api } = await crawl(async (ctx, i) => ctx.pushData(item(i)), 2, { skipLabels: ["detail"], profiles: true });
    expect(api.recalls).toHaveLength(0);
    expect(api.learns).toHaveLength(0);
    expect(totalOf(api.profiles)).toBe(2);
  });

  it("isError records are not profiled (and errors are counted once, in the run report)", { timeout: 30_000 }, async () => {
    const { api } = await crawl(
      async (ctx, i) => ctx.pushData([item(i), { __err: true }]),
      2,
      { isError: (r: Rec) => r.__err === true },
    );
    expect(totalOf(api.profiles)).toBe(2);
    expect(JSON.stringify(api.profiles[0].body)).not.toContain("__err");
    expect(api.runReports[0].errors).toEqual({ error: 2 });
  });

  it("pushes to an unlisted named dataset are not profiled", { timeout: 30_000 }, async () => {
    const { api } = await crawl(
      async (ctx, i) => {
        await ctx.pushData(item(i));
        await ctx.pushData({ other: SECRET(i) }, "side-dataset");
      },
      2,
      { captureDatasetPushes: true },
    );
    expect(totalOf(api.profiles)).toBe(2);
    expect(api.profiles[0].raw).not.toContain("other");
  });

  it("drift items returned are logged with describeDrift", { timeout: 30_000 }, async () => {
    const warn = vi.spyOn(console, "warn");
    const drift = { label: "detail", field: "price", kind: "contract", from: 0.9, to: 0.5 };
    await crawl(async (ctx, i) => ctx.pushData(item(i)), 1, {}, { profileReply: { drift: [drift] } });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes(describeDrift(drift as any)))).toBe(true);
    expect(describeDrift(drift as any)).toContain("contract [detail] price: filled 50% (min 90%)");
  });

  it("an abort-time flush, then the run-end flush, never overlap and together count every record", { timeout: 60_000 }, async () => {
    let crawlerRef: any;
    const api = fakeApi({ profileDelayMs: 30 });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    let i = 0;
    const crawler = new CheerioCrawler(
      {
        requestHandler: async (ctx) => {
          const n = i++;
          if (n === 1) {
            crawlerRef.events.emit("aborting");
            await new Promise((r) => setTimeout(r, 50));
          }
          await ctx.pushData([item(n), item(n + 1), item(n + 2)]);
        },
        maxRequestRetries: 0,
        maxConcurrency: 1,
      },
      storage(),
    );
    crawlerRef = crawler;
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", scraper: "shop" });
    const running = crawler.run([0, 1, 2].map((n) => ({ url: `${base}/a${n}`, label: "detail" })));
    await vi.waitFor(() => expect(api.profiles.length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    await new Promise((r) => setTimeout(r, 200));
    await crawler.autoscaledPool?.abort();
    await running;
    expect(api.profiles.length).toBe(2);
    expect(api.profiles[0].body.report.profiles.detail.total).toBe(3);
    expect(totalOf(api.profiles)).toBe(6);
    expect(api.maxInFlight()).toBe(1);
    expect(new Set(api.profiles.map((p) => p.body.runId)).size).toBe(1);
  });
});

describe("FetchBrainClient profiles", () => {
  const client = (extra: Record<string, unknown> = {}) => new FetchBrainClient({ apiKey: "fb_test_key", ...extra } as any);

  it("sends an hourly report on a long run and a final one at run end", async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const c = client();
    c.beginProfileRun("run-1");
    c.profile("detail", [item(1), item(2)]);
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    expect(api.profiles).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(api.profiles).toHaveLength(1);
    expect(api.profiles[0].body.report.profiles.detail.total).toBe(2);
    // Nothing new: the next hour sends nothing.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(api.profiles).toHaveLength(1);
    c.profile("detail", [item(3)]);
    await c.flushProfiles();
    c.endProfileRun();
    expect(api.profiles).toHaveLength(2);
    expect(api.profiles[1].body.report.profiles.detail.total).toBe(1);
    expect(api.profiles.every((p) => p.body.runId === "run-1")).toBe(true);
    // The hourly timer is gone after the run.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("overPlan logs once per run", async () => {
    const api = fakeApi({ profileReply: { drift: [], overPlan: true } });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const warn = vi.spyOn(console, "warn");
    const c = client();
    const overPlanWarnings = () => warn.mock.calls.filter((call) => /plan/i.test(String(call[0]))).length;
    c.beginProfileRun("run-1");
    c.profile("detail", [item(1)]);
    await c.flushProfiles();
    c.profile("detail", [item(2)]);
    await c.flushProfiles();
    c.endProfileRun();
    expect(api.profiles).toHaveLength(2);
    expect(overPlanWarnings()).toBe(1);
    c.beginProfileRun("run-2");
    c.profile("detail", [item(3)]);
    await c.flushProfiles();
    c.endProfileRun();
    expect(overPlanWarnings()).toBe(2);
  });

  it("concurrent flushes are serialized and keep every record", async () => {
    const api = fakeApi({ profileDelayMs: 20 });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const c = client();
    c.beginProfileRun("run-1");
    c.profile("detail", [item(1)]);
    const a = c.flushProfiles();
    c.profile("detail", [item(2), item(3)]);
    const b = c.flushProfiles();
    await Promise.all([a, b]);
    c.endProfileRun();
    expect(api.maxInFlight()).toBe(1);
    expect(totalOf(api.profiles)).toBe(3);
  });

  it("keeps the data when the breaker is open, and sends nothing then", async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const c = client();
    c.beginProfileRun("run-1");
    c.profile("detail", [item(1)]);
    vi.spyOn((c as any).circuitBreaker, "isOpen").mockReturnValue(true);
    await c.flushProfiles();
    expect(api.profiles).toHaveLength(0);
    vi.mocked((c as any).circuitBreaker.isOpen).mockReturnValue(false);
    await c.flushProfiles();
    c.endProfileRun();
    expect(totalOf(api.profiles)).toBe(1);
  });

  it("learn() itself never profiles; profile() skips isError records", async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const c = client({ isError: (r: Rec) => r.bad === true });
    c.beginProfileRun("run-1");
    await c.learn({ url: "https://example.com/a" }, item(1));
    await c.flushLearnBatch();
    await c.flushProfiles();
    expect(api.profiles).toHaveLength(0);
    c.profile("detail", [item(1), { bad: true }]);
    await c.flushProfiles();
    c.endProfileRun();
    expect(totalOf(api.profiles)).toBe(1);
  });

  it("sends contracts' breaches and build with the report", async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const c = client({ contracts: { detail: { required: ["gtin"] } } });
    c.beginProfileRun("run-1");
    c.profile("detail", Array.from({ length: 20 }, (_, n) => item(n)));
    await c.flushProfiles();
    c.endProfileRun();
    expect(api.profiles[0].body.report.breaches).toEqual([
      { label: "detail", field: "gtin", kind: "required_missing", fill: 0, min: 1 },
    ]);
  });
});

describe("FetchBrainClient profile retries and run bounds", () => {
  const client = () => new FetchBrainClient({ apiKey: "fb_test_key" } as any);

  it("a failed report is merged back and sent with the next flush", async () => {
    let status = 500;
    const api = fakeApi();
    const sent: any[] = [];
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (input: any, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/profiles") {
        sent.push({ body: JSON.parse(init!.body as string), status });
        return new Response(JSON.stringify({ drift: [] }), { status });
      }
      return api.fetchImpl(input, init);
    }) as any);
    const c = client();
    c.beginProfileRun("run-1");
    c.profile("detail", [item(1), item(2)]);
    await c.flushProfiles();
    status = 200;
    c.profile("detail", [item(3)]);
    await c.flushProfiles();
    c.endProfileRun();
    expect(sent).toHaveLength(2);
    expect(sent[1].body.report.profiles.detail.total).toBe(3);
    expect(sent[1].body.report.profiles.detail.fields.title).toEqual({ filled: 3, type: "string" });
  });

  it("a refused report (400) is not sent again", async () => {
    const sent: number[] = [];
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (_input: any, init?: RequestInit) => {
      sent.push(JSON.parse(init!.body as string).report.profiles.detail.total);
      return new Response(JSON.stringify({ error: "bad" }), { status: 400 });
    }) as any);
    const c = client();
    c.beginProfileRun("run-1");
    c.profile("detail", [item(1)]);
    await c.flushProfiles();
    c.profile("detail", [item(2)]);
    await c.flushProfiles();
    c.endProfileRun();
    expect(sent).toEqual([1, 1]);
  });

  it("records arriving after an enhanced run ended are ignored (no manual timer or run id)", async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const c = client();
    c.beginProfileRun("run-1");
    await c.flushProfiles();
    c.endProfileRun();
    c.profile("detail", [item(1)]);
    expect(vi.getTimerCount()).toBe(0);
    await c.flushProfiles();
    expect(api.profiles).toHaveLength(0);
  });
});

describe("manual FetchBrain.learn", () => {
  it("each flush() starts a new run id for the next report", async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const fb = new FetchBrain({ apiKey: "fb_test_key" });
    await fb.learn({ url: "https://example.com/a", label: "detail" }, item(1));
    await fb.flush();
    await fb.learn({ url: "https://example.com/b", label: "detail" }, item(2));
    await fb.flush();
    expect(api.profiles).toHaveLength(2);
    expect(api.profiles[0].body.runId).not.toBe(api.profiles[1].body.runId);
  });

  it("learning: false profiles nothing unless profiles: true", async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const off = new FetchBrain({ apiKey: "fb_test_key", learning: false });
    await off.learn({ url: "https://example.com/a", label: "detail" }, item(1));
    await off.flush();
    expect(api.profiles).toHaveLength(0);
    const on = new FetchBrain({ apiKey: "fb_test_key", learning: false, profiles: true });
    await on.learn({ url: "https://example.com/a", label: "detail" }, item(1));
    await on.flush();
    expect(api.profiles).toHaveLength(1);
  });

  it("profiles the records, learns them, and flush() sends the report", async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const fb = new FetchBrain({ apiKey: "fb_test_key" });
    await fb.learn({ url: "https://example.com/a", label: "detail" }, [item(1), item(2)]);
    await fb.flush();
    expect(api.learns).toHaveLength(1);
    expect(api.profiles).toHaveLength(1);
    expect(api.profiles[0].body.report.profiles.detail.total).toBe(2);
    expect(typeof api.profiles[0].body.runId).toBe("string");
  });
});
