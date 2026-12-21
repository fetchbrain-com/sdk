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

  it("context.addRequests inside a handler (generator forwarded as Crawlee does): children skip their fetch, lateRecalls 0 in the run report", async () => {
    const api = stubApi(new Set(urls));
    const queue: any[] = [];
    const runReports: any[] = [];
    let handlerRecalls = 0;
    const crawler: any = {
      requestHandler: async (ctx: any) => {
        if (ctx.request.url === "https://site/root") await ctx.addRequests(urls);
      },
      async addRequests(reqs: any) {
        if (Array.isArray(reqs)) queue.push(...reqs);
        else for await (const r of reqs) queue.push(r);
      },
      async run(reqs: any[]) {
        await this.addRequests(reqs);
        while (queue.length) {
          const r = queue.shift();
          const request = { ...r, userData: { ...(r.userData ?? {}) } };
          const self = this;
          await this.requestHandler({
            request,
            pushData: async () => {},
            // Crawlee (basic-crawler.js:1079): wrap input in a generator, call crawler.addRequests.
            addRequests: async (input: any[]) => {
              async function* gen() {
                for (const x of input) yield typeof x === "string" ? { url: x, crawlDepth: 1 } : x;
              }
              return self.addRequests(gen());
            },
          });
        }
      },
    };
    const prev = (globalThis.fetch as any).getMockImplementation();
    (globalThis.fetch as any).mockImplementation(async (input: any, init?: RequestInit) => {
      if (String(input).endsWith("/v1/runs")) {
        runReports.push(JSON.parse(init!.body as string));
        return new Response(JSON.stringify({ flags: [] }), { status: 200 });
      }
      return prev(input, init);
    });
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    await enhanced.run(["https://site/root"]);
    const recalls = api.recalls().map((c) => c.body.items.length);
    expect(recalls).toEqual([1, 3]); // root alone, then the 3 children in one bulk recall: no per-page late recall
    expect(runReports[0]).toMatchObject({ lateRecalls: 0, requestsSkipped: 3 });
  });

  it("does not wait for a source to finish: the first slice is recalled and enqueued while the generator is still open", async () => {
    const api = stubApi(new Set());
    const { crawler, enqueued } = fakeCrawler();
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    async function* gen() {
      for (const url of urls) yield url;
      await hang; // never exhausts until released
    }
    const p = enhanced.addRequests(gen());
    await vi.waitFor(() => expect(enqueued).toHaveLength(3));
    expect(api.recalls()).toHaveLength(1);
    release();
    await p;
  });

  it("an endless sync generator is pulled a slice at a time, not drained", async () => {
    stubApi(new Set());
    let pulled = 0;
    const enqueued: any[] = [];
    const crawler: any = {
      requestHandler: async () => {},
      addRequests: async (reqs: any) => {
        for await (const r of reqs) {
          enqueued.push(r);
          if (enqueued.length >= 600) return; // like a crawl ending (maxRequestsPerCrawl)
        }
      },
      run: async () => {},
    };
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    function* endless() {
      for (;;) yield { url: `https://site/${pulled++}` };
    }
    await enhanced.addRequests(endless());
    expect(enqueued).toHaveLength(600);
    expect(pulled).toBeLessThan(1100);
  });

  it("a source error after the first slice surfaces through Crawlee's iteration", async () => {
    stubApi(new Set());
    const seen: any[] = [];
    const crawler: any = {
      requestHandler: async () => {},
      addRequests: async (reqs: any) => {
        for await (const r of reqs) seen.push(r);
      },
      run: async () => {},
    };
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    function* bad() {
      for (let i = 0; i < 500; i++) yield { url: `https://site/${i}` };
      throw new Error("source broke");
    }
    await expect(enhanced.addRequests(bad())).rejects.toThrow("source broke");
    expect(seen).toHaveLength(500);
  });

  it("skips pre-recall for children Crawlee will drop for maxCrawlDepth", async () => {
    const api = stubApi(new Set());
    const { crawler, enqueued } = fakeCrawler();
    crawler.maxCrawlDepth = 1;
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key" });
    function* gen() {
      yield { url: "https://site/ok", crawlDepth: 1 };
      yield { url: "https://site/too-deep", crawlDepth: 2 };
    }
    await enhanced.addRequests(gen());
    expect(api.recalls()).toHaveLength(1);
    expect(api.recalls()[0].body.items.map((i: any) => i.request.url)).toEqual(["https://site/ok"]);
    expect(enqueued).toHaveLength(2);
  });
});
