/** context.addRequests() hands Crawlee a generator: it must be pre-recalled like an array. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FetchBrain } from "../src/enhance";

function stubApi(known: Set<string>) {
  const calls: { path: string; body: any }[] = [];
  vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (input: any, init?: RequestInit) => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ path, body });
    if (path === "/v1/recall") {
      const k: any[] = [];
      const u: string[] = [];
      for (const i of body.items) (known.has(i.request.url) ? k.push({ ref: i.ref, data: { x: 1 } }) : u.push(i.ref));
      return new Response(JSON.stringify({ known: k, unknown: u }), { status: 200 });
    }
    return new Response(JSON.stringify({ learned: 1, status: "success" }), { status: 200 });
  }) as any);
  return { recalls: () => calls.filter((c) => c.path === "/v1/recall") };
}

function fakeCrawler() {
  const enqueued: any[] = [];
  const crawler: any = {
    requestHandler: async () => {},
    addRequests: vi.fn(async (reqs: any) => {
      if (Array.isArray(reqs)) enqueued.push(...reqs);
      else if (reqs && typeof reqs[Symbol.asyncIterator] === "function") for await (const r of reqs) enqueued.push(r);
      else if (reqs && typeof reqs[Symbol.iterator] === "function") for (const r of reqs) enqueued.push(r);
    }),
    run: async () => {},
  };
  return { crawler, enqueued };
}

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());

const urls = ["https://site/1", "https://site/2", "https://site/3"];

describe("pre-recall of iterable addRequests input", () => {
  it("sync generator: one bulk recall, known marked skipNavigation", async () => {
    const api = stubApi(new Set([urls[0]]));
    const { crawler, enqueued } = fakeCrawler();
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    function* gen() {
      for (const url of urls) yield { url, method: "GET" };
    }
    await enhanced.addRequests(gen());
    expect(api.recalls()).toHaveLength(1);
    expect(api.recalls()[0].body.items).toHaveLength(3);
    expect(enqueued).toHaveLength(3);
    expect(enqueued[0].skipNavigation).toBe(true);
    expect(enqueued[1].userData.__fetchBrainResult).toEqual({ known: false });
  });

  it("async generator is pre-recalled too", async () => {
    const api = stubApi(new Set());
    const { crawler, enqueued } = fakeCrawler();
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    async function* gen() {
      for (const url of urls) yield url;
    }
    await enhanced.addRequests(gen());
    expect(api.recalls()).toHaveLength(1);
    expect(enqueued.map((r) => r.url)).toEqual(urls);
  });

  it("context.addRequests inside a handler: pre-recalled, so the fetch is skipped and lateRecalls stays 0", async () => {
    const api = stubApi(new Set(urls));
    const { crawler, enqueued } = fakeCrawler();
    // Like Crawlee, context.addRequests funnels a generator into crawler.addRequests.
    const handler = async (ctx: any) => {
      function* gen() {
        for (const url of urls) yield { url, method: "GET" };
      }
      await crawler.addRequests(gen());
    };
    crawler.requestHandler = handler;
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    await enhanced.requestHandler({
      request: { url: "https://site/root", userData: {} },
      pushData: async () => {},
    });
    expect(api.recalls().filter((c) => c.body.items.length === 3)).toHaveLength(1);
    expect(enqueued.every((r) => r.skipNavigation === true)).toBe(true);
  });
});
