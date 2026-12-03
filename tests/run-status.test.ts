/**
 * Run status: how a run ended reaches the run report (and analytics), once, including
 * when Crawlee's aborting / migrating event arrives before the run ends (an Apify
 * abort or migration kills the process, so run()'s own end never runs there).
 * Real Crawlee against a local fixture server; the SDK's API traffic goes to a stubbed fetch.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { CheerioCrawler, Configuration, CriticalError } from "crawlee";
import { FetchBrain } from "../src/enhance";

interface Batch {
  events: { name: string; props: Record<string, any> }[];
}

function fakeApi() {
  const batches: Batch[] = [];
  const runReports: any[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    if (path === "/v1/analytics/events") {
      batches.push(JSON.parse(gunzipSync(Buffer.from(init!.body as Uint8Array)).toString("utf8")));
      return new Response("{}", { status: 200 });
    }
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    if (path === "/v1/runs") runReports.push(body);
    if (path === "/v1/learn") return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  const events = () => batches.flatMap((b) => b.events);
  return { runReports, fetchImpl, events };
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
afterEach(() => vi.restoreAllMocks());

const storage = () => new Configuration({ persistStorage: false, purgeOnStart: true });
const OPTS = { apiKey: "fb_test_key", recall: false, analytics: { enabled: true }, scraper: "shop" } as const;

function setup(handler: (crawler: CheerioCrawler) => () => Promise<void>) {
  const api = fakeApi();
  vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
  // eslint-disable-next-line prefer-const
  let crawler: CheerioCrawler;
  crawler = new CheerioCrawler({ requestHandler: async () => handler(crawler)(), maxRequestRetries: 0 }, storage());
  FetchBrain.enhance(crawler, OPTS);
  return { api, crawler };
}

describe("run status", () => {
  it("a crawl that ends normally reports succeeded", { timeout: 30_000 }, async () => {
    const { api, crawler } = setup(() => async () => {});
    await crawler.run([{ url: `${base}/a`, label: "DETAIL" }]);
    expect(api.runReports).toHaveLength(1);
    expect(api.runReports[0].status).toBe("succeeded");
    expect(api.events().filter((e) => e.name === "run_finished")).toHaveLength(1);
  });

  it("a crawl that throws reports failed, records the error and rethrows it", { timeout: 30_000 }, async () => {
    const { api, crawler } = setup(() => async () => {
      throw new CriticalError("database is gone");
    });
    await expect(crawler.run([{ url: `${base}/a`, label: "DETAIL" }])).rejects.toThrow("database is gone");
    expect(api.runReports).toHaveLength(1);
    expect(api.runReports[0].status).toBe("failed");
    expect(api.events().some((e) => e.name === "error" && e.props.errorClass === "CriticalError")).toBe(true);
    expect(api.events().filter((e) => e.name === "run_finished")).toHaveLength(1);
  });

  for (const [event, status] of [
    ["aborting", "aborted"],
    ["migrating", "migrated"],
  ] as const) {
    it(`Crawlee's ${event} event sends the run's end before the run returns, as ${status}, once`, { timeout: 60_000 }, async () => {
      let fired = false;
      const { api, crawler } = setup((c) => async () => {
        if (!fired) {
          fired = true;
          c.events.emit(event);
        }
      });
      // Our listener is the first one registered for the event (before Crawlee's own, which
      // Crawlee itself leaves behind after a paused-then-aborted run).
      const on = vi.spyOn(crawler.events, "on");
      const off = vi.spyOn(crawler.events, "off");
      const running = crawler.run([
        { url: `${base}/a`, label: "DETAIL" },
        { url: `${base}/b`, label: "DETAIL" },
      ]);
      // Crawlee pauses the crawl on this event; on Apify the process is then killed.
      await vi.waitFor(() => expect(api.runReports).toHaveLength(1), { timeout: 20_000 });
      expect(api.runReports[0].status).toBe(status);
      // The final analytics flush runs alongside the report, so it can land just after it.
      await vi.waitFor(() => expect(api.events().filter((e) => e.name === "run_finished")).toHaveLength(1), { timeout: 5_000 });
      // If the run does end after all, its end is not sent again.
      await crawler.autoscaledPool?.abort();
      await running;
      expect(api.runReports).toHaveLength(1);
      expect(api.events().filter((e) => e.name === "run_finished")).toHaveLength(1);
      const ours = on.mock.calls.find(([e]) => e === event)?.[1];
      expect(ours).toBeTypeOf("function");
      expect(off.mock.calls.some(([e, fn]) => e === event && fn === ours)).toBe(true);
    });
  }
});
