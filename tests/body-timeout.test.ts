/**
 * The request timeout bounds the BODY read too, even when the HTTP stack never
 * rejects a stalled body on abort (2026-11-29 real-SDK load test: a stalled
 * pre-recall body hung every run forever). The crawl must keep going.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { FetchBrainClient } from "../src/client";

/** Headers arrive, the body never does, and abort does NOT reject it. */
const stalledBody = () =>
  ({ ok: true, status: 200, statusText: "OK", headers: new Headers(),
     json: () => new Promise(() => {}), body: { cancel: vi.fn(async () => {}) } }) as unknown as Response;

describe("request timeout covers a stalled response body", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("recallBulk settles as fallback instead of hanging", async () => {
    vi.useFakeTimers();
    const res = stalledBody();
    vi.stubGlobal("fetch", vi.fn(async () => res));
    const client = new FetchBrainClient({ apiKey: "fb_test_x", baseUrl: "https://api.test", reportRuns: false });
    const pending = client.recallBulk([{ url: "https://site.test/a" }, { url: "https://site.test/b" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    const results = await pending;
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.fallback)).toBe(true);
    expect((res.body as unknown as { cancel: ReturnType<typeof vi.fn> }).cancel).toHaveBeenCalled();
  });

  it("a body that arrives in time is returned normally", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ known: [], unknown: ["0"] }), { status: 200 })));
    const client = new FetchBrainClient({ apiKey: "fb_test_x", baseUrl: "https://api.test", reportRuns: false });
    const [r] = await client.recallBulk([{ url: "https://site.test/a" }]);
    expect(r).toEqual({ known: false });
  });
});

describe("bulk (pre-)recall and the circuit breaker", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const urls = (n: number) => Array.from({ length: n }, (_, i) => ({ url: `https://site.test/${i}` }));
  const newClient = () => new FetchBrainClient({ apiKey: "fb_test_x", baseUrl: "https://api.test", reportRuns: false });

  it("a slice whose 5 parallel chunks all fail counts as ONE breaker failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    const client = newClient();
    const results = await client.recallBulk(urls(500)); // 5 chunks of 100
    expect(results.every((r) => r.fallback)).toBe(true);
    expect(client.getCircuitState().state).toBe("closed");
  });

  it("three failed slices in a row still open the breaker", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = newClient();
    for (let i = 0; i < 3; i++) await client.recallBulk(urls(500));
    expect(client.getCircuitState().state).toBe("open");
  });

  it("waits up to 10 s for a slow pre-recall instead of 3 s", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_u: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const t = setTimeout(() => resolve(new Response(JSON.stringify({ known: [], unknown: ["0"] }), { status: 200 })), 5_000);
      init.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new DOMException("aborted", "AbortError")); });
    })));
    const pending = newClient().recallBulk(urls(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toEqual([{ known: false }]);
  });
});
