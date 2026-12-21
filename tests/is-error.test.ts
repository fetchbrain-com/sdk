/**
 * isError / errorKey: error records are kept out of memory and counted per key in the run report.
 * Real Crawlee against a local fixture server; the SDK's API traffic goes to a stubbed fetch.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain } from "../src/enhance";
import { splitErrors, mergeErrorCounts } from "../src/profile";

function fakeApi(known = false) {
  const runReports: any[] = [];
  const learns: any[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (path === "/v1/runs") runReports.push(body);
    if (path === "/v1/recall") {
      const refs: string[] = body.items.map((i: { ref: string }) => i.ref);
      return new Response(
        JSON.stringify(known ? { known: refs.map((ref) => ({ ref, data: { cached: 1 } })), unknown: [] } : { known: [], unknown: refs }),
        { status: 200 },
      );
    }
    if (path === "/v1/learn") {
      learns.push(body);
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  return { runReports, learns, fetchImpl };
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
type Rec = Record<string, unknown>;

async function runPages(pages: Rec[][], extra: Record<string, unknown>, opts: { known?: boolean; recall?: boolean; handler?: (ctx: any, i: number) => Promise<void> } = {}) {
  const api = fakeApi(opts.known);
  vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
  let i = 0;
  const crawler = new CheerioCrawler(
    {
      requestHandler: async (ctx) => {
        const n = i++;
        if (opts.handler) await opts.handler(ctx, n);
        else await ctx.pushData(pages[n]);
      },
      maxRequestRetries: 0,
    },
    storage(),
  );
  FetchBrain.enhance(crawler, { apiKey: "fb_test_key", recall: opts.recall ?? false, scraper: "shop", ...extra });
  await crawler.run(pages.map((_, n) => ({ url: `${base}/p${n}`, label: "DETAIL" })));
  return api;
}

const isError = (r: Rec) => !!r.__err;
const errorKey = (r: Rec) => String(r.type);

describe("splitErrors", () => {
  it("splits ok from errors and counts per key", () => {
    const { ok, errors } = splitErrors([{ a: 1 }, { __err: true, type: "404" }, { __err: true, type: "404" }], { isError, errorKey });
    expect(ok).toEqual([{ a: 1 }]);
    expect(Object.fromEntries(errors)).toEqual({ "404": 2 });
  });

  it("defaults the key to 'error', truncates keys to 64 chars", () => {
    expect(Object.fromEntries(splitErrors([{ __err: 1 }], { isError }).errors)).toEqual({ error: 1 });
    const long = "x".repeat(100);
    const r = splitErrors([{ __err: 1, type: long }], { isError, errorKey });
    expect([...r.errors.keys()][0]).toBe("x".repeat(64));
  });

  it("buckets keys beyond 50 distinct into 'other'", () => {
    const items = Array.from({ length: 60 }, (_, n) => ({ __err: 1, type: `k${n}` }));
    const { errors } = splitErrors(items, { isError, errorKey });
    expect(errors.size).toBe(50);
    expect(errors.get("other")).toBe(11);
    expect(errors.has("k48")).toBe(true);
    expect(errors.has("k49")).toBe(false);
  });

  it("treats a throwing isError (or errorKey) as not-an-error / default key", () => {
    const boom = () => {
      throw new Error("boom");
    };
    const a = splitErrors([{ a: 1 }], { isError: boom });
    expect(a.ok).toEqual([{ a: 1 }]);
    expect(a.errors.size).toBe(0);
    const b = splitErrors([{ __err: 1 }], { isError, errorKey: boom });
    expect(Object.fromEntries(b.errors)).toEqual({ error: 1 });
  });
});

describe("mergeErrorCounts", () => {
  it("adds page counts into the run total and keeps the 50-key cap", () => {
    const total = new Map<string, number>();
    for (let n = 0; n < 60; n++) mergeErrorCounts(total, new Map([[`k${n}`, 1]]));
    mergeErrorCounts(total, new Map([["k0", 2]]));
    expect(total.size).toBe(50);
    expect(total.get("k0")).toBe(3);
    expect(total.get("other")).toBe(11);
  });
});

describe("isError in a crawl", () => {
  it("learns only non-error records and reports errors per key", { timeout: 30_000 }, async () => {
    const api = await runPages([[{ a: 1 }, { __err: true, type: "404" }]], { isError, errorKey });
    expect(api.learns).toHaveLength(1);
    expect(JSON.stringify(api.learns[0])).toContain('"a":1');
    expect(JSON.stringify(api.learns[0])).not.toContain("__err");
    expect(api.runReports[0].errors).toEqual({ "404": 1 });
  });

  it("a page whose records all match counts as failed, not empty", { timeout: 30_000 }, async () => {
    const api = await runPages([[{ __err: true, type: "404" }]], { isError, errorKey });
    expect(api.learns).toHaveLength(0);
    const label = Object.values(api.runReports[0].labels)[0] as any;
    expect(label).toMatchObject({ scraped: 1, failed: 1, empty: 0 });
    expect(api.runReports[0].errors).toEqual({ "404": 1 });
  });

  it("a throwing isError learns the record", { timeout: 30_000 }, async () => {
    const api = await runPages([[{ a: 1 }]], {
      isError: () => {
        throw new Error("boom");
      },
    });
    expect(api.learns).toHaveLength(1);
    expect(api.runReports[0].errors).toBeUndefined();
  });

  it("no isError: report has no errors field", { timeout: 30_000 }, async () => {
    const api = await runPages([[{ a: 1 }]], {});
    expect(api.runReports[0]).not.toHaveProperty("errors");
  });

  it("learning:false still counts error records and marks an all-error page failed", { timeout: 30_000 }, async () => {
    const api = await runPages([[{ __err: true, type: "404" }]], { isError, errorKey, learning: false });
    expect(api.learns).toHaveLength(0);
    expect(api.runReports[0].errors).toEqual({ "404": 1 });
    expect(Object.values(api.runReports[0].labels)[0]).toMatchObject({ failed: 1, empty: 0 });
  });

  it("a known page re-run with alwaysRun counts errors and is failed", { timeout: 30_000 }, async () => {
    const api = await runPages([[{ __err: true, type: "404" }]], { isError, errorKey, alwaysRun: true }, { known: true, recall: true });
    expect(api.runReports[0].errors).toEqual({ "404": 1 });
    expect(Object.values(api.runReports[0].labels)[0]).toMatchObject({ failed: 1, empty: 0 });
  });

  it("a page served from memory (brain data) counts nothing", { timeout: 30_000 }, async () => {
    const api = await runPages(
      [[{ __err: true, type: "404" }]],
      { isError, errorKey, alwaysRun: true },
      {
        known: true,
        recall: true,
        handler: async (ctx, n) => {
          await ctx.brain.use();
          await ctx.pushData([{ __err: true, type: "404" }]);
        },
      },
    );
    expect(api.runReports[0].errors).toBeUndefined();
  });
});
