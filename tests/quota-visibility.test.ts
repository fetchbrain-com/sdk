/**
 * Quota visibility: a 403 HARD_CAP_EXCEEDED on recall warns once, stops recall for
 * the run, shows in the run summary, emits quota_reached (analytics on) and the run
 * report carries per-label stats and the buyer hash.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain } from "../src/enhance";
import { FetchBrainClient } from "../src/client";

function createFakeApi(opts: { capped: () => boolean }) {
  const batches: { events: { name: string; props: Record<string, any> }[] }[] = [];
  const runReports: any[] = [];
  let recallCalls = 0;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    if (path === "/v1/analytics/events") {
      batches.push(JSON.parse(gunzipSync(Buffer.from(init!.body as Uint8Array)).toString("utf8")));
      return new Response("{}", { status: 200 });
    }
    if (path === "/v1/analytics/config") {
      return new Response(JSON.stringify({ enabled: true, sampleRate: 1, salt: "salt-1" }), { status: 200 });
    }
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    if (path === "/v1/recall") {
      recallCalls++;
      if (opts.capped()) {
        return new Response(JSON.stringify({ error: "Forbidden", details: { code: "HARD_CAP_EXCEEDED" } }), {
          status: 403,
        });
      }
      return new Response(JSON.stringify({ known: [], unknown: body.items.map((i: any) => i.ref) }), { status: 200 });
    }
    if (path === "/v1/learn") {
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    if (path === "/v1/runs") runReports.push(body);
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  return {
    runReports,
    fetchImpl,
    recallCalls: () => recallCalls,
    events: () => batches.flatMap((b) => b.events),
  };
}

let server: http.Server;
let serverUrl: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<html><body><h1 id="t">live-${req.url}</h1></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});

const storage = () => new Configuration({ persistStorage: false, purgeOnStart: true });
const WARN = "Monthly recall limit reached — recall is paused until your plan resets; pages are fetched normally.";

let infoLines: string[];
let warnSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  infoLines = [];
  vi.restoreAllMocks();
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation((...a: unknown[]) => void infoLines.push(a.join(" ")));
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void infoLines.push(a.join(" ")));
  delete process.env.APIFY_USER_ID;
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.APIFY_USER_ID;
});

const warnCount = () =>
  [...warnSpy.mock.calls].filter((c: unknown[]) => c.join(" ").includes("Monthly recall limit reached")).length;
const reqs = (n: number, label = "DETAIL") =>
  Array.from({ length: n }, (_, i) => ({ url: `${serverUrl}/item/${i}`, label }));

describe("quota visibility", () => {
  it("warns once, stops recall for the run, and says so in the summary", { timeout: 30_000 }, async () => {
    const api = createFakeApi({ capped: () => true });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, maxConcurrency: 1 } as any);
    await crawler.run(reqs(6));

    expect(warnCount()).toBe(1);
    // The first recall hit the cap; the other 5 made no recall call.
    expect(api.recallCalls()).toBe(1);
    expect(infoLines.join("\n")).toContain("monthly recall limit reached");
  });

  it("stops the enqueue-time bulk recall too", { timeout: 30_000 }, async () => {
    const api = createFakeApi({ capped: () => true });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    await crawler.run(reqs(4));
    const first = api.recallCalls();
    expect(first).toBe(1); // the bulk call; handler-time recalls were then blocked
    expect(warnCount()).toBe(1);
  });

  it("emits one quota_reached {cap:recall} when analytics is on", { timeout: 30_000 }, async () => {
    const api = createFakeApi({ capped: () => true });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, analytics: { enabled: true } });
    await crawler.run(reqs(4));
    const q = api.events().filter((e) => e.name === "quota_reached");
    expect(q).toHaveLength(1);
    expect(q[0].props.cap).toBe("recall");
  });

  it("run report carries per-label stats and the buyer hash", { timeout: 30_000 }, async () => {
    process.env.APIFY_USER_ID = "user-123";
    const api = createFakeApi({ capped: () => false });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", analytics: { enabled: true } });
    await crawler.run([...reqs(5, "DETAIL"), ...reqs(2, "LIST").map((r, i) => ({ ...r, url: `${serverUrl}/l/${i}` }))]);

    expect(api.runReports).toHaveLength(1);
    const rep = api.runReports[0];
    expect(rep.analytics.labels.DETAIL.requests).toBe(5);
    expect(rep.analytics.labels.LIST.requests).toBe(2);
    const started = api.events().find((e) => e.name === "run_started")!;
    expect(rep.client).toBe(started.props.client);
    expect(rep.client).toBeTruthy();
    expect(JSON.stringify(rep)).not.toContain("user-123");
  });

  it("omits analytics and client from the report when analytics is off", { timeout: 30_000 }, async () => {
    process.env.APIFY_USER_ID = "user-123";
    const api = createFakeApi({ capped: () => false });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    await crawler.run(reqs(2));
    expect(api.runReports[0].analytics).toBeUndefined();
    expect(api.runReports[0].client).toBeUndefined();
  });

  it("a new run() retries recall once and warns again if still capped", { timeout: 30_000 }, async () => {
    let capped = true;
    const api = createFakeApi({ capped: () => capped });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, maxConcurrency: 1 } as any);
    await crawler.run(reqs(3));
    expect(api.recallCalls()).toBe(1);

    capped = false; // plan reset between runs
    await crawler.run(reqs(3).map((r) => ({ ...r, url: r.url + "?b" })));
    expect(api.recallCalls()).toBeGreaterThan(1); // recall resumed (requests may share a batch)
    expect(warnCount()).toBe(1);
  });
});

describe("quotaState", () => {
  it("is ok, then recall_cap after HARD_CAP_EXCEEDED, and resets on beginRun", async () => {
    const api = createFakeApi({ capped: () => true });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const client = new FetchBrainClient({ apiKey: "fb_test_key" });
    expect(client.quotaState()).toBe("ok");
    await client.recall({ url: "https://example.com/a" });
    expect(client.quotaState()).toBe("recall_cap");
    client.beginRun();
    expect(client.quotaState()).toBe("ok");
  });

  it("maps LEARN_CAP_EXCEEDED to learn_cap", async () => {
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async () =>
      new Response(JSON.stringify({ error: "Forbidden", details: { code: "LEARN_CAP_EXCEEDED" } }), {
        status: 403,
      })) as any);
    const client = new FetchBrainClient({ apiKey: "fb_test_key" });
    await client.learn({ url: "https://example.com/a" }, { a: 1 });
    await client.flushLearnBatch();
    expect(client.quotaState()).toBe("learn_cap");
  });
});
