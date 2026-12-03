import { describe, it, expect, vi } from "vitest";
import { RequestBatcher, LearnBatcher } from "../src/batch";
import { createLogger } from "../src/logger";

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

  it("learns flush after 1,000 ms or 50 entries", async () => {
    vi.useFakeTimers();
    try {
      const executor = vi.fn(async () => ({ learned: 1, status: "success" as const }));
      const b = new LearnBatcher(executor, {}, log);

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
});
