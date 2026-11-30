// Consumed by the analytics collector (later Phase 1 tasks); exported ahead of its first importer.
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { AnalyticsEvent } from './events';

const gzipAsync = promisify(gzip);

export interface QueueOptions {
  maxBatch?: number;
  flushMs?: number;
  capacity?: number;
  finalFlushTimeoutMs?: number;
  /** Builds the serialized payload from a batch and its flush seq. Default: the bare array. */
  wrap?: (events: AnalyticsEvent[], seq: number) => unknown;
}

type SendResult = { sampleRate?: number; pauseUntil?: number } | null;
type Send = (gz: Uint8Array) => Promise<SendResult>;

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;

/**
 * Fixed-capacity ring of analytics events, shipped gzipped in batches off the
 * crawler's hot path. push() is O(1) and never awaits or serializes. Events
 * stay in the ring until a send succeeds; when it is full the oldest drop.
 */
export class AnalyticsQueue {
  dropped = 0;
  sampleRate = 1;

  private readonly maxBatch: number;
  private readonly flushMs: number;
  private readonly capacity: number;
  private readonly finalFlushTimeoutMs: number;
  private readonly wrap: (events: AnalyticsEvent[], seq: number) => unknown;
  private nextSeq = 0;
  // A batch whose send failed: retried as-is with the same seq so the server overwrites one chunk.
  private pending: { seq: number; batch: AnalyticsEvent[]; b0: number; n: number } | undefined;

  private readonly ring: (AnalyticsEvent | undefined)[];
  // Absolute indexes: the oldest event is `startIdx`, the next write is `endIdx`.
  private startIdx = 0;
  private endIdx = 0;

  private timer: ReturnType<typeof setInterval> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<boolean> | undefined;
  private generation = 0;
  private failures = 0;
  private notBefore = 0; // backoff gate
  private pausedUntil = 0; // server pause gate
  private beforeFlush: (() => AnalyticsEvent[]) | undefined;

  constructor(
    private readonly send: Send,
    opts: QueueOptions = {},
  ) {
    this.maxBatch = opts.maxBatch ?? 250;
    this.flushMs = opts.flushMs ?? 30_000;
    this.capacity = opts.capacity ?? 10_000;
    this.finalFlushTimeoutMs = opts.finalFlushTimeoutMs ?? 2_000;
    this.wrap = opts.wrap ?? ((events) => events);
    this.ring = new Array<AnalyticsEvent | undefined>(this.capacity);
  }

  /** Events currently buffered. */
  get size(): number {
    return this.endIdx - this.startIdx;
  }

  setBeforeFlush(fn: () => AnalyticsEvent[]): void {
    this.beforeFlush = fn;
  }

  push(e: AnalyticsEvent): void {
    if (this.endIdx - this.startIdx >= this.capacity) {
      this.ring[this.startIdx % this.capacity] = undefined;
      this.startIdx++;
      this.dropped++;
    }
    this.ring[this.endIdx % this.capacity] = e;
    this.endIdx++;
    if (this.endIdx - this.startIdx >= this.maxBatch && !this.inflight) this.kick();
  }

  start(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.kick(), this.flushMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;

    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      deadline = setTimeout(resolve, this.finalFlushTimeoutMs);
      deadline.unref();
    });
    try {
      await Promise.race([this.drain(), timeout]);
    } catch {
      // never throws into the caller's shutdown path
    } finally {
      if (deadline) clearTimeout(deadline);
      // Abandon a send that outlived the deadline so a later start() is not stuck behind it.
      this.generation++;
      this.inflight = undefined;
    }
  }

  private kick(): void {
    void this.flush(false).catch(() => {});
  }

  private async drain(): Promise<void> {
    if (this.inflight) await this.inflight.catch(() => false);
    await this.flush(true);
  }

  /** Send batches until the ring has less than a full batch (or, when final, is empty). */
  private async flush(final: boolean): Promise<void> {
    if (this.inflight) return;
    const gen = this.generation;
    const run = (async () => {
      let ok = true;
      for (;;) {
        const now = Date.now();
        if (now < this.pausedUntil) return ok;
        if (!final && now < this.notBefore) return ok;
        ok = await this.sendOne();
        if (!ok) return false;
        const left = this.size;
        if (left === 0 || (!final && left < this.maxBatch)) return true;
      }
    })();
    this.inflight = run;
    let ok = false;
    try {
      ok = await run;
    } catch {
      ok = false;
    }
    if (gen !== this.generation) return; // abandoned by stop()
    this.inflight = undefined;
    if (!ok) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (!this.timer) return; // stopped: no background work
    const wait = Math.max(0, this.notBefore - Date.now());
    this.retryTimer = setTimeout(() => this.kick(), wait);
    this.retryTimer.unref();
  }

  /** Build and send one batch. True on success or when there was nothing to send. */
  private async sendOne(): Promise<boolean> {
    let job = this.pending;
    if (!job) {
      let extras: AnalyticsEvent[] = [];
      try {
        extras = this.beforeFlush?.() ?? [];
      } catch {
        extras = [];
      }
      const n = Math.min(this.size, this.maxBatch);
      if (n === 0 && extras.length === 0) return true;
      const b0 = this.startIdx;
      const batch: AnalyticsEvent[] = [];
      for (let i = 0; i < n; i++) batch.push(this.ring[(b0 + i) % this.capacity] as AnalyticsEvent);
      for (const e of extras) batch.push(e);
      job = { seq: this.nextSeq++, batch, b0, n };
    }

    let gz: Uint8Array;
    try {
      gz = await gzipAsync(JSON.stringify(this.wrap(job.batch, job.seq)));
    } catch {
      // An unserializable batch would fail forever: discard it.
      this.pending = undefined;
      this.consume(job.b0, job.n);
      return true;
    }

    let result: SendResult = null;
    try {
      result = await this.send(gz);
    } catch {
      result = null;
    }

    if (result === null) {
      this.failures++;
      const delay = Math.min(BACKOFF_BASE_MS * 2 ** (this.failures - 1), BACKOFF_MAX_MS);
      this.notBefore = Date.now() + delay;
      this.pending = job; // keeps its seq and aggregated events for the retry
      return false;
    }

    this.failures = 0;
    this.notBefore = 0;
    if (typeof result.sampleRate === 'number') this.sampleRate = result.sampleRate;
    if (typeof result.pauseUntil === 'number') this.pausedUntil = Math.max(this.pausedUntil, result.pauseUntil);
    this.pending = undefined;
    this.consume(job.b0, job.n);
    return true;
  }

  private consume(b0: number, n: number): void {
    // The ring may have dropped some of these while the send was in flight.
    const newStart = Math.max(this.startIdx, b0 + n);
    for (let i = this.startIdx; i < newStart; i++) this.ring[i % this.capacity] = undefined;
    this.startIdx = newStart;
  }
}
