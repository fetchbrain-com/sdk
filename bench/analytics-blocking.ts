/**
 * Direct measurement of analytics-caused event-loop blocking (ruling R27).
 *
 * The crawl-level event-loop lag delta cannot resolve the 1 ms budget (an A/A run of
 * identical crawls drifted by +4.75 ms), so the gate times every synchronous
 * analytics block itself with performance.now():
 *  - hot path: what runs on the request path per request: collector.request()
 *    (which pushes into the ring and, every 250 events, synchronously prepares a
 *    batch: beforeFlush + ring slice + wrap + JSON.stringify, up to the first await),
 *    records(), and on some requests enqueued(), error() and capture();
 *  - flush preparation: the synchronous part of one flush of a full 250-event batch;
 *  - retry: the synchronous part of re-sending a failed batch (the batch keeps its
 *    compressed bytes, so nothing is re-serialized);
 *  - run end: runFinished(), labelStats() and aggregateReport() once, on a full run.
 * Gates: p99 hot path per request ≤ 0.5 ms (the handler budget); p99 of every block
 * category ≤ 1 ms (the event-loop budget).
 */
import { performance } from "node:perf_hooks";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { AnalyticsQueue, Collector } from "../src/analytics/collector";
import type { RequestRecord } from "../src/analytics/collector";

export interface BlockStats {
  name: string;
  samples: number;
  p50: number;
  p99: number;
  max: number;
  budget: number;
}

const LABELS = ["LIST", "DETAIL", "SEARCH", "CATEGORY", "REVIEWS"];
const OUTCOMES: RequestRecord["outcome"][] = ["scraped", "scraped", "scraped", "recalled", "skipped", "failed", "blocked"];
const ERRORS = Array.from({ length: 20 }, (_, i) =>
  Object.assign(new Error(`Request failed for https://shop.example/product/${i * 7919} with status ${500 + (i % 4)}`), {
    name: i % 2 ? "TimeoutError" : "Error",
  }),
);

function stats(name: string, xs: number[], budget: number): BlockStats {
  const s = Float64Array.from(xs).sort();
  const at = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  return { name, samples: s.length, p50: at(50), p99: at(99), max: s[s.length - 1], budget };
}

function base(runId: string) {
  return { runId, scraper: "bench", crawlerType: "CheerioCrawler", sdkVersion: "bench", platform: "other" as const };
}

/**
 * A clock that advances 10 ms per read (~100 requests/s), so adaptive sampling (above
 * 200/s) never thins the events: every request pushes one, the worst case for batches.
 */
function slowClock(): () => number {
  let t = Date.now();
  return () => (t += 10);
}

function record(i: number): RequestRecord {
  const outcome = OUTCOMES[i % OUTCOMES.length];
  return {
    label: LABELS[i % LABELS.length],
    outcome,
    retries: outcome === "failed" ? 2 : 0,
    url: `https://shop.example/${LABELS[i % LABELS.length].toLowerCase()}/${i}?page=${i % 9}`,
    statusCode: outcome === "blocked" ? 403 : outcome === "failed" ? 500 : 200,
    navMs: 50 + (i % 400),
    handlerMs: 1 + (i % 30),
    recallMs: outcome === "recalled" ? 20 : undefined,
    bytes: 20_000 + (i % 5_000),
    blockType: outcome === "blocked" ? "403" : undefined,
    blockedAttempts: outcome === "blocked" ? 1 : 0,
  };
}

export async function blockingBench(requests = 200_000): Promise<BlockStats[]> {
  // --- hot path, with a running queue whose sends succeed asynchronously.
  const queue = new AnalyticsQueue(async () => ({}), {
    wrap: (events, seq) => ({ runId: "bench-run", scraper: "bench", seq, events }),
  });
  const collector = new Collector(queue, base("bench-run"), { now: slowClock() });
  collector.runStarted({ maxConcurrency: 50 });
  queue.start();
  const hot: number[] = [];
  const warmup = 20_000;
  for (let i = 0; i < warmup + requests; i++) {
    const r = record(i);
    const t0 = performance.now();
    collector.request(r);
    collector.records(r.label, 1);
    if (i % 5 === 0) collector.enqueued(r.label, "DETAIL", 20, 3);
    if (r.outcome === "failed") collector.error(r.label, ERRORS[i % ERRORS.length]);
    if (i % 50 === 0) collector.capture("price_changed", { category: "shoes", delta: i % 7 }, r.label);
    const dt = performance.now() - t0;
    if (i >= warmup) hot.push(dt);
    // Yield like a crawl does between requests (50 in flight), so batches get sent.
    if (i % 50 === 49) await yieldLoop();
  }

  // --- run end, on the full state built above.
  const t1 = performance.now();
  collector.runFinished({ durationMs: 60_000 });
  collector.labelStats();
  collector.aggregateReport();
  const runEnd = performance.now() - t1;
  await queue.stop();

  // --- flush preparation and retry: synchronous part of a flush of 250 real events.
  const prep: number[] = [];
  const retry: number[] = [];
  let ok = false;
  const q2 = new AnalyticsQueue(async () => (ok ? {} : null), {
    wrap: (events, seq) => ({ runId: "bench-run", scraper: "bench", seq, events }),
    maxBatchAttempts: 1_000,
  });
  const c2 = new Collector(q2, base("bench-run"), { now: slowClock() });
  const flush = (q2 as unknown as { flush(final: boolean): Promise<void> }).flush.bind(q2);
  for (let b = 0; b < 300; b++) {
    for (let i = 0; i < 250; i++) {
      const r = record(b * 250 + i);
      c2.request(r);
      c2.records(r.label, 1);
    }
    ok = false;
    let t = performance.now();
    let p = flush(true); // first attempt fails
    if (b >= 20) prep.push(performance.now() - t);
    await p;
    for (let k = 0; k < 3; k++) {
      ok = k === 2; // two failed retries, then success
      t = performance.now();
      p = flush(true);
      if (b >= 20) retry.push(performance.now() - t);
      await p;
    }
  }

  return [
    stats("hot path per request", hot, 0.5),
    stats("flush preparation (250 events)", prep, 1),
    stats("retry of a failed batch", retry, 1),
    stats("run end (once)", [runEnd], 1),
  ];
}
