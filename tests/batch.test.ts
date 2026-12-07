import { describe, it, expect, vi } from "vitest";
import { RequestBatcher, LearnBatcher } from "../src/batch";
import { createLogger } from "../src/logger";
import { FetchBrainClient } from "../src/client";
import { FetchBrain } from "../src/enhance";

const log = createLogger("info", false);

describe("RequestBatcher", () => {
  it("sends each queued request with a unique ref and resolves each by its ref", async () => {
    const executor = vi.fn(async (items: { ref: string; request: { url: string } }[]) => {
      const m = new Map();
      for (const i of items) m.set(i.ref, { known: i.request.url.endsWith("/known"), data: { u: i.request.url } });
      return m;
    });
    const b = new RequestBatcher(executor, { maxSize: 10, maxWait: 1 }, log);
    const [a, k] = await Promise.all([
      b.query({ url: "https://x/unknown" }),
      b.query({ url: "https://x/known" }),
    ]);
    expect(a.known).toBe(false);
    expect(k.known).toBe(true);
    // refs are unique per item
    const sentRefs = executor.mock.calls[0][0].map((i: any) => i.ref);
    expect(new Set(sentRefs).size).toBe(sentRefs.length);
  });

  it("a ref missing from the executor result resolves to {known:false}", async () => {
    const executor = vi.fn(async () => new Map()); // server omits every ref
    const b = new RequestBatcher(executor, { maxSize: 1, maxWait: 0 }, log);
    expect(await b.query({ url: "https://x/a" })).toEqual({ known: false });
  });
});

describe("LearnBatcher", () => {
  it("threads { request, data } entries to the executor", async () => {
    const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
    const b = new LearnBatcher(executor, { maxSize: 1, maxWait: 0 }, log);
    await b.learn({ url: "https://x/a", method: "POST", uniqueKey: "k1" }, { v: 1 });
    expect(executor.mock.calls[0][0][0]).toEqual({ request: { url: "https://x/a", method: "POST", uniqueKey: "k1" }, data: { v: 1 } });
  });
});

