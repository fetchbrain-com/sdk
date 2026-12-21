/**
 * Scraper budgets: a 403 with `details.scope: "scraper"` pauses recall or learn
 * for this scraper's client only, with its own message, quota state and run
 * summary. Account caps keep their messages. No limit ever fails a crawl,
 * including requests recalled at enqueue time whose fetch was skipped.
 *
 * Like quota-visibility.test.ts, only global `fetch` is stubbed; pages come
 * from a local HTTP server so a live fetch is observable.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain } from "../src/enhance";
import { FetchBrainClient } from "../src/client";

const RESETS_AT = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();

type Refusal = { status: number; body: unknown; headers?: Record<string, string> };

const recallBudget = (): Refusal => ({
  status: 403,
  body: {
    error: "This scraper's recall budget is used up for this billing period.",
    details: { code: "HARD_CAP_EXCEEDED", scope: "scraper", scraper: "shop", limit: 1000, resetsAt: RESETS_AT },
  },
});
const learnBudget = (): Refusal => ({
  status: 403,
  body: {
    error: "This scraper's learn budget is used up for this billing period.",
    details: { code: "LEARN_CAP_EXCEEDED", scope: "scraper", scraper: "shop", limit: 1000, resetsAt: RESETS_AT },
  },
});
const accountRecallCap = (): Refusal => ({
  status: 403,
  body: { error: "Forbidden", details: { code: "HARD_CAP_EXCEEDED" } },
});
const rateLimited = (): Refusal => ({
  status: 429,
  body: { error: "Too many recall requests. Slow down and retry.", code: "RATE_LIMITED" },
  headers: { "Retry-After": "10" },
});

function reply(r: Refusal): Response {
  return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
}

/** Fake API: recall/learn answer the given refusal (or succeed), everything else 200. */
function createFakeApi(opts: { recall?: () => Refusal | undefined; learn?: () => Refusal | undefined } = {}) {
  let recallCalls = 0;
  let learnCalls = 0;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (path === "/v1/recall") {
      recallCalls++;
      const r = opts.recall?.();
      if (r) return reply(r);
      return new Response(JSON.stringify({ known: [], unknown: body.items.map((i: any) => i.ref) }), { status: 200 });
    }
    if (path === "/v1/learn") {
      learnCalls++;
      const r = opts.learn?.();
      if (r) return reply(r);
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  return { fetchImpl, recallCalls: () => recallCalls, learnCalls: () => learnCalls };
}

/** Test pages echo the path; escape it so the page can never carry markup. */
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

let server: http.Server;
let serverUrl: string;
let pageHits: string[];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    pageHits.push(req.url ?? "");
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<html><body><h1 id="t">live-${escapeHtml(req.url ?? "")}</h1></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});

const storage = () => new Configuration({ persistStorage: false, purgeOnStart: true });

