/**
 * profileOnly: no records leave the process (no recall, no learn); profiles and
 * run reports still go out, and every handler runs.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain } from "../src/enhance";
import { FetchBrainClient } from "../src/client";

function fakeApi() {
  const calls: Record<string, any[]> = {};
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    (calls[path] ??= []).push(body);
    if (path === "/v1/recall") {
      const refs: string[] = body.items.map((i: { ref: string }) => i.ref);
      return new Response(JSON.stringify({ known: refs.map((ref) => ({ ref, data: { remembered: 1 } })), unknown: [] }), { status: 200 });
    }
    if (path === "/v1/learn") {
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    if (path === "/v1/profiles") return new Response(JSON.stringify({ drift: [] }), { status: 200 });
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  return { calls, count: (p: string) => calls[p]?.length ?? 0, fetchImpl };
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

describe("profileOnly", () => {
  it("sends no recall and no learn; profiles and the run report still go out; handlers always run", { timeout: 30_000 }, async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    let handled = 0;
    const crawler = new CheerioCrawler(
      {
        requestHandler: async (ctx) => {
          handled++;
          await ctx.pushData({ title: "VALUE_SENTINEL_zq9", price: 3 });
        },
        maxRequestRetries: 0,
      },
      new Configuration({ persistStorage: false, purgeOnStart: true }),
    );
    // recall/learning explicitly on: profileOnly wins.
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", scraper: "shop", profileOnly: true, recall: true, learning: true });
    await crawler.run([0, 1, 2].map((n) => ({ url: `${base}/p${n}`, label: "detail" })));
    expect(handled).toBe(3);
    expect(api.count("/v1/recall")).toBe(0);
    expect(api.count("/v1/learn")).toBe(0);
    expect(api.count("/v1/profiles")).toBe(1);
    expect(api.calls["/v1/profiles"][0].report.profiles.detail.total).toBe(3);
    expect(JSON.stringify(api.calls["/v1/profiles"][0])).not.toContain("VALUE_SENTINEL");
    expect(api.count("/v1/runs")).toBe(1);
    expect(api.calls["/v1/runs"][0].scraped).toBe(3);
    expect(api.calls["/v1/runs"][0].learned).toBe(0);
  });

  it("the manual client never calls recall or learn", async () => {
    const api = fakeApi();
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const fb = new FetchBrain({ apiKey: "fb_test_key", profileOnly: true });
    expect((await fb.recall({ url: "https://example.com/a" })).known).toBe(false);
    await fb.learn({ url: "https://example.com/a", label: "detail" }, { title: "x" });
    await fb.flush();
    expect(api.count("/v1/recall")).toBe(0);
    expect(api.count("/v1/learn")).toBe(0);
    expect(api.count("/v1/profiles")).toBe(1);

    const c = new FetchBrainClient({ apiKey: "fb_test_key", profileOnly: true });
    expect(await c.recallBulk([{ url: "https://example.com/b" }])).toEqual([{ known: false }]);
    expect(api.count("/v1/recall")).toBe(0);
    expect(c.getConfig()).toMatchObject({ recall: false, learning: false, profileOnly: true });
  });
});
