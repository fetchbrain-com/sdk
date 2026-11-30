/**
 * Per-run URL-pattern and custom-event aggregates: exact counts, caps with an
 * "other" bucket, antibot.* excluded, and both maps in the run report body.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration } from "crawlee";
import { Aggregates } from "../src/analytics/aggregates";
import { Collector } from "../src/analytics/collector";
import type { AnalyticsEvent } from "../src/analytics/events";
import { FetchBrain } from "../src/enhance";

function collector(random = Math.random) {
  const pushed: AnalyticsEvent[] = [];
  const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 1, setBeforeFlush: () => {} };
  const c = new Collector(queue as any, { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" }, { random });
  return { c, pushed };
}

describe("Aggregates.request", () => {
  it("exact per-pattern counts", () => {
    const a = new Aggregates();
    for (let i = 0; i < 5; i++) a.request("DETAIL", "/p/:id", "scraped", 100);
    a.request("DETAIL", "/p/:id", "failed");
    a.request("DETAIL", "/p/:id", "blocked");
    a.request("DETAIL", "/p/:id", "recalled");
    for (let i = 0; i < 3; i++) a.request("SEARCH", "/search", "scraped", 10);
    const { patterns } = a.toReport();
    expect(patterns["/p/:id"]).toMatchObject({ label: "DETAIL", requests: 8, scraped: 5, failed: 1, blocked: 1 });
    expect(patterns["/p/:id"].navP95).toBeGreaterThan(0);
    expect(patterns["/search"]).toMatchObject({ label: "SEARCH", requests: 3, scraped: 3 });
    expect(patterns["/search"].navP95).toBeLessThan(patterns["/p/:id"].navP95!);
  });

  it("60 patterns: top 50 by request count plus other, sums unchanged", () => {
    const a = new Aggregates();
    let total = 0;
    for (let i = 0; i < 60; i++) {
      const n = i + 1; // pattern 59 busiest
      for (let j = 0; j < n; j++) a.request("L", `/p${i}`, j % 2 ? "scraped" : "failed", 5);
      total += n;
    }
    const { patterns } = a.toReport();
    expect(Object.keys(patterns)).toHaveLength(51);
    expect(patterns["/p59"]).toBeDefined();
    expect(patterns["/p0"]).toBeUndefined(); // smallest folded
    const sum = (k: "requests" | "scraped" | "failed") => Object.values(patterns).reduce((s, p) => s + p[k], 0);
    expect(sum("requests")).toBe(total);
    expect(patterns.other.requests).toBe((1 + 10) * 10 / 2);
    expect(sum("scraped") + sum("failed")).toBe(total);
  });

  it("bounds live state: patterns past the bound fold into other", () => {
    const a = new Aggregates();
    for (let i = 0; i < 1_000; i++) a.request("L", `/x${i}`, "scraped");
    const { patterns } = a.toReport();
    expect(Object.keys(patterns).length).toBeLessThanOrEqual(51);
    expect(Object.values(patterns).reduce((s, p) => s + p.requests, 0)).toBe(1_000);
  });
});

describe("Collector aggregates", () => {
  it("counts every request exactly, even when events are sampled out", () => {
    const pushed: AnalyticsEvent[] = [];
    const queue = { push: (e: AnalyticsEvent) => pushed.push(e), sampleRate: 0.01, setBeforeFlush: () => {} };
    const c2 = new Collector(queue as any, { runId: "r", crawlerType: "x", sdkVersion: "0", platform: "other" }, { random: () => 0.999 });
    for (let i = 0; i < 100; i++) c2.request({ label: "D", outcome: "scraped", retries: 0, url: `http://h/p/${i}` });
    expect(pushed.filter((e) => e.name === "request").length).toBe(0);
    const { patterns } = c2.aggregateReport();
    expect(Object.values(patterns).reduce((s, p) => s + p.requests, 0)).toBe(100);
  });

  it("capture: base keys in custom props never win", () => {
    const { c, pushed } = collector() as any;
    c.capture("x", { client: "a".repeat(16), label: "Z", runId: "evil", ok: 1 }, "DETAIL");
    const e = pushed.find((p: AnalyticsEvent) => p.name === "x");
    expect(e.props.client).toBeUndefined();
    expect(e.props.label).toBe("DETAIL");
    expect(e.props.runId).toBe("r");
    expect(e.props.ok).toBe(1);
  });

  it("capture aggregates count, labels, string tops and numeric stats", () => {
    const { c } = collector();
    c.capture("price_changed", { category: "shoes", delta: -3 }, "DETAIL");
    c.capture("price_changed", { category: "shoes", delta: -3 }, "DETAIL");
    c.capture("price_changed", { category: "bags", delta: 1, flag: true }, "LIST");
    const { custom } = c.aggregateReport();
    expect(custom.price_changed.count).toBe(3);
    expect(custom.price_changed.labels).toEqual({ DETAIL: 2, LIST: 1 });
    expect(custom.price_changed.props.category).toEqual({ kind: "s", top: { shoes: 2, bags: 1 } });
    expect(custom.price_changed.props.delta).toEqual({ kind: "n", sum: -5, min: -3, max: 1 });
    expect(custom.price_changed.props.flag).toEqual({ kind: "b", true: 1, false: 0 });
  });

  it("25 distinct string values: 20 plus other, count preserved", () => {
    const { c } = collector();
    for (let i = 0; i < 25; i++) c.capture("e", { category: `c${i}` });
    const top = (c.aggregateReport().custom.e.props.category as { top: Record<string, number> }).top;
    expect(Object.keys(top)).toHaveLength(21);
    expect(top.other).toBe(5);
    expect(Object.values(top).reduce((s, n) => s + n, 0)).toBe(25);
  });

  it("more than 50 event names: the rest sum under other", () => {
    const { c } = collector();
    for (let i = 0; i < 60; i++) c.capture(`ev${i}`, { n: 1 });
    const { custom } = c.aggregateReport();
    expect(Object.keys(custom)).toHaveLength(51);
    expect(custom.other.count).toBe(10);
    expect(custom.other.props.n).toEqual({ kind: "n", sum: 10, min: 1, max: 1 });
  });

  it("antibot.* events never appear in custom", () => {
    const { c } = collector();
    c.capture("antibot.solve", { solver: "x", ok: true, ms: 5 });
    c.capture("antibot.nonsense", {});
    expect(Object.keys(c.aggregateReport().custom)).toEqual([]);
  });
});

describe("run report body", () => {
  let server: http.Server;
  let serverUrl: string;
  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end("<html><body>ok</body></html>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("carries patterns and custom next to labels", { timeout: 30_000 }, async () => {
    const reports: any[] = [];
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (input: any, init?: RequestInit) => {
      const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
      if (path === "/v1/analytics/config") return new Response(JSON.stringify({ enabled: true, sampleRate: 1, salt: "s" }), { status: 200 });
      if (path === "/v1/analytics/events") return new Response("{}", { status: 200 });
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      if (path === "/v1/recall") return new Response(JSON.stringify({ known: [], unknown: body.items.map((i: any) => i.ref) }), { status: 200 });
      if (path === "/v1/runs") reports.push(body);
      return new Response(JSON.stringify({ received: true, learned: 0, status: "success" }), { status: 200 });
    }) as any);
    const crawler = new CheerioCrawler(
      { requestHandler: async (ctx: any) => void ctx.brain.capture("price_changed", { category: "shoes", delta: 2 }) },
      new Configuration({ persistStorage: false, purgeOnStart: true }),
    );
    FetchBrain.enhance(crawler, { apiKey: "fb_test_key", analytics: { enabled: true } });
    await crawler.run([1, 2, 3].map((i) => ({ url: `${serverUrl}/p/${i}`, label: "DETAIL" })));
    expect(reports).toHaveLength(1);
    const an = reports[0].analytics;
    expect(an.labels.DETAIL.requests).toBe(3);
    expect(Object.values(an.patterns as Record<string, any>).reduce((s, p) => s + p.requests, 0)).toBe(3);
    expect(an.custom.price_changed.count).toBe(3);
    expect(an.custom.price_changed.props.delta).toEqual({ kind: "n", sum: 6, min: 2, max: 2 });
    expect(JSON.stringify(an)).not.toContain("127.0.0.1");
  });
});