let infoLines: string[];
let warnLines: string[];
beforeEach(() => {
  infoLines = [];
  warnLines = [];
  pageHits = [];
  vi.restoreAllMocks();
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warnLines.push(a.join(" ")));
  vi.spyOn(console, "info").mockImplementation((...a: unknown[]) => void infoLines.push(a.join(" ")));
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void infoLines.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const RECALL_BUDGET_WARN = "this scraper's monthly recall budget is reached";
const LEARN_BUDGET_WARN = "this scraper's monthly learn budget is reached";
const ACCOUNT_RECALL_WARN =
  "Monthly recall limit reached — recall is paused until your plan resets; pages are fetched normally.";
const countWarn = (text: string) => warnLines.filter((l) => l.includes(text)).length;
const reqs = (n: number, label = "DETAIL") =>
  Array.from({ length: n }, (_, i) => ({ url: `${serverUrl}/item/${i}`, label }));

describe("scraper recall budget", () => {
  it("403 HARD_CAP_EXCEEDED scope scraper → pages scrape live, quotaState recall_budget, one warning 'this scraper's monthly recall budget is reached'", { timeout: 30_000 }, async () => {
    const api = createFakeApi({ recall: recallBudget });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const handled: string[] = [];
    const crawler = new CheerioCrawler(
      { requestHandler: async ({ request }) => void handled.push(request.url), maxConcurrency: 1 },
      storage(),
    );
    const enhanced = FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, scraper: "shop" });
    await crawler.run(reqs(5));

    expect(handled).toHaveLength(5);
    expect(pageHits).toHaveLength(5); // every page fetched live
    expect(api.recallCalls()).toBe(1); // paused after the first refusal
    expect(countWarn(RECALL_BUDGET_WARN)).toBe(1);
    expect(countWarn(ACCOUNT_RECALL_WARN)).toBe(0); // never the account "plan resets" message
    expect(enhanced.fetchBrain.quotaState()).toBe("recall_budget");
    // No URL, key or email in the message.
    const line = warnLines.find((l) => l.includes(RECALL_BUDGET_WARN))!;
    expect(line).not.toContain(serverUrl);
    expect(line).not.toContain("fb_test_key");
    expect(line).toContain(RESETS_AT.slice(0, 10));
  });

  it("run summary prints '(this scraper's recall budget reached)'", { timeout: 30_000 }, async () => {
    const api = createFakeApi({ recall: recallBudget });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {}, maxConcurrency: 1 }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, scraper: "shop" });
    await crawler.run(reqs(3));
    const summary = infoLines.find((l) => l.includes("recalled: "))!;
    expect(summary).toContain("(this scraper's recall budget reached)");
    expect(summary).not.toContain("monthly recall limit reached");
  });

  it("a new run() tries recall again and resumes when the budget allows it", { timeout: 30_000 }, async () => {
    let refused = true;
    const api = createFakeApi({ recall: () => (refused ? recallBudget() : undefined) });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {}, maxConcurrency: 1 }, storage());
    const enhanced = FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, scraper: "shop" });
    await crawler.run(reqs(3));
    expect(api.recallCalls()).toBe(1);

    refused = false; // budget raised in the dashboard
    await crawler.run(reqs(3).map((r) => ({ ...r, url: r.url + "?b" })));
    expect(api.recallCalls()).toBeGreaterThan(1);
    expect(enhanced.fetchBrain.quotaState()).toBe("ok");
  });
});

describe("a limit never fails a request recalled at enqueue time", () => {
  const cases: Array<[string, () => Refusal]> = [
    ["the scraper budget 403", recallBudget],
    ["the account lookup-cap 403", accountRecallCap],
    ["a 429", rateLimited],
  ];
  for (const [name, refusal] of cases) {
    it(`${name}: a request recalled at enqueue time (skipNavigation) whose handler-time recall is refused → skipNavigation cleared, retried, fetched live, not failed`, { timeout: 30_000 }, async () => {
      const api = createFakeApi({ recall: refusal });
      vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
      const handled: string[] = [];
      const failed: string[] = [];
      const crawler = new CheerioCrawler(
        {
          requestHandler: async ({ request, $ }) => void handled.push(`${request.url} ${$("#t").text()}`),
          failedRequestHandler: async ({ request }) => void failed.push(request.url),
          maxConcurrency: 1,
          maxRequestRetries: 2,
        },
        storage(),
      );
      FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, scraper: "shop" });
      // As if pre-recalled as known at enqueue by an earlier process: the marker
      // is on the request, the remembered data is not in this process.
      await crawler.run(
        reqs(2).map((r) => ({ ...r, skipNavigation: true, userData: { __fetchBrainResult: { known: true } } })),
      );

      expect(failed).toEqual([]);
      expect(handled).toHaveLength(2);
      expect(handled.every((h) => h.includes(" live-/item/"))).toBe(true); // the handler saw the live page
      expect(pageHits).toHaveLength(2);
    });
  }

  it("an outage still keeps skipNavigation and retries (the data may come back)", async () => {
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async () => new Response("oops", { status: 500 })) as any);
    const crawler: any = { requestHandler: vi.fn(), run: async () => {} };
    const enhanced: any = FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false });
    const request: any = {
      url: "https://site/p/1",
      userData: { __fetchBrainResult: { known: true } },
      skipNavigation: true,
    };
    await expect(enhanced.requestHandler({ request, pushData: vi.fn() })).rejects.toThrow(/retrying/);
    expect(request.skipNavigation).toBe(true);
    expect(request.noRetry).toBeUndefined();
  });
});

