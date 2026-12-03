/**
 * Analytics records, fan-out, grouped errors, run events, context, buyer hash,
 * adaptive sampling and capture(). Real Crawlee against a local fixture server;
 * the SDK's API traffic goes to a stubbed fetch that gunzips analytics batches.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { CheerioCrawler, Configuration } from "crawlee";

const h = vi.hoisted(() => ({ collectors: [] as any[] }));

vi.mock("../src/analytics/collector", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/analytics/collector")>();
  class SpyCollector extends mod.Collector {
    constructor(...args: ConstructorParameters<typeof mod.Collector>) {
      super(...args);
      h.collectors.push(this);
    }
  }
  return { ...mod, Collector: SpyCollector };
});

import { FetchBrain, capture } from "../src/enhance";
import { capture as exportedCapture } from "../src/index";
import { Collector } from "../src/analytics/collector";
import { hashClient } from "../src/analytics/events";
import type { AnalyticsEvent } from "../src/analytics/events";

interface Batch {
  runId: string;
  scraper?: string;
  seq: number;
  events: { name: string; custom?: boolean; props: Record<string, any> }[];
}

function createFakeApi(opts: { config?: (signal?: AbortSignal | null) => unknown | Promise<unknown> } = {}) {
  const batches: Batch[] = [];
  const paths: string[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    paths.push(path);
    if (path === "/v1/analytics/events") {
      batches.push(JSON.parse(gunzipSync(Buffer.from(init!.body as Uint8Array)).toString("utf8")));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (path === "/v1/analytics/config") {
      const cfg = opts.config ? await opts.config(init?.signal) : {};
      return new Response(JSON.stringify(cfg), { status: 200 });
    }
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    if (path === "/v1/recall") {
      return new Response(JSON.stringify({ known: [], unknown: body.items.map((i: any) => i.ref) }), { status: 200 });
    }
    if (path === "/v1/learn") {
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  const events = () => batches.flatMap((b) => b.events);
  return {
    batches,
    paths,
    fetchImpl,
    events,
    named: (name: string) => events().filter((e) => e.name === name),
  };
}

let server: http.Server;
let serverUrl: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (path.startsWith("/links/")) {
      res.end(`<html><body>${[1, 2, 3].map((i) => `<a href="/d/${i}">d${i}</a>`).join("")}</body></html>`);
      return;
    }
    res.end(`<html><body><h1 id="t">live-${path}</h1></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  vi.restoreAllMocks();
  h.collectors.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.APIFY_USER_ID;
});

const storage = () => new Configuration({ persistStorage: false, purgeOnStart: true });
const ANALYTICS = { analytics: { enabled: true }, scraper: "shop" };

function useApi(opts?: Parameters<typeof createFakeApi>[0]) {
  const api = createFakeApi(opts);
  vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
  return api;
}

describe("records", () => {
  it("pushData of 3 items emits record_pushed count 3 and never the values", { timeout: 30_000 }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler(
      { requestHandler: async ({ pushData }) => void (await pushData([1, 2, 3].map((i) => ({ v: `VALUE-${i}` })))) },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);
    const recs = api.named("record_pushed");
    expect(recs).toHaveLength(1);
    expect(recs[0].props).toMatchObject({ label: "DETAIL", count: 3 });
    expect(JSON.stringify(api.events())).not.toContain("VALUE-");
  });

  it("100 pushData calls in one batch window are one record_pushed event", { timeout: 30_000 }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler(
      {
        requestHandler: async ({ pushData }) => {
          for (let i = 0; i < 100; i++) await pushData({ i });
        },
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);
    const recs = api.named("record_pushed");
    expect(recs).toHaveLength(1);
    expect(recs[0].props).toMatchObject({ label: "DETAIL", count: 100 });
    expect(h.collectors[0].labelStats().DETAIL.records).toBe(100);
  });

  it("records count with learning off, on bypassed labels and through standalone pushData", {
    timeout: 30_000,
  }, async () => {
    const api = useApi();
    const { pushData: standalonePush } = await import("../src/enhance");
    const sink = { pushData: vi.fn(async () => {}) };
    const crawler = new CheerioCrawler(
      {
        requestHandler: async ({ pushData }) => {
          await pushData({ a: 1 });
          await standalonePush([{ b: 1 }, { b: 2 }], sink);
        },
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", learning: false, skipLabels: ["LIST"], ...ANALYTICS });
    await crawler.run([
      { url: `${serverUrl}/item/1`, label: "DETAIL" },
      { url: `${serverUrl}/list/1`, label: "LIST" },
    ]);
    const stats = h.collectors[0].labelStats();
    expect(stats.DETAIL.records).toBe(3);
    expect(stats.LIST.records).toBe(3);
    expect(api.paths).not.toContain("/v1/learn");
  });
});

describe("fan-out", () => {
  it("context.addRequests: 5 DETAIL + 1 unlabeled, child userData unchanged", { timeout: 30_000 }, async () => {
    // Crawlee itself annotates children (crawlDepth, label); analytics must add nothing on top.
    const runOnce = async (analytics: boolean) => {
      let children: { url: string; label?: string; userData?: Record<string, unknown> }[] = [];
      const crawler = new CheerioCrawler(
        {
          requestHandler: async ({ request, addRequests }) => {
            if (request.label !== "LIST") return;
            children = [
              ...[1, 2, 3, 4, 5].map((i) => ({ url: `${serverUrl}/d/${i}`, label: "DETAIL", userData: { k: { n: i } } })),
              { url: `${serverUrl}/other/1`, userData: { plain: true } },
            ];
            await addRequests(children);
          },
        },
        storage(),
      );
      FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...(analytics ? ANALYTICS : {}) });
      await crawler.run([{ url: `${serverUrl}/list/1`, label: "LIST" }]);
      return children.map((c) => c.userData);
    };
    useApi();
    const baseline = await runOnce(false);
    const api = useApi();
    const withAnalytics = await runOnce(true);
    expect(withAnalytics).toEqual(baseline);
    const enq = api.named("enqueued");
    expect(enq).toHaveLength(2);
    expect(enq.find((e) => e.props.childLabel === "DETAIL")!.props).toMatchObject({
      label: "LIST",
      childLabel: "DETAIL",
      count: 5,
      alreadyQueued: 0,
    });
    expect(enq.find((e) => e.props.childLabel === "_nolabel")!.props).toMatchObject({
      label: "LIST",
      count: 1,
      alreadyQueued: 0,
    });
    expect(h.collectors[0].labelStats().LIST.enqueued).toEqual({ DETAIL: 5, _nolabel: 1 });
    expect(h.collectors[0].labelStats().LIST.enqueued._nolabel).toBe(1);
  });

  it("enqueueLinks: two LIST pages linking the same 3 DETAIL URLs → count 3, alreadyQueued 3", {
    timeout: 30_000,
  }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler(
      {
        maxConcurrency: 1,
        requestHandler: async ({ request, enqueueLinks }) => {
          if (request.label === "LIST") await enqueueLinks({ label: "DETAIL", selector: "a" });
        },
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([
      { url: `${serverUrl}/links/1`, label: "LIST" },
      { url: `${serverUrl}/links/2`, label: "LIST" },
    ]);
    const enq = api.named("enqueued").filter((e) => e.props.childLabel === "DETAIL");
    const sum = (k: string) => enq.reduce((n, e) => n + e.props[k], 0);
    expect(sum("count")).toBe(3);
    expect(sum("alreadyQueued")).toBe(3);
    const stats = h.collectors[0].labelStats();
    expect(stats.LIST.enqueued.DETAIL).toBe(3);
    expect(stats.LIST.alreadyQueued.DETAIL).toBe(3);
    expect(stats.DETAIL.requests).toBe(3);
  });

  it("several enqueue calls in one handler are one enqueued event per child label", { timeout: 30_000 }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler(
      {
        requestHandler: async ({ request, addRequests, enqueueLinks }) => {
          if (request.label !== "LIST") return;
          await addRequests([1, 2].map((i) => ({ url: `${serverUrl}/x/${i}`, label: "DETAIL" })));
          await addRequests([{ url: `${serverUrl}/x/3`, label: "DETAIL" }, `${serverUrl}/y/1`]);
          await enqueueLinks({ label: "DETAIL", selector: "a" });
        },
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/links/1`, label: "LIST" }]);
    const enq = api.named("enqueued");
    expect(enq).toHaveLength(2);
    expect(enq.find((e) => e.props.childLabel === "DETAIL")!.props).toMatchObject({ label: "LIST", count: 6, alreadyQueued: 0 });
    expect(enq.find((e) => e.props.childLabel === "_nolabel")!.props).toMatchObject({ label: "LIST", count: 1, alreadyQueued: 0 });
    expect(h.collectors[0].labelStats().LIST.enqueued).toEqual({ DETAIL: 6, _nolabel: 1 });
  });

  it("enqueueLinks with a transformRequestFunction counts each child under its own label", {
    timeout: 30_000,
  }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler(
      {
        requestHandler: async ({ request, enqueueLinks }) => {
          if (request.label !== "LIST") return;
          await enqueueLinks({
            selector: "a",
            transformRequestFunction: (r) => {
              if (r.url.endsWith("/1")) r.label = "A";
              else r.userData = { ...r.userData, label: "B" };
              return r;
            },
          });
        },
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/links/1`, label: "LIST" }]);
    expect(h.collectors[0].labelStats().LIST.enqueued).toEqual({ A: 1, B: 2 });
    expect(api.named("enqueued")).toHaveLength(2);
  });
});

describe("errors", () => {
  it("the same error 50 times with different numbers shares one fingerprint; the last carries count 50", {
    timeout: 60_000,
  }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler(
      {
        maxRequestRetries: 0,
        requestHandler: async ({ request }) => {
          throw new Error(`Item ${request.url.split("/").pop()} missing price at 127.0.0.1`);
        },
        failedRequestHandler: async () => {},
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run(Array.from({ length: 50 }, (_, i) => ({ url: `${serverUrl}/fail/${i}`, label: "DETAIL" })));
    const errs = api.named("error").sort((a, b) => a.props.seq - b.props.seq);
    expect(errs).toHaveLength(50);
    expect(new Set(errs.map((e) => e.props.fingerprint)).size).toBe(1);
    expect(errs[errs.length - 1].props.count).toBe(50);
    expect(errs[0].props).toMatchObject({ label: "DETAIL", errorClass: "Error" });
    expect(errs[0].props.message).not.toMatch(/\d/);
    expect(JSON.stringify(errs)).not.toContain("127.0.0.1");
  });

  it("a hostile error value never throws, and past 1,000 fingerprints new ones fold into overflow", () => {
    const pushed: AnalyticsEvent[] = [];
    const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 1, setBeforeFlush: () => {} };
    const c = new Collector(queue as any, { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" });
    const hostile = {
      toString() {
        throw new Error("boom");
      },
      get stack(): string {
        throw new Error("boom");
      },
    };
    expect(() => c.error("L", hostile)).not.toThrow();
    class Weird extends Error {}
    for (let i = 0; i < 1_005; i++) c.error("L", new Weird(`kind-${"abcdefghij"[i % 10]}${"abcdefghij"[Math.floor(i / 10) % 10]}${"abcdefghij"[Math.floor(i / 100) % 10]}${"ab"[Math.floor(i / 1000) % 2]}`));
    const fps = new Set(pushed.map((e) => (e.props as any).fingerprint));
    expect(fps.size).toBe(1_001); // 1,000 groups incl. the hostile one, plus overflow
    expect(fps.has("overflow")).toBe(true);
  });
});

describe("context", () => {
  it("a throwing context callback: the crawl completes and events carry no context", { timeout: 30_000 }, async () => {
    const api = useApi();
    const handler = vi.fn(async () => {});
    const crawler = new CheerioCrawler({ requestHandler: handler }, storage());
    FetchBrain.enhance(crawler, {
      apiKey: "fb_test_key",
      scraper: "shop",
      analytics: {
        enabled: true,
        context: () => {
          throw new Error("bad callback");
        },
      },
    });
    await crawler.run([{ url: `${serverUrl}/item/1` }, { url: `${serverUrl}/item/2` }]);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(api.named("request")).toHaveLength(2);
    for (const e of api.events()) expect(e.props).not.toHaveProperty("context");
  });

  it("context is truncated: nested dropped, ≤3 keys, values ≤64 chars", { timeout: 30_000 }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, {
      apiKey: "fb_test_key",
      scraper: "shop",
      analytics: { enabled: true, context: () => ({ a: 1, b: "x".repeat(100), c: {}, d: 2 }) },
    });
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    const reqs = api.named("request");
    expect(reqs).toHaveLength(1);
    expect(reqs[0].props.context).toEqual({ a: 1, b: "x".repeat(64), d: 2 });
  });

  it("an async context callback that rejects is ignored without an unhandled rejection", { timeout: 30_000 }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, {
      apiKey: "fb_test_key",
      analytics: { enabled: true, context: (async () => Promise.reject(new Error("nope"))) as any },
    });
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(api.named("request")[0].props).not.toHaveProperty("context");
  });
});

describe("run config", () => {
  it("APIFY_USER_ID + config salt: every event carries the buyer hash and never the raw id", { timeout: 30_000 }, async () => {
    process.env.APIFY_USER_ID = "u1";
    const api = useApi({ config: () => ({ salt: "s", enabled: true, sampleRate: 1 }) });
    const crawler = new CheerioCrawler(
      { requestHandler: async ({ pushData }) => void (await pushData({ x: 1 })) },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);
    const events = api.events();
    expect(events.length).toBeGreaterThan(2);
    const expected = hashClient("u1", "s");
    for (const e of events) expect(e.props.client).toBe(expected);
    expect(JSON.stringify(api.batches)).not.toContain("u1");
  });

  it("no salt (empty or missing config): client is omitted", { timeout: 30_000 }, async () => {
    process.env.APIFY_USER_ID = "u1";
    const api = useApi({ config: () => ({ enabled: true }) });
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(api.events().length).toBeGreaterThan(0);
    for (const e of api.events()) expect(e.props).not.toHaveProperty("client");
  });

  it("config enabled:false: the run sends no analytics events", { timeout: 30_000 }, async () => {
    const api = useApi({ config: () => ({ salt: "s", enabled: false }) });
    const handler = vi.fn(async ({ pushData }: any) => {
      await pushData({ x: 1 });
      capture("custom_evt", { a: 1 });
    });
    const crawler = new CheerioCrawler({ requestHandler: handler }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(api.paths).not.toContain("/v1/analytics/events");
  });

  it("config pauseUntil holds sends; config sampleRate is applied to the queue", { timeout: 30_000 }, async () => {
    const api = useApi({ config: () => ({ salt: "s", enabled: true, sampleRate: 0.5, pauseUntil: Date.now() + 3_600_000 }) });
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(api.paths).toContain("/v1/analytics/config");
    expect(api.paths).not.toContain("/v1/analytics/events");
    expect(h.collectors[0].queue.sampleRate).toBe(0.5);
  });

  it("a hanging config fetch delays the run by at most ~2 s and analytics still runs", { timeout: 30_000 }, async () => {
    const api = useApi({ config: () => new Promise(() => {}) });
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    const t0 = Date.now();
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(api.named("request")).toHaveLength(1);
    for (const e of api.events()) expect(e.props).not.toHaveProperty("client");
  });

  it("a config fetch that outlasts the wait is cancelled, not left open during the crawl", { timeout: 30_000 }, async () => {
    let signal: AbortSignal | null | undefined;
    const api = useApi({
      config: (s) => {
        signal = s;
        return new Promise(() => {});
      },
    });
    let abortedDuringCrawl: boolean | undefined;
    const crawler = new CheerioCrawler(
      { requestHandler: async () => void (abortedDuringCrawl = signal?.aborted) },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(signal).toBeDefined();
    expect(abortedDuringCrawl).toBe(true);
    // Cancelled by the SDK, not an outage: events still go out.
    expect(api.named("request")).toHaveLength(1);
  });

  it("two run() calls: two run_started/run_finished pairs with different runIds", { timeout: 30_000 }, async () => {
    const api = useApi();
    const crawler = new CheerioCrawler(
      { requestHandler: async ({ pushData }) => void (await pushData({ x: 1 })) },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    await crawler.run([{ url: `${serverUrl}/item/2` }, { url: `${serverUrl}/item/3` }]);
    const started = api.named("run_started");
    const finished = api.named("run_finished");
    expect(started).toHaveLength(2);
    expect(finished).toHaveLength(2);
    expect(started[0].props.runId).not.toBe(started[1].props.runId);
    expect(finished.map((e) => e.props.runId)).toEqual(started.map((e) => e.props.runId));
    expect(finished[0].props).toMatchObject({ requests: 1, records: 1, failed: 0 });
    expect(finished[1].props).toMatchObject({ requests: 2, records: 2, failed: 0 });
    expect(finished[1].props.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("sampling", () => {
  // Deterministic PRNG so the weight-sum check is stable.
  function mulberry32(seed: number) {
    return () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("50,000 requests at 1,000/s: summed weight within ±5%, every failed event present", () => {
    const pushed: AnalyticsEvent[] = [];
    const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 1, setBeforeFlush: () => {} };
    let now = 1_700_000_000_000;
    const c = new Collector(
      queue as any,
      { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" },
      { now: () => now, random: mulberry32(42) },
    );
    for (let i = 0; i < 50_000; i++) {
      now += 1; // 1,000 requests/s
      const failed = i % 500 === 250;
      c.request({ label: "D", outcome: failed ? "failed" : "scraped", retries: 0, url: "http://x.test/p/1" });
    }
    const reqs = pushed.filter((e) => e.name === "request");
    const weight = reqs.reduce((n, e) => n + ((e.props as any).weight ?? 1), 0);
    expect(Math.abs(weight - 50_000) / 50_000).toBeLessThan(0.05);
    expect(reqs.length).toBeLessThan(20_000); // actually sampled
    const failed = reqs.filter((e) => (e.props as any).outcome === "failed");
    expect(failed).toHaveLength(100);
    for (const f of failed) expect((f.props as any).weight).toBeUndefined();
    expect(c.labelStats().D).toMatchObject({ requests: 50_000, scraped: 49_900, failed: 100 });
  });

  it("the context thunk runs only for events kept after sampling", () => {
    const pushed: AnalyticsEvent[] = [];
    const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 1, setBeforeFlush: () => {} };
    let now = 0;
    const c = new Collector(
      queue as any,
      { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" },
      { now: () => now, random: mulberry32(3) },
    );
    let calls = 0;
    const context = () => {
      calls++;
      return { k: "v" };
    };
    for (let i = 0; i < 20_000; i++) {
      now += 1;
      c.request({ label: "D", outcome: "scraped", retries: 0, url: "http://x.test/", context });
    }
    expect(pushed.length).toBeLessThan(15_000);
    expect(calls).toBe(pushed.length);
    expect((pushed[pushed.length - 1].props as any).context).toEqual({ k: "v" });
  });

  it("a startup burst below 200 requests is never sampled", () => {
    const pushed: AnalyticsEvent[] = [];
    const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 1, setBeforeFlush: () => {} };
    const c = new Collector(
      queue as any,
      { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" },
      { now: () => 5_000, random: () => 0.999 },
    );
    for (let i = 0; i < 150; i++) c.request({ label: "D", outcome: "scraped", retries: 0, url: "http://x.test/" });
    expect(pushed).toHaveLength(150);
    expect(pushed.every((e) => (e.props as any).weight === undefined)).toBe(true);
  });

  it("below 200/s nothing is sampled; the server sampleRate applies at any rate", () => {
    const pushed: AnalyticsEvent[] = [];
    const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 1, setBeforeFlush: () => {} };
    let now = 0;
    const c = new Collector(
      queue as any,
      { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" },
      { now: () => now, random: mulberry32(7) },
    );
    for (let i = 0; i < 1_000; i++) {
      now += 10; // 100/s
      c.request({ label: "D", outcome: "scraped", retries: 0, url: "http://x.test/" });
    }
    expect(pushed).toHaveLength(1_000);
    queue.sampleRate = 0.25;
    pushed.length = 0;
    for (let i = 0; i < 4_000; i++) {
      now += 10;
      c.request({ label: "D", outcome: "recalled", retries: 0, url: "http://x.test/" });
    }
    const w = pushed.reduce((n, e) => n + ((e.props as any).weight ?? 1), 0);
    expect(Math.abs(w - 4_000) / 4_000).toBeLessThan(0.1);
    expect(pushed.every((e) => (e.props as any).weight === 4)).toBe(true);
    // A bogus server rate (0 / NaN) never yields an infinite weight.
    queue.sampleRate = 0;
    pushed.length = 0;
    c.request({ label: "D", outcome: "scraped", retries: 0, url: "http://x.test/" });
    expect(pushed).toHaveLength(1);
    expect((pushed[0].props as any).weight).toBeUndefined();
  });
});

describe("capture()", () => {
  it("context.brain.capture, crawler.fetchBrain.capture and standalone capture all arrive with label and runId", {
    timeout: 30_000,
  }, async () => {
    const api = useApi();
    let enhanced: any;
    const crawler = new CheerioCrawler(
      {
        requestHandler: async (ctx: any) => {
          expect(ctx.ai).toBeUndefined();
          ctx.brain.capture("price_changed", { category: "shoes", delta: 3 });
          capture("standalone_evt", { n: 1 });
          enhanced.fetchBrain.capture("client_evt", { ok: true });
          exportedCapture("antibot.solve", { provider: "p", ms: 100, ok: true });
        },
      },
      storage(),
    );
    enhanced = FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);
    const runId = api.batches[0].runId;
    const custom = api.events().filter((e) => e.custom);
    expect(custom.map((e) => e.name).sort()).toEqual(["antibot.solve", "client_evt", "price_changed", "standalone_evt"]);
    for (const e of custom) expect(e.props).toMatchObject({ label: "DETAIL", runId });
    expect(custom.find((e) => e.name === "price_changed")!.props).toMatchObject({ category: "shoes", delta: 3 });
  });

  it("outside a run, or with analytics off, capture() is a no-op and never throws", { timeout: 30_000 }, async () => {
    expect(() => capture("x", { a: 1 })).not.toThrow();
    expect(() => capture(undefined as any, null as any)).not.toThrow();
    const api = useApi();
    const crawler = new CheerioCrawler(
      {
        requestHandler: async (ctx: any) => {
          ctx.brain.capture("x", { a: 1 });
          capture("y");
        },
      },
      storage(),
    );
    const enhanced = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    expect(() => enhanced.fetchBrain.capture("z")).not.toThrow();
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(api.paths.filter((p) => p.startsWith("/v1/analytics"))).toHaveLength(0);
  });

  it("an unknown antibot.* name is dropped with one debug line", () => {
    const pushed: AnalyticsEvent[] = [];
    const debug = vi.fn();
    const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 1, setBeforeFlush: () => {} };
    const c = new Collector(queue as any, { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" }, { debug });
    c.capture("antibot.unknown", { a: 1 }, "L");
    c.capture("antibot.unknown", { a: 1 }, "L");
    expect(pushed).toHaveLength(0);
    expect(debug).toHaveBeenCalledTimes(1);
    c.capture("antibot.challenge", { protection: "x", extra: 1 }, "L");
    expect(pushed).toHaveLength(1);
    expect(pushed[0].props).not.toHaveProperty("extra");
  });
});