describe("batch timing", () => {
  const entry = (i: number) => ({ url: `https://x/${i}` });

  it("during a crawler run, learns flush after 1,000 ms or 50 entries", async () => {
    vi.useFakeTimers();
    try {
      const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
      const b = new LearnBatcher(executor, {}, log);
      b.setRunActive(true);

      // Below 50 entries nothing is sent before 1,000 ms.
      for (let i = 0; i < 3; i++) void b.learn(entry(i), { v: i });
      await vi.advanceTimersByTimeAsync(999);
      expect(executor).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(executor).toHaveBeenCalledTimes(1);
      expect(executor.mock.calls[0][0]).toHaveLength(3);

      // The 50th queued entry flushes at once, without waiting for the timer.
      for (let i = 0; i < 50; i++) void b.learn(entry(100 + i), { v: i });
      await vi.advanceTimersByTimeAsync(0);
      expect(executor).toHaveBeenCalledTimes(2);
      expect(executor.mock.calls[1][0]).toHaveLength(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recall batching still flushes after 50 ms", async () => {
    vi.useFakeTimers();
    try {
      const executor = vi.fn(async () => new Map());
      const b = new RequestBatcher(executor, {}, log);
      void b.query({ url: "https://x/a" });
      await vi.advanceTimersByTimeAsync(49);
      expect(executor).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(executor).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forceFlush sends pending learns at once, without waiting for the timer", async () => {
    vi.useFakeTimers();
    try {
      const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
      const b = new LearnBatcher(executor, {}, log);
      void b.learn(entry(1), { v: 1 });
      expect(executor).not.toHaveBeenCalled();
      await b.forceFlush(); // no timer advance
      expect(executor).toHaveBeenCalledTimes(1);
      expect(b.getQueueSize()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("outside a run, learns flush after 50 ms", async () => {
    vi.useFakeTimers();
    try {
      const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
      const b = new LearnBatcher(executor, {}, log);
      void b.learn(entry(1), { v: 1 });
      await vi.advanceTimersByTimeAsync(49);
      expect(executor).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(executor).toHaveBeenCalledTimes(1);
      // After the run ends the short window applies again.
      b.setRunActive(true);
      b.setRunActive(false);
      void b.learn(entry(2), { v: 2 });
      await vi.advanceTimersByTimeAsync(50);
      expect(executor).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds queued batches until the hold ends, then resumes; forceFlush does not wait it out or bypass it", async () => {
    vi.useFakeTimers();
    try {
      let holdUntil = Date.now() + 10_000;
      const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
      const b = new LearnBatcher(executor, { maxSize: 1, maxWait: 0 }, log, () => holdUntil);
      const done = [b.learn(entry(1), { v: 1 }), b.learn(entry(2), { v: 2 })];
      await vi.advanceTimersByTimeAsync(9_999);
      expect(executor).not.toHaveBeenCalled();
      expect(b.isHeld()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(executor).toHaveBeenCalledTimes(2);
      await Promise.all(done);

      holdUntil = Date.now() + 60_000;
      const third = b.learn(entry(3), { v: 3 });
      await b.forceFlush(); // returns at once, sends nothing during the hold
      expect(executor).toHaveBeenCalledTimes(2);
      expect(await third).toMatchObject({ status: "rejected", errors: ["rate_limited"] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LearnBatcher per-entry refusals", () => {
  it("entries the API refused in an accepted batch resolve as not learned; the rest get the batch result", async () => {
    const result = {
      learned: 2,
      status: "partial" as const,
      rejected: [{ index: 1, code: "ENTRY_TOO_LARGE" }, { index: 7, code: "ENTRY_TOO_LARGE" }, { index: -1, code: "X" }],
    };
    const executor = vi.fn(async () => result);
    const b = new LearnBatcher(executor, { maxSize: 3, maxWait: 0 }, log);
    const [a, big, c] = await Promise.all([
      b.learn({ url: "https://x/a" }, { v: 1 }),
      b.learn({ url: "https://x/big" }, { v: 2 }),
      b.learn({ url: "https://x/c" }, { v: 3 }),
    ]);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(a).toBe(result);
    expect(c).toBe(result);
    expect(big).toEqual({ status: "rejected", learned: 0, errors: ["too_large"] });
  });
});

describe("learn latency", () => {
  function learnApi() {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ learned: 1, status: "success" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("a standalone brain.learn() is sent after 50 ms, not the 1 s run window", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = learnApi();
      const brain = new FetchBrain({ apiKey: "fb_test_1", baseUrl: "http://x" });
      let settled = false;
      const done = brain.learn({ url: "https://x/a", data: { v: 1 } }).then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(49);
      expect(fetchMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(settled).toBe(true);
      expect(await done).toMatchObject({ status: "success" });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("during a run learns wait the 1 s window; after the run, 50 ms again", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = learnApi();
      const client = new FetchBrainClient({ apiKey: "fb_test_1", baseUrl: "http://x" });
      client.beginRun();
      void client.learn({ url: "https://x/a" }, { v: 1 });
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      client.endRun();
      void client.learn({ url: "https://x/b" }, { v: 2 });
      await vi.advanceTimersByTimeAsync(50);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("an entry listed in rejected without a code still resolves as rejected", async () => {
    const executor = vi.fn(async () => ({ learned: 1, status: "partial" as const, rejected: [{ index: 0 }] as any }));
    const b = new LearnBatcher(executor, { maxSize: 2, maxWait: 0 }, log);
    const [a, c] = await Promise.all([b.learn({ url: "https://x/a" }, {}), b.learn({ url: "https://x/b" }, {})]);
    expect(a).toEqual({ status: "rejected", learned: 0, errors: ["rejected"] });
    expect(c.status).toBe("partial");
  });

  it("forceFlush during a hold sends nothing and resolves queued learns as rate_limited", async () => {
    const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
    const b = new LearnBatcher(executor, { maxSize: 10, maxWait: 60_000 }, log, () => Date.now() + 60_000);
    const p = b.learn({ url: "https://x/a" }, {});
    await b.forceFlush();
    expect(await p).toEqual({ status: "rejected", learned: 0, errors: ["rate_limited"] });
    expect(executor).not.toHaveBeenCalled();
    expect(b.getQueueSize()).toBe(0);
  });

  it("forceFlush outside a hold still sends queued learns", async () => {
    const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
    const b = new LearnBatcher(executor, { maxSize: 10, maxWait: 60_000 }, log, () => 0);
    const p = b.learn({ url: "https://x/a" }, {});
    await b.forceFlush();
    expect((await p).status).toBe("success");
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("a rejected entry's odd code becomes 'rejected'", async () => {
    const executor = vi.fn(async () => ({ learned: 0, status: "partial" as const, rejected: [{ index: 0, code: "bad <code>" }] as any }));
    const b = new LearnBatcher(executor, { maxSize: 1, maxWait: 0 }, log);
    expect(await b.learn({ url: "https://x/a" }, {})).toMatchObject({ errors: ["rejected"] });
  });

  it("forceFlush during a hold wakes room waiters and reports the drop once", async () => {
    const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
    const onDrop = vi.fn();
    const b = new LearnBatcher(executor, { maxSize: 1000, maxWait: 60_000 }, log, () => Date.now() + 60_000, onDrop);
    for (let i = 0; i < 500; i++) void b.learn({ url: `https://x/${i}` }, {});
    expect(b.isBacklogFull()).toBe(true);
    const waiter = b.waitForRoom(30_000);
    await b.forceFlush();
    expect(await waiter).toBe(true);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(500);
  });
});
