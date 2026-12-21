/**
 * A learn rejection (4xx) is the request being refused, not the API degrading:
 * it must never trip the circuit breaker shared with recall. On the fair-use
 * learn cap (403 details.code LEARN_CAP_EXCEEDED) the client stops sending
 * learns for the rest of its life, warns once, and keeps recalling.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FetchBrainClient, parseRetryAfter } from "../src/client";

const capBody = JSON.stringify({
  error: "Monthly learning limit reached.",
  code: "FORBIDDEN",
  details: { code: "LEARN_CAP_EXCEEDED" },
});

function api(learnResponse: () => Response) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (url: string | URL) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === "/v1/learn") return learnResponse();
    return new Response(JSON.stringify({ known: [], unknown: [{ ref: "0" }] }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, learnCalls: () => calls.filter((p) => p === "/v1/learn").length };
}

const newClient = () =>
  new FetchBrainClient({
    apiKey: "fb_test_1",
    baseUrl: "http://x",
    batch: { maxSize: 1, maxWait: 0 },
  });

describe("learn cap / learn 4xx handling", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("learn 4xx never trips the breaker, so recall keeps hitting the API", async () => {
    const a = api(() => new Response(JSON.stringify({ error: "bad" }), { status: 400 }));
    const c = newClient();
    for (let i = 0; i < 5; i++) {
      const r = await c.learn({ url: `https://p/${i}` }, { i });
      expect(r.status).toBe("rejected");
    }
    expect(c.getCircuitState()).toMatchObject({ state: "closed", failures: 0 });
    await c.recall({ url: "https://p/r" });
    expect(a.calls).toContain("/v1/recall");
  });

  it("LEARN_CAP_EXCEEDED stops further learn calls, warns once, recall unaffected", async () => {
    const a = api(() => new Response(capBody, { status: 403 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    for (let i = 0; i < 4; i++) {
      expect((await c.learn({ url: `https://p/${i}` }, { i })).status).toBe("rejected");
    }
    expect(a.learnCalls()).toBe(1);
    const capWarnings = warn.mock.calls.filter((args) => args.join(" ").includes("learning limit"));
    expect(capWarnings).toHaveLength(1);
    expect(c.getCircuitState()).toMatchObject({ state: "closed", failures: 0 });
    await c.recall({ url: "https://p/r" });
    expect(a.calls).toContain("/v1/recall");
  });

  it("the learn pause lifts at the start of the next UTC month", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T23:00:00Z"));
    const a = api(() => new Response(capBody, { status: 403 }));
    const c = newClient();
    await c.learn({ url: "https://p/1" }, {});
    await c.learn({ url: "https://p/2" }, {});
    expect(a.learnCalls()).toBe(1); // paused
    vi.setSystemTime(new Date("2026-12-01T00:00:01Z"));
    await c.learn({ url: "https://p/3" }, {});
    expect(a.learnCalls()).toBe(2); // new month: tries again
    vi.useRealTimers();
  });

  it("the next run sends one learn despite the pause; success clears it (top-up)", async () => {
    let capped = true;
    const a = api(() =>
      capped
        ? new Response(capBody, { status: 403 })
        : new Response(JSON.stringify({ status: "success", learned: 1 }), { status: 200 }),
    );
    const c = newClient();
    c.beginRun();
    await c.learn({ url: "https://p/1" }, {});
    await c.learn({ url: "https://p/2" }, {});
    expect(a.learnCalls()).toBe(1); // paused for the rest of the run
    capped = false; // a top-up was bought
    c.beginRun();
    expect((await c.learn({ url: "https://p/3" }, {})).status).not.toBe("rejected");
    expect(a.learnCalls()).toBe(2);
    await c.learn({ url: "https://p/4" }, {});
    expect(a.learnCalls()).toBe(3); // pause cleared
    expect(c.quotaState()).toBe("ok");
  });

  it("the next run's one learn, refused again, re-arms the pause", async () => {
    const a = api(() => new Response(capBody, { status: 403 }));
    const c = newClient();
    c.beginRun();
    await c.learn({ url: "https://p/1" }, {});
    c.beginRun();
    await c.learn({ url: "https://p/2" }, {});
    await c.learn({ url: "https://p/3" }, {});
    await c.learn({ url: "https://p/4" }, {});
    expect(a.learnCalls()).toBe(2); // one attempt for the new run, then paused again
    expect(c.quotaState()).toBe("learn_cap");
  });

  it("the warning mentions buying a top-up", async () => {
    api(() => new Response(capBody, { status: 403 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    await c.learn({ url: "https://p/1" }, {});
    expect(warn.mock.calls.some((args) => args.join(" ").includes("buy a top-up in the dashboard"))).toBe(true);
  });

  it("learn pause ends at details.resetsAt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const body = JSON.stringify({
      error: "Monthly learning limit reached.",
      code: "FORBIDDEN",
      details: { code: "LEARN_CAP_EXCEEDED", resetsAt: "2026-12-17T00:00:00.000Z" },
    });
    const a = api(() => new Response(body, { status: 403 }));
    const c = newClient();
    await c.learn({ url: "https://p/1" }, {});
    vi.setSystemTime(new Date("2026-12-16T23:59:59Z"));
    await c.learn({ url: "https://p/2" }, {});
    expect(a.learnCalls()).toBe(1); // still paused the day before
    const msg = warn.mock.calls.map((args) => args.join(" ")).find((m) => m.includes("learning limit"));
    expect(msg).toBeDefined();
    expect(msg).not.toContain("1st");
    expect(msg).toContain("2026-12-17");
    vi.setSystemTime(new Date("2026-12-17T00:00:01Z"));
    await c.learn({ url: "https://p/3" }, {});
    expect(a.learnCalls()).toBe(2); // the billing period renewed
    vi.useRealTimers();
  });

  it("an odd or past resetsAt falls back to the 1st of next month (UTC), never throws", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const resetsAt of ["soon", 12, "2020-01-01T00:00:00Z", null]) {
      vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
      const body = JSON.stringify({ error: "x", details: { code: "LEARN_CAP_EXCEEDED", resetsAt } });
      const a = api(() => new Response(body, { status: 403 }));
      const c = newClient();
      expect((await c.learn({ url: "https://p/1" }, {})).status).toBe("rejected");
      vi.setSystemTime(new Date("2026-12-31T23:59:00Z"));
      await c.learn({ url: "https://p/2" }, {});
      expect(a.learnCalls()).toBe(1);
      vi.setSystemTime(new Date("2027-01-01T00:00:01Z"));
      await c.learn({ url: "https://p/3" }, {});
      expect(a.learnCalls()).toBe(2);
      vi.unstubAllGlobals();
    }
    vi.useRealTimers();
  });

  it("the cap code pauses learning whatever 4xx status carries it", async () => {
    const a = api(() => new Response(capBody, { status: 429 }));
    const c = newClient();
    await c.learn({ url: "https://p/1" }, {});
    await c.learn({ url: "https://p/2" }, {});
    expect(a.learnCalls()).toBe(1);
    expect(c.getCircuitState()).toMatchObject({ state: "closed", failures: 0 });
  });

  it("a learn 429 holds queued learns for Retry-After, then resumes; warns once; never trips the recall breaker", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
    let limited = true;
    const a = api(() =>
      limited
        ? new Response(JSON.stringify({ error: "slow down", code: "RATE_LIMITED" }), {
            status: 429,
            headers: { "Retry-After": "10" },
          })
        : new Response(JSON.stringify({ learned: 1, status: "success" }), { status: 201 }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    const first = c.learn({ url: "https://p/0" }, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(await first).toMatchObject({ status: "rejected", learned: 0 }); // this batch is not learned
    limited = false;

    // Learns during the hold are queued, not refused, and nothing is sent.
    const queued = [1, 2, 3].map((i) => c.learn({ url: `https://p/${i}` }, { i }));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(a.learnCalls()).toBe(1);
    expect(c.getCircuitState()).toMatchObject({ state: "closed", failures: 0 });
    await c.recall({ url: "https://p/r" });
    expect(a.calls).toContain("/v1/recall");

    // The hold ends: the queued learns are sent and learned.
    await vi.advanceTimersByTimeAsync(1_000);
    const results = await Promise.all(queued);
    expect(results.every((r) => r.status === "success")).toBe(true);
    expect(a.learnCalls()).toBe(4);
    const rateWarnings = warn.mock.calls.filter((args) => args.join(" ").includes("rate limited"));
    expect(rateWarnings).toHaveLength(1);
    vi.useRealTimers();
  });

  it("a whole batch refused as too large warns once, never per entry, and isn't learned", async () => {
    const a = api(
      () =>
        new Response(
          JSON.stringify({ error: "too large", code: "ENTRY_TOO_LARGE", details: { rejected: [{ index: 0, code: "ENTRY_TOO_LARGE" }] } }),
          { status: 413 },
        ),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    for (let i = 0; i < 5; i++) {
      expect(await c.learn({ url: `https://p/${i}` }, { i })).toEqual({ status: "rejected", learned: 0, errors: ["too_large"] });
    }
    expect(a.learnCalls()).toBe(5);
    expect(warn.mock.calls.filter((args) => args.join(" ").includes("too large to learn"))).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(c.getCircuitState()).toMatchObject({ state: "closed", failures: 0 });
  });

  it("a page the API refused inside an accepted batch is not learned and warns once", async () => {
    api(
      () =>
        new Response(
          JSON.stringify({ learned: 1, status: "partial", rejected: [{ index: 1, code: "ENTRY_TOO_LARGE" }] }),
          { status: 201 },
        ),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = new FetchBrainClient({ apiKey: "fb_test_1", baseUrl: "http://x", batch: { maxSize: 2, maxWait: 0 } });
    const [small, big] = await Promise.all([
      c.learn({ url: "https://p/small" }, { a: 1 }),
      c.learn({ url: "https://p/big" }, { b: 2 }),
    ]);
    expect(small.status).toBe("partial");
    expect(big).toEqual({ status: "rejected", learned: 0, errors: ["too_large"] });
    const again = await Promise.all([c.learn({ url: "https://p/s2" }, {}), c.learn({ url: "https://p/b2" }, {})]);
    expect(again[1].status).toBe("rejected");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("over 20 KB on the free plan, 50 KB on paid plans");
  });

  it("a learn outage warns once, never per entry", async () => {
    vi.useFakeTimers();
    try {
      api(() => new Response("oops", { status: 500 }));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const c = new FetchBrainClient({
        apiKey: "fb_test_1",
        baseUrl: "http://x",
        batch: { maxSize: 1, maxWait: 0 },
        circuitBreaker: { failureThreshold: 100 },
      });
      const all = Promise.all([0, 1, 2, 3].map((i) => c.learn({ url: `https://p/${i}` }, { i })));
      await vi.advanceTimersByTimeAsync(30_000); // the single learn retry waits ~1 s
      expect((await all).every((r) => r.status === "rejected")).toBe(true);
      expect(warn.mock.calls.filter((args) => args.join(" ").includes("could not be sent"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("other learn refusals warn once per run per code; the next run warns again", async () => {
    api(() => new Response(JSON.stringify({ error: "bad", code: "BAD_REQUEST" }), { status: 400 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    for (let i = 0; i < 5; i++) await c.learn({ url: `https://p/${i}` }, { i });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0].join(" "))).toContain("BAD_REQUEST");
    c.beginRun();
    await c.learn({ url: "https://p/next" }, {});
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("learns queued before the learn limit was reached are not sent", async () => {
    let n = 0;
    const a = api(() => (n++ === 0 ? new Response(capBody, { status: 403 }) : new Response("{}", { status: 201 })));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = new FetchBrainClient({ apiKey: "fb_test_1", baseUrl: "http://x", batch: { maxSize: 1, maxWait: 0 } });
    const all = await Promise.all([0, 1, 2, 3, 4].map((i) => c.learn({ url: `https://p/${i}` }, { i })));
    // Up to 3 batches are in flight when the first refusal lands; none is sent after it.
    expect(a.learnCalls()).toBeLessThanOrEqual(3);
    expect(all[0].status).toBe("rejected");
    expect(all.slice(3).every((r) => r.status === "rejected")).toBe(true);
  });

  it("the learn limit pause is at most 32 days, whatever resetsAt says", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
    const far = JSON.stringify({
      error: "limit",
      code: "FORBIDDEN",
      details: { code: "LEARN_CAP_EXCEEDED", resetsAt: "2030-01-01T00:00:00Z" },
    });
    const a = api(() => new Response(far, { status: 403 }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    await c.learn({ url: "https://p/1" }, {});
    vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
    await c.learn({ url: "https://p/2" }, {});
    expect(a.learnCalls()).toBe(1); // still paused at 28 days
    vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
    await c.learn({ url: "https://p/3" }, {});
    expect(a.learnCalls()).toBe(2); // 33 days: tries again
    vi.useRealTimers();
  });

  it("the cap extends an active, shorter 429 pause to the month start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
    let n = 0;
    const a = api(() =>
      n++ === 0
        ? new Response(JSON.stringify({ error: "slow" }), { status: 429, headers: { "Retry-After": "5" } })
        : new Response(capBody, { status: 403 }),
    );
    const c = newClient();
    await c.learn({ url: "https://p/1" }, {}); // 429 → 5s pause
    vi.setSystemTime(new Date("2026-11-22T10:00:06Z"));
    await c.learn({ url: "https://p/2" }, {}); // cap
    vi.setSystemTime(new Date("2026-11-25T00:00:00Z"));
    await c.learn({ url: "https://p/3" }, {});
    expect(a.learnCalls()).toBe(2); // still paused days later
    vi.useRealTimers();
  });

  it("parseRetryAfter handles delta-seconds and HTTP-dates", () => {
    expect(parseRetryAfter("120")).toBe(120);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
    const inAMinute = new Date(Date.now() + 60_000).toUTCString();
    expect(parseRetryAfter(inAMinute)).toBeGreaterThan(50);
  });

  it("a learn 5xx still trips the breaker", async () => {
    api(() => new Response(JSON.stringify({ error: "internal" }), { status: 500 }));
    const c = newClient();
    for (let i = 0; i < 3; i++) await c.learn({ url: `https://p/${i}` }, { i });
    expect(c.getCircuitState()).toMatchObject({ state: "open" });
  });

  it("a server refusal code that is not code-shaped is never echoed; the status is used", async () => {
    api(() => new Response(JSON.stringify({ error: "x", code: "bad code <script>" + "x".repeat(200) }), { status: 400 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    await c.learn({ url: "https://p/1" }, {}).catch(() => {});
    const text = warn.mock.calls.map((a) => a.join(" ")).join("\n");
    expect(text).toContain("(400)");
    expect(text).not.toContain("script");
    expect(text).not.toContain("xxxx");
  });

  it("at most 20 distinct refusal codes warn per run", async () => {
    let n = 0;
    api(() => new Response(JSON.stringify({ error: "x", code: `CODE_${n++}` }), { status: 400 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    for (let i = 0; i < 25; i++) await c.learn({ url: `https://p/${i}` }, {}).catch(() => {});
    expect(warn.mock.calls.filter((a) => a.join(" ").includes("were refused"))).toHaveLength(20);
  });

  it("the SDK's own codes still warn once after 20 server codes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
    let n = 0;
    api(() =>
      n < 20
        ? new Response(JSON.stringify({ error: "x", code: `CODE_${n++}` }), { status: 400 })
        : new Response(JSON.stringify({ error: "slow", code: "RATE_LIMITED" }), { status: 429, headers: { "Retry-After": "1" } }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = newClient();
    for (let i = 0; i < 22; i++) {
      const p = c.learn({ url: `https://p/${i}` }, {}).catch(() => {});
      await vi.advanceTimersByTimeAsync(2_000);
      await p;
    }
    expect(warn.mock.calls.filter((a) => a.join(" ").includes("rate limited"))).toHaveLength(1);
    vi.useRealTimers();
  });
});
