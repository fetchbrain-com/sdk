/**
 * Analytics request lifecycle: every request emits exactly one `request` event at
 * its final outcome, with exact per-label stats. Real Crawlee against a local
 * fixture server; the SDK's API traffic goes to a stubbed fetch that gunzips the
 * analytics batches it receives.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { CheerioCrawler, HttpCrawler, Configuration } from "crawlee";

const h = vi.hoisted(() => ({ factoryCalls: 0, collectors: [] as any[] }));

vi.mock("../src/analytics/collector", async (importOriginal) => {
  h.factoryCalls++;
  const mod = await importOriginal<typeof import("../src/analytics/collector")>();
  class SpyCollector extends mod.Collector {
    constructor(...args: ConstructorParameters<typeof mod.Collector>) {
      super(...args);
      h.collectors.push(this);
    }
  }
  return { ...mod, Collector: SpyCollector };
});

import { FetchBrain } from "../src/enhance";
import { FetchBrainClient } from "../src/client";
import { Collector } from "../src/analytics/collector";

interface Batch {
  runId: string;
  scraper?: string;
  seq: number;
  events: { name: string; props: Record<string, any> }[];
}

function createFakeApi(opts: { known?: (url: string) => boolean } = {}) {
  const batches: Batch[] = [];
  const paths: string[] = [];
  const runReports: any[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    paths.push(path);
    if (path === "/v1/analytics/events") {
      batches.push(JSON.parse(gunzipSync(Buffer.from(init!.body as Uint8Array)).toString("utf8")));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    if (path === "/v1/recall") {
      const known: { ref: string; data: Record<string, unknown> }[] = [];
      const unknown: string[] = [];
      for (const item of body.items) {
        if (opts.known?.(item.request.url)) known.push({ ref: item.ref, data: { title: "remembered" } });
        else unknown.push(item.ref);
      }
      return new Response(JSON.stringify({ known, unknown }), { status: 200 });
    }
    if (path === "/v1/learn") {
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    if (path === "/v1/runs") runReports.push(body);
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  const events = () => batches.flatMap((b) => b.events);
  return {
    batches,
    paths,
    runReports,
    fetchImpl,
    events,
    requests: () => events().filter((e) => e.name === "request"),
    analyticsCalls: () => paths.filter((p) => p.startsWith("/v1/analytics")),
  };
}

let server: http.Server;
let serverUrl: string;
const hits = new Map<string, number>();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const n = (hits.get(path) ?? 0) + 1;
    hits.set(path, n);
    if (path.startsWith("/forbidden") || (path.startsWith("/flaky") && n <= 2)) {
      res.statusCode = 403;
      res.end("no");
      return;
    }
    if (path.startsWith("/missing") || path.startsWith("/unavailable") || path.startsWith("/broken")) {
      res.statusCode = path.startsWith("/missing") ? 404 : path.startsWith("/broken") ? 500 : 503;
      // HTML so the handler runs (and can throw its own message) where Crawlee allows it.
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end("<html><body>no</body></html>");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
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
  hits.clear();
  h.collectors.length = 0;
});
afterEach(() => vi.restoreAllMocks());

const storage = () => new Configuration({ persistStorage: false, purgeOnStart: true });
const ANALYTICS = { analytics: { enabled: true }, scraper: "shop" };

function assertNoUrls(api: ReturnType<typeof createFakeApi>) {
  for (const e of api.events()) {
    const json = JSON.stringify(e);
    expect(json).not.toContain("://");
    expect(json).not.toContain("?");
    expect(json).not.toContain("secret");
  }
}

describe("analytics request lifecycle", () => {
  it("skipLabels: every bypassed request emits one bypassed event", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler(
      { requestHandler: async ({ pushData, $ }) => void (await pushData({ t: $("#t").text() })) },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", skipLabels: ["LIST"], ...ANALYTICS });
    const reqs = [];
    for (let i = 0; i < 10; i++) {
      reqs.push({ url: `${serverUrl}/list/${i}?token=secret`, label: "LIST" });
      reqs.push({ url: `${serverUrl}/item/${i}?token=secret`, label: "DETAIL" });
    }
    await crawler.run(reqs);

    const list = api.requests().filter((e) => e.props.label === "LIST");
    const detail = api.requests().filter((e) => e.props.label === "DETAIL");
    expect(list).toHaveLength(10);
    expect(list.every((e) => e.props.outcome === "bypassed")).toBe(true);
    expect(detail).toHaveLength(10);
    expect(detail.every((e) => e.props.outcome === "scraped")).toBe(true);
    const base = list[0].props;
    expect(base.domain).toBe("127.0.0.1");
    expect(base.urlPattern).toBe("/list/*");
    expect(base.scraper).toBe("shop");
    expect(base.crawlerType).toBe("CheerioCrawler");
    expect(base.platform).toBe("other");
    expect(typeof base.sdkVersion).toBe("string");
    // Envelope: one runId for the run, seq monotonic across events.
    const runIds = new Set(api.batches.map((b) => b.runId));
    expect(runIds.size).toBe(1);
    expect(api.batches[0].scraper).toBe("shop");
    const seqs = api.events().map((e) => e.props.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    const stats = h.collectors[0].labelStats();
    expect(stats.LIST.bypassed).toBe(10);
    expect(stats.DETAIL.scraped).toBe(10);
    assertNoUrls(api);
  });

  it("known pages auto-skipped without a fetch emit skipped events", { timeout: 30_000 }, async () => {
    const api = createFakeApi({ known: () => true });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const handler = vi.fn(async () => {});
    const crawler = new CheerioCrawler({ requestHandler: handler }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...ANALYTICS });
    await crawler.run([1, 2, 3].map((i) => ({ url: `${serverUrl}/known/${i}?q=secret`, label: "DETAIL" })));

    expect(hits.size).toBe(0);
    expect(handler).not.toHaveBeenCalled();
    const reqs = api.requests();
    expect(reqs).toHaveLength(3);
    expect(reqs.every((e) => e.props.outcome === "skipped")).toBe(true);
    expect(h.collectors[0].labelStats().DETAIL).toMatchObject({ skipped: 3, recalled: 0 });
    assertNoUrls(api);
  });

  it("a known page recalled after its fetch emits recalled", { timeout: 30_000 }, async () => {
    const api = createFakeApi({ known: () => true });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const handler = vi.fn(async () => {});
    const crawler = new CheerioCrawler({ requestHandler: handler }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/known/1`, label: "DETAIL" }]);

    expect(hits.size).toBe(1);
    expect(handler).not.toHaveBeenCalled();
    const reqs = api.requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0].props.outcome).toBe("recalled");
    expect(reqs[0].props.recallMs).toBeGreaterThanOrEqual(0);
  });

  it("analytics events carry the run report's run id", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);

    expect(api.runReports).toHaveLength(1);
    const runId = api.runReports[0].runId;
    expect(typeof runId).toBe("string");
    expect(api.batches.length).toBeGreaterThan(0);
    for (const b of api.batches) expect(b.runId).toBe(runId);
    for (const e of api.events()) expect(e.props.runId).toBe(runId);
  });

  it("the final flush overlaps the run report: a hanging events endpoint adds ~1.8 s, under the 2 s budget", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      // Events hang until aborted; the run report takes 1.5 s.
      if (path === "/v1/analytics/events") {
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        );
      }
      if (path === "/v1/runs") await new Promise((r) => setTimeout(r, 1500));
      return api.fetchImpl(input, init);
    }) as any);
    let lastHandlerEnd = 0;
    const crawler = new CheerioCrawler(
      { requestHandler: async () => void (lastHandlerEnd = Date.now()) },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/overlap`, label: "DETAIL" }]);
    const runEnd = Date.now() - lastHandlerEnd;
    // 1.8 s flush overlapping a 1.5 s report; sequential would be ~3.3 s.
    expect(runEnd).toBeGreaterThanOrEqual(1700);
    expect(runEnd).toBeLessThan(2000);
  });

  it("reportRuns off: one stable run id per run, a new one per run()", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, reportRuns: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }, { url: `${serverUrl}/item/2`, label: "DETAIL" }]);
    const first = new Set(api.events().map((e) => e.props.runId));
    expect(first.size).toBe(1);
    expect(api.runReports).toHaveLength(0);
    const n = api.events().length;
    await crawler.run([{ url: `${serverUrl}/item/3`, label: "DETAIL" }]);
    const second = new Set(api.events().slice(n).map((e) => e.props.runId));
    expect(second.size).toBe(1);
    expect([...second][0]).not.toBe([...first][0]);
  });

  const finalFailure = async (path: string, throwMessage?: string, opts: Record<string, unknown> = {}) => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler(
      {
        maxRequestRetries: 1,
        requestHandler: async () => {
          if (throwMessage) throw new Error(throwMessage);
        },
        ...opts,
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}${path}`, label: "DETAIL" }]);
    const reqs = api.requests();
    expect(reqs).toHaveLength(1);
    return { props: reqs[0].props, stats: h.collectors[0].labelStats().DETAIL };
  };

  it("a final 404 is failed, with no blockType", { timeout: 30_000 }, async () => {
    const { props, stats } = await finalFailure("/missing/1", "not here");
    expect(props).toMatchObject({ outcome: "failed", statusCode: 404, blockedAttempts: 0 });
    expect(props).not.toHaveProperty("blockType");
    expect(stats).toMatchObject({ failed: 1, blocked: 0, blockedAttempts: 0 });
  });

  it("a final timeout is failed", { timeout: 30_000 }, async () => {
    const { props } = await finalFailure("/item/1", "Navigation timeout of 30000 ms exceeded");
    expect(props).toMatchObject({ outcome: "failed", blockedAttempts: 0 });
    expect(props).not.toHaveProperty("blockType");
  });

  it("a 503 is blocked with blockType 503", { timeout: 30_000 }, async () => {
    const { props, stats } = await finalFailure("/unavailable/1");
    expect(props).toMatchObject({ outcome: "blocked", blockType: "503", statusCode: 503, blockedAttempts: 2 });
    expect(stats).toMatchObject({ blocked: 1, blockedAttempts: 2 });
  });

  it("blocked axes are independent: a blocking message counts whatever the status", { timeout: 30_000 }, async () => {
    const captcha = await finalFailure("/missing/1", "captcha required");
    expect(captcha.props).toMatchObject({ outcome: "blocked", blockType: "captcha", statusCode: 404, blockedAttempts: 2 });
    h.collectors.length = 0;
    const rate = await finalFailure("/broken/1", "rate limit exceeded", { ignoreHttpErrorStatusCodes: [500] });
    expect(rate.props).toMatchObject({ outcome: "blocked", blockType: "429", statusCode: 500, blockedAttempts: 2 });
    h.collectors.length = 0;
    const notFound = await finalFailure("/missing/2", "not found");
    expect(notFound.props).toMatchObject({ outcome: "failed", statusCode: 404, blockedAttempts: 0 });
    expect(notFound.props).not.toHaveProperty("blockType");
  });

  it("a timeout after the handler succeeded never emits a second event on retry", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    // The post-success learn-room wait hangs past requestHandlerTimeoutSecs on every attempt.
    vi.spyOn(FetchBrainClient.prototype, "waitForLearnRoom").mockImplementation(() => new Promise(() => {}));
    const crawler = new CheerioCrawler(
      {
        maxRequestRetries: 1,
        requestHandlerTimeoutSecs: 1,
        requestHandler: async ({ pushData }) => void (await pushData({ ok: true })),
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);
    const reqs = api.requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0].props.outcome).toBe("failed");
    expect(h.collectors[0].labelStats().DETAIL.requests).toBe(1);
  });

  it("string bodies count bytes, not characters", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler(
      {
        requestHandler: async (ctx: any) => {
          ctx.body = "é".repeat(10); // 10 characters, 20 bytes
        },
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);
    expect(api.requests()[0].props.bytes).toBe(20);
  });

  it("percentiles report the bucket's geometric midpoint; bucket 0 reports 1 ms", () => {
    const pushed: unknown[] = [];
    const c = new Collector({ push: (e: unknown) => pushed.push(e), setBeforeFlush: () => {} } as any, {
      runId: "r",
      crawlerType: "T",
      sdkVersion: "x",
      platform: "other",
    });
    for (let i = 0; i < 10; i++) c.request({ label: "A", outcome: "scraped", retries: 0, url: "http://h/a", navMs: 100, handlerMs: 0 });
    const st = c.labelStats().A;
    // 100 ms falls in (92.5, 134.9]; midpoint ≈ 111.7 (the bucket top would be 135).
    expect(st.navP50).toBe(112);
    expect(st.navP95).toBe(112);
    expect(st.handlerP95).toBe(1);
    expect(pushed).toHaveLength(10);
  });

  it("a captcha handler error is blocked with blockType captcha", { timeout: 30_000 }, async () => {
    const { props } = await finalFailure("/item/1", "captcha required");
    expect(props).toMatchObject({ outcome: "blocked", blockType: "captcha", statusCode: 200, blockedAttempts: 2 });
  });

  it("a handler that always throws emits one failed event with retries; failedRequestHandler still runs", {
    timeout: 30_000,
  }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const failed = vi.fn();
    const crawler = new CheerioCrawler(
      {
        maxRequestRetries: 2,
        requestHandler: async () => {
          throw new Error("boom always");
        },
        failedRequestHandler: failed,
      },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1?x=secret`, label: "DETAIL" }]);

    expect(failed).toHaveBeenCalledTimes(1);
    const [ctx, err] = failed.mock.calls[0];
    expect(ctx.request.url).toContain("/item/1");
    expect((err as Error).message).toBe("boom always");
    const reqs = api.requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0].props).toMatchObject({ outcome: "failed", retries: 2, statusCode: 200 });
    const stats = h.collectors[0].labelStats().DETAIL;
    expect(stats).toMatchObject({ requests: 1, failed: 1, retries: 2, blocked: 0 });
    assertNoUrls(api);
  });

  it("a 403 emits a blocked event with blockType 403", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ maxRequestRetries: 1, requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/forbidden/1`, label: "DETAIL" }]);

    const reqs = api.requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0].props).toMatchObject({
      outcome: "blocked",
      blockType: "403",
      statusCode: 403,
      retries: 1,
      blockedAttempts: 2,
    });
    expect(h.collectors[0].labelStats().DETAIL).toMatchObject({ blocked: 1, blockedAttempts: 2, status: { "403": 1 } });
  });

  it("blocked twice then scraped: one scraped event with blockedAttempts; errorHandler still runs", {
    timeout: 30_000,
  }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const onError = vi.fn();
    const crawler = new CheerioCrawler(
      { maxRequestRetries: 3, requestHandler: async () => {}, errorHandler: onError },
      storage(),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/flaky/1`, label: "DETAIL" }]);

    expect(onError).toHaveBeenCalledTimes(2);
    expect((onError.mock.calls[0][1] as Error).message).toContain("403");
    const reqs = api.requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0].props).toMatchObject({ outcome: "scraped", retries: 2, blockedAttempts: 2, statusCode: 200 });
    const stats = h.collectors[0].labelStats().DETAIL;
    expect(stats.blockedAttempts).toBe(2);
    expect(stats.status).toEqual({ "200": 1 });
    expect(stats).toMatchObject({ requests: 1, scraped: 1, retries: 2 });
  });

  for (const Crawler of [CheerioCrawler, HttpCrawler]) {
    it(`${Crawler.name}: successful requests carry navMs and handlerMs, no recallMs with recall:false`, {
      timeout: 30_000,
    }, async () => {
      const api = createFakeApi();
      vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
      const crawler = new (Crawler as typeof HttpCrawler)(
        { requestHandler: async ({ pushData }: any) => void (await pushData({ ok: true })) },
        storage(),
      );
      FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: false, ...ANALYTICS });
      await crawler.run([1, 2].map((i) => ({ url: `${serverUrl}/item/${i}?s=secret`, label: "DETAIL" })));

      const reqs = api.requests();
      expect(reqs).toHaveLength(2);
      for (const e of reqs) {
        expect(e.props.outcome).toBe("scraped");
        expect(e.props.navMs).toBeGreaterThanOrEqual(0);
        expect(e.props.handlerMs).toBeGreaterThanOrEqual(0);
        expect(e.props.bytes).toBeGreaterThan(0);
        expect(e.props).not.toHaveProperty("recallMs");
        expect(e.props.crawlerType).toBe(Crawler.name);
      }
      const stats = h.collectors[0].labelStats().DETAIL;
      expect(stats.navP50).toBeGreaterThanOrEqual(1);
      expect(stats.handlerP95).toBeGreaterThanOrEqual(1);
      assertNoUrls(api);
    });
  }

  it("handler-time recall reports recallMs", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, ...ANALYTICS });
    await crawler.run([{ url: `${serverUrl}/item/1`, label: "DETAIL" }]);
    const reqs = api.requests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0].props.recallMs).toBeGreaterThanOrEqual(0);
  });

  it("analytics not set: no analytics requests and the collector module is never imported", {
    timeout: 30_000,
  }, async () => {
    vi.resetModules();
    h.factoryCalls = 0;
    const { FetchBrain: FreshFetchBrain } = await import("../src/enhance");
    const api = createFakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    const preHooks = (crawler as any).preNavigationHooks.length;
    FreshFetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    expect((crawler as any).preNavigationHooks.length).toBe(preHooks);
    expect((crawler as any).failedRequestHandler).toBeUndefined();
    expect((crawler as any).errorHandler).toBeUndefined();
    await crawler.run([{ url: `${serverUrl}/item/1` }]);
    expect(api.analyticsCalls()).toHaveLength(0);
    expect(h.factoryCalls).toBe(0);
  });
});
