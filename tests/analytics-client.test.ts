import { describe, it, expect, vi, afterEach } from "vitest";
import { FetchBrainClient } from "../src/client";

const body = new Uint8Array([1, 2, 3]);
const mk = () => new FetchBrainClient({ apiKey: "fb_test_x", baseUrl: "https://api.test" });

describe("analytics client methods", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("204 and an empty 2xx body are success", async () => {
    for (const res of [() => new Response(null, { status: 204 }), () => new Response("", { status: 202 }), () => new Response("", { status: 200 })]) {
      vi.stubGlobal("fetch", vi.fn(async () => res()));
      expect(await mk().postAnalyticsEvents(body, "r")).toEqual({});
    }
  });

  it("sends gzip headers and no run-id header", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ sampleRate: 0.5 }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    expect(await mk().postAnalyticsEvents(body, "r")).toEqual({ sampleRate: 0.5 });
    const h = (f.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(h["Content-Encoding"]).toBe("gzip");
    expect(h["X-FB-Run-Id"]).toBeUndefined();
  });

  it("a non-JSON or non-object 2xx body is a failure (null), not success", async () => {
    for (const text of ["<html>proxy</html>", "[]", "42", "null"]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(text, { status: 200 })));
      expect(await mk().postAnalyticsEvents(body, "r")).toBeNull();
    }
  });

  it("only 400/413/415/422 drop; other 4xx (403, 404, 408, 409, 425) retry", async () => {
    for (const status of [400, 413, 415, 422]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
      expect(await mk().postAnalyticsEvents(body, "r")).toEqual({ drop: true });
    }
    for (const status of [403, 404, 408, 409, 425]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
      expect(await mk().postAnalyticsEvents(body, "r")).toBeNull();
    }
  });

  it("terminal 4xx drops, 429 pauses and keeps the batch for a retry, 5xx returns null", async () => {
    const c = mk();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 413 })));
    expect(await c.postAnalyticsEvents(body, "r")).toEqual({ drop: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "30" } })));
    const hinted = await c.postAnalyticsEvents(body, "r");
    expect(hinted?.retry).toBe(true);
    expect(hinted?.pauseUntil).toBeGreaterThan(Date.now() + 29_000);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429 })));
    const bare = await c.postAnalyticsEvents(body, "r");
    expect(bare?.retry).toBe(true); // no Retry-After: a default pause, still a retry
    expect(bare?.pauseUntil).toBeGreaterThan(Date.now());
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "999999" } })));
    const huge = await c.postAnalyticsEvents(body, "r");
    expect(huge?.retry).toBe(true);
    expect(huge!.pauseUntil!).toBeLessThanOrEqual(Date.now() + 3_600_000); // clamped to 1 h
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "soon" } })));
    const junk = await c.postAnalyticsEvents(body, "r");
    expect(junk!.pauseUntil!).toBeGreaterThan(Date.now() + 9_000); // default pause
    expect(junk!.pauseUntil!).toBeLessThanOrEqual(Date.now() + 10_000);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    expect(await c.postAnalyticsEvents(body, "r")).toBeNull();
  });

  it("an aborted signal cancels the request and returns null without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn((_u: string, init: RequestInit) => new Promise((_, rej) => {
      init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
    })));
    const ac = new AbortController();
    const p = mk().postAnalyticsEvents(body, "r", ac.signal);
    ac.abort();
    expect(await p).toBeNull();
  });

  it("analytics outages do not open the recall breaker", async () => {
    const c = mk();
    const f = vi.fn(async (url: string) =>
      url.includes("/v1/analytics") ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ known: [], unknown: ["0"] }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    for (let i = 0; i < 6; i++) expect(await c.postAnalyticsEvents(body, "r")).toBeNull();
    const analyticsCalls = f.mock.calls.length;
    expect(await c.postAnalyticsEvents(body, "r")).toBeNull();
    expect(f.mock.calls.length).toBe(analyticsCalls); // analytics breaker open: no request
    const r = await c.recall({ url: "https://example.com/a" } as never);
    expect(f.mock.calls.length).toBe(analyticsCalls + 1); // recall still reaches the API
    expect(r).toBeDefined();
  });

  it("5 non-JSON 2xx replies open the analytics breaker only, not recall's", async () => {
    const f = vi.fn(async (url: string) =>
      url.includes("/v1/analytics") ? new Response("<html>", { status: 200 }) : new Response(JSON.stringify({ known: [], unknown: ["0"] }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    const c = mk();
    for (let i = 0; i < 5; i++) expect(await c.postAnalyticsEvents(body, "r")).toBeNull();
    const calls = f.mock.calls.length;
    expect(await c.postAnalyticsEvents(body, "r")).toBeNull();
    expect(f.mock.calls.length).toBe(calls); // open: no request
    await c.recall({ url: "https://example.com/a" } as never);
    expect(f.mock.calls.length).toBe(calls + 1); // recall breaker still closed
  });

  it("getAnalyticsConfig honours enabled before salt", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ enabled: false }), { status: 200 })));
    expect(await mk().getAnalyticsConfig()).toMatchObject({ enabled: false, salt: "" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ enabled: true, sampleRate: 0.5 }), { status: 200 })));
    expect(await mk().getAnalyticsConfig()).toEqual({ enabled: true, salt: "", sampleRate: 0.5 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ salt: "s" }), { status: 200 })));
    expect(await mk().getAnalyticsConfig()).toBeNull();
  });
});
