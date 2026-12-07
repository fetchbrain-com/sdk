/**
 * A learn that times out, fails on the network or gets a 5xx is retried once
 * after a jittered wait; only a batch that fails twice counts toward the
 * breaker shared with recall (2026-11-28 load test: one paused storage shard
 * timed out a run's ~3 in-flight learns at once and opened the breaker).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FetchBrainClient, learnRetryDelayMs } from "../src/client";

function api(learnResponses: Array<() => Response>) {
  let n = 0;
  const fetchMock = vi.fn(async (url: string | URL) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/learn") {
      const next = learnResponses[Math.min(n, learnResponses.length - 1)];
      n++;
      return next();
    }
    return new Response(JSON.stringify({ known: [], unknown: [{ ref: "0" }] }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { learnCalls: () => n };
}

const ok = () => new Response(JSON.stringify({ status: "success", learned: 1 }), { status: 201 });
const unavailable = () => new Response(JSON.stringify({ error: "busy" }), { status: 503, headers: { "Retry-After": "0" } });
const newClient = () => new FetchBrainClient({ apiKey: "fb_test_1", baseUrl: "http://x", batch: { maxSize: 1, maxWait: 0 } });

describe("learn retry", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("one failed attempt is retried and does not touch the breaker", async () => {
    const a = api([unavailable, ok]);
    const c = newClient();
    const r = await c.learn({ url: "https://p/1" }, { i: 1 });
    expect(r.status).toBe("success");
    expect(a.learnCalls()).toBe(2);
    expect(c.getCircuitState()).toMatchObject({ state: "closed", failures: 0 });
  });

  it("a batch that fails twice counts once toward the breaker", async () => {
    const a = api([unavailable]);
    const c = newClient();
    await c.learn({ url: "https://p/1" }, { i: 1 }).catch(() => undefined);
    expect(a.learnCalls()).toBe(2);
    expect(c.getCircuitState()).toMatchObject({ failures: 1 });
  });

  it("a 4xx is not retried", async () => {
    const a = api([() => new Response(JSON.stringify({ error: "bad" }), { status: 400 })]);
    const c = newClient();
    await c.learn({ url: "https://p/1" }, { i: 1 }).catch(() => undefined);
    expect(a.learnCalls()).toBe(1);
  });

  it("without a Retry-After the wait is ~1 s with jitter", () => {
    expect(learnRetryDelayMs(new Error("timeout"), () => 0)).toBe(500);
    expect(learnRetryDelayMs(new Error("timeout"), () => 1)).toBe(1000);
  });

  it("the wait honors Retry-After, capped at 5 s", async () => {
    // random = 0 → the wait is exactly half the base: Retry-After 2 → 1000 ms,
    // Retry-After 60 → capped base 5000 → 2500 ms (distinct from the 1.5/5 s request timeouts).
    vi.spyOn(Math, "random").mockReturnValue(0);
    const waits: number[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== undefined && ms !== 5000 && ms !== 1500) waits.push(ms);
      return real(fn, 0);
    }) as typeof setTimeout);
    for (const [hint, expected] of [["2", 1000], ["60", 2500]] as const) {
      waits.length = 0;
      api([() => new Response("{}", { status: 503, headers: { "Retry-After": hint } }), ok]);
      await newClient().learn({ url: "https://p/1" }, { i: 1 });
      expect(waits).toContain(expected);
    }
  });
});