describe("rate limits", () => {
  it("429 falls back live for that request and never pauses recall", async () => {
    let limited = true;
    const api = createFakeApi({ recall: () => (limited ? rateLimited() : undefined) });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const client = new FetchBrainClient({ apiKey: "fb_test_key" });

    const first = await client.recall({ url: "https://example.com/a" });
    expect(first).toMatchObject({ known: false, fallback: true });
    expect(client.quotaState()).toBe("ok");

    limited = false;
    const second = await client.recall({ url: "https://example.com/b" });
    expect(second).toEqual({ known: false }); // reached the API at once, no client-wide wait
    expect(api.recallCalls()).toBe(2);
    expect(client.quotaState()).toBe("ok");
  });
});

describe("scraper learn budget", () => {
  it("learn budget → learns pause, recall continues, quotaState learn_budget", async () => {
    const api = createFakeApi({ learn: learnBudget });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const client = new FetchBrainClient({ apiKey: "fb_test_key", scraper: "shop" });

    await client.learn({ url: "https://example.com/a" }, { a: 1 });
    await client.flushLearnBatch();
    expect(client.quotaState()).toBe("learn_budget");
    expect(api.learnCalls()).toBe(1);

    // Learns pause: no further learn reaches the API.
    const later = await client.learn({ url: "https://example.com/b" }, { b: 1 });
    await client.flushLearnBatch();
    expect(later.status).toBe("rejected");
    expect(api.learnCalls()).toBe(1);

    // Recall continues.
    const r = await client.recall({ url: "https://example.com/c" });
    expect(r).toEqual({ known: false });
    expect(api.recallCalls()).toBe(1);

    expect(countWarn(LEARN_BUDGET_WARN)).toBe(1);
    expect(warnLines.some((l) => l.includes("learning limit reached"))).toBe(false);
  });

  it("warns once per run and clears on the next run", async () => {
    const api = createFakeApi({ learn: learnBudget });
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const client = new FetchBrainClient({ apiKey: "fb_test_key", scraper: "shop" });
    const listener = vi.fn();
    client.onQuotaReached(listener);
    await client.learn({ url: "https://example.com/a" }, { a: 1 });
    await client.flushLearnBatch();
    expect(listener).toHaveBeenCalledWith("learn_budget");

    client.beginRun();
    expect(client.quotaState()).toBe("ok");
    await client.learn({ url: "https://example.com/b" }, { b: 1 });
    await client.flushLearnBatch();
    expect(api.learnCalls()).toBe(2); // the new run tried again
    expect(countWarn(LEARN_BUDGET_WARN)).toBe(2); // once per run
  });
});

describe("Ask", () => {
  it("rejected ask exposes code ASK_CAP_EXCEEDED", async () => {
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async () =>
      new Response(
        JSON.stringify({
          error: "This scraper's Ask credit budget is used up for this billing period.",
          details: { code: "ASK_CAP_EXCEEDED", scope: "scraper", scraper: "shop", limit: 100, resetsAt: RESETS_AT },
        }),
        { status: 403 },
      )) as any);
    const client = new FetchBrainClient({ apiKey: "fb_test_key", scraper: "shop" });
    const res = await client.ask("what changed?");
    expect(res.status).toBe("rejected");
    expect(res.code).toBe("ASK_CAP_EXCEEDED");
    expect(res.error).toContain("budget");
  });
});

describe("account caps", () => {
  it("account caps keep today's messages", async () => {
    let call = 0;
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (input: RequestInfo | URL) => {
      const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
      call++;
      if (path === "/v1/recall") return reply(accountRecallCap());
      return new Response(
        JSON.stringify({ error: "Forbidden", details: { code: "LEARN_CAP_EXCEEDED", resetsAt: RESETS_AT } }),
        { status: 403 },
      );
    }) as any);
    const client = new FetchBrainClient({ apiKey: "fb_test_key" });
    const listener = vi.fn();
    client.onQuotaReached(listener);

    await client.recall({ url: "https://example.com/a" });
    expect(client.quotaState()).toBe("recall_cap");
    expect(countWarn(ACCOUNT_RECALL_WARN)).toBe(1);

    await client.learn({ url: "https://example.com/a" }, { a: 1 });
    await client.flushLearnBatch();
    expect(
      countWarn(
        `FetchBrain learning limit reached for this billing period — learning is paused until ${RESETS_AT.slice(0, 10)} (UTC) or until you upgrade or buy a top-up in the dashboard; recall keeps working.`,
      ),
    ).toBe(1);
    expect(listener.mock.calls.map((c) => c[0])).toEqual(["recall", "learn"]);
    expect(countWarn("budget")).toBe(0);
    expect(call).toBe(2);
  });
});
