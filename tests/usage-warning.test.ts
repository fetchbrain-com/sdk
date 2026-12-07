/**
 * Usage warnings: recall/learn replies carry X-FB-Usage-Warning when the account
 * is at 80% or more of a monthly limit. The SDK logs each limit once per run,
 * lists them in the run summary and tells onUsageWarning listeners. Nothing
 * about it can break a crawl.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain } from "../src/enhance";

const RESETS = "2099-12-17T00:00:00.000Z";

function fakeApi(header: () => string | null, resets: string | null = RESETS) {
  let recallCalls = 0;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    const headers: Record<string, string> = { "content-type": "application/json" };
    const h = header();
    if (h !== null) {
      headers["X-FB-Usage-Warning"] = h;
      if (resets) headers["X-FB-Usage-Resets-At"] = resets;
    }
    if (path === "/v1/recall") {
      recallCalls++;
      return new Response(JSON.stringify({ known: [], unknown: body.items.map((i: any) => i.ref) }), { status: 200, headers });
    }
    if (path === "/v1/learn") {
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 201, headers });
    }
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  return { fetchImpl, recallCalls: () => recallCalls };
}

/** Test pages echo the path; escape it so the page can never carry markup. */
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

let server: http.Server;
let serverUrl: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<html><body><h1>live-${escapeHtml(req.url ?? "")}</h1></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});

const storage = () => new Configuration({ persistStorage: false, purgeOnStart: true });
const reqs = (n: number, tag = "item") => Array.from({ length: n }, (_, i) => ({ url: `${serverUrl}/${tag}/${i}` }));

let warnLines: string[];
let infoLines: string[];
beforeEach(() => {
  warnLines = [];
  infoLines = [];
  vi.restoreAllMocks();
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warnLines.push(a.join(" ")));
  vi.spyOn(console, "info").mockImplementation((...a: unknown[]) => void infoLines.push(a.join(" ")));
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void infoLines.push(a.join(" ")));
});
afterEach(() => vi.restoreAllMocks());

const warningLines = () => warnLines.filter((l) => l.includes("of this month's"));

describe("usage warnings", () => {
  it("logs the warning once per run; summary lists it", { timeout: 30_000 }, async () => {
    const api = fakeApi(() => "recalls=82");
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async ({ pushData }) => pushData({ a: 1 }) }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, maxConcurrency: 1 } as any);
    await crawler.run(reqs(4));

    expect(warningLines()).toHaveLength(1);
    expect(warningLines()[0]).toContain("82% of this month's recalls used (resets 2099-12-17)");
    expect(infoLines.join("\n")).toMatch(/Finished!.*usage warnings: recalls 82%/);

    // A new run warns again (once).
    await crawler.run(reqs(2, "again"));
    expect(warningLines()).toHaveLength(2);
  });

  it("onUsageWarning gets each limit once per run; a throwing listener never breaks the crawl", { timeout: 30_000 }, async () => {
    const api = fakeApi(() => "recalls=85,askCredits=91");
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async ({ pushData }) => pushData({ a: 1 }) }, storage());
    const enhanced = FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, maxConcurrency: 1 } as any);
    const seen: unknown[] = [];
    enhanced.fetchBrain.onUsageWarning((w) => {
      seen.push(w);
      throw new Error("listener bug");
    });
    await crawler.run(reqs(3));

    expect(seen).toEqual([
      { limit: "recalls", percent: 85, resetsAt: RESETS },
      { limit: "askCredits", percent: 91, resetsAt: RESETS },
    ]);
    // Product words in the summary, not wire names.
    expect(infoLines.join("\n")).toMatch(/usage warnings: Ask credits 91%, recalls 85%/);
  });

  it("ignores a malformed header and unknown limits; no reset date when none was sent", { timeout: 30_000 }, async () => {
    let header = "garbage;recalls:90";
    const api = fakeApi(() => header, null);
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, learning: false, maxConcurrency: 1 } as any);
    await crawler.run(reqs(2));
    expect(warningLines()).toEqual([]);

    // Bad entries are dropped one by one; the good one still warns.
    header = "garbage,recalls=abc,cache=90,recalls=-5,learns=50,lookups=88";
    await crawler.run(reqs(2, "mixed"));
    expect(warningLines()).toEqual([expect.stringContaining("88% of this month's recall lookups used")]);
    expect(warningLines()[0]).not.toContain("resets");
  });

  it("no header: no warning and nothing in the summary", { timeout: 30_000 }, async () => {
    const api = fakeApi(() => null);
    vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
    const crawler = new CheerioCrawler({ requestHandler: async () => {} }, storage());
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", preRecall: false, maxConcurrency: 1 } as any);
    await crawler.run(reqs(2));
    expect(warningLines()).toEqual([]);
    expect(infoLines.join("\n")).not.toContain("usage warnings");
  });
});
