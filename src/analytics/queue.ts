import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { AnalyticsEvent } from './events';

const gzipAsync = promisify(gzip);

export interface QueueOptions {
  maxBatch?: number;
  flushMs?: number;
  capacity?: number;
  /**
   * Events kept while the API is failing, or while a send has been in flight for over a second
   * (default 1,000, about 1 MB): the oldest beyond this are dropped, counted. Back to `capacity`
   * after the next successful send. Run totals are exact counters, not events, so an outage only
   * thins the per-request detail.
   */
  outageCapacity?: number;
  finalFlushTimeoutMs?: number;
  /** Builds the serialized payload from a batch and its flush seq. Default: the bare array. */
  wrap?: (events: AnalyticsEvent[], seq: number) => unknown;
  /** Compressor; default async zlib gzip. Injectable so tests need no real thread-pool work. */
  compress?: (json: string) => Promise<Uint8Array>;
  /** A batch is dropped after this many failed attempts (default 5)... */
  maxBatchAttempts?: number;
  /** ...or this long after its first attempt (default 10 min), whichever comes first. */
  maxBatchAgeMs?: number;
  /** First batch seq (default 0). See startSeqFromEnv. */
  startSeq?: number;
  /** Max UTF-8 bytes of one serialized payload (default MAX_BATCH_BYTES); a larger batch is split. */
  maxBatchBytes?: number;
}

/**
 * Serialized (pre-gzip) payload bound. The API refuses a body over 256 KiB decoded, and a refused
 * batch is lost, so a batch that would pass this is cut short and the rest goes in the next one.
 */
export const MAX_BATCH_BYTES = 200 * 1024;

// Stands in for the events array while the envelope is serialized, so each event is serialized once.
const EVENTS_MARK = '\u0000fetchbrain-events\u0000';
const EVENTS_MARK_JSON = JSON.stringify(EVENTS_MARK);
const eventsPlaceholder = { toJSON: () => EVENTS_MARK } as unknown as AnalyticsEvent[];

const MAX_SEQ = 1e12; // the server rejects seq >= 1e12

/**
 * First seq for a process that may be a restart of the same Apify run (a migration): whole seconds
 * since the run started, times 1000. A restart T s into the run starts at T*1000, above anything the
 * previous process reached (<= 1 flush per 30 s). 0 without a valid start timestamp. Never throws.
 */
export function startSeqFromEnv(env: NodeJS.ProcessEnv = process.env, now = Date.now()): number {
  try {
    const raw = env.APIFY_STARTED_AT || env.ACTOR_STARTED_AT;
    if (!raw) return 0;
    const startedAt = Date.parse(raw);
    if (!Number.isFinite(startedAt)) return 0;
    const seq = Math.max(0, Math.floor((now - startedAt) / 1000)) * 1000;
    return Number.isSafeInteger(seq) && seq < MAX_SEQ ? seq : 0;
  } catch {
    return 0;
  }
}

/**
 * `drop: true` = the server permanently refused this batch (terminal 4xx): discard it.
 * `retry: true` = rate limited: keep the batch (same seq) and resend it once `pauseUntil` passes;
 * not a failure, so it never counts toward the attempt limit or the backoff.
 * null = failed: retry later with backoff.
 */
/** A batch rate limited this many times is given up (counted), even inside maxBatchAgeMs. */
export const MAX_RATE_LIMITED_RESENDS = 30;

type SendResult = { sampleRate?: number; pauseUntil?: number; drop?: boolean; retry?: boolean } | null;
type Send = (gz: Uint8Array, signal: AbortSignal) => Promise<SendResult>;

const MAX_PAUSE_MS = 24 * 60 * 60 * 1000;

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;

/**
 * Fixed-capacity ring of analytics events, shipped gzipped in batches off the
 * crawler's hot path. push() is O(1) and never awaits or serializes. Events
 * stay in the ring until a send succeeds; when it is full the oldest drop.
 */
interface Job {
  seq: number;
  batch: AnalyticsEvent[];
  b0: number;
  n: number;
  attempts: number;
  /** Rate-limited resends so far; capped by MAX_RATE_LIMITED_RESENDS as well as by batch age. */
  limited: number;
  firstAt: number;
  /** The batch's serialized payload, until it is compressed. */
  json?: string;
  /** The batch's compressed payload, built once: a retry resends these bytes (same seq). */
  gz?: Uint8Array;
}

/** A send still unanswered after this long counts as an outage for the ring's capacity. */
const SLOW_SEND_MS = 1_000;

export class AnalyticsQueue {
  dropped = 0;
  sampleRate = 1;

  private readonly maxBatch: number;
  private readonly flushMs: number;
  private readonly capacity: number;
  private readonly outageCapacity: number;
  private readonly finalFlushTimeoutMs: number;
  private readonly wrap: (events: AnalyticsEvent[], seq: number) => unknown;
  private readonly compress: (json: string) => Promise<Uint8Array>;
  private readonly maxBatchAttempts: number;
  private readonly maxBatchAgeMs: number;
  private readonly maxBatchBytes: number;
  private nextSeq: number;
  /** The last batch was cut by size: keep sending instead of waiting for a full batch. */
  private cut = false;
  // A batch whose send failed: retried as-is with the same seq so the server overwrites one chunk.
  private pending: Job | undefined;

  private readonly ring: (AnalyticsEvent | undefined)[];
  /** When the send in flight started (epoch ms), 0 when none is. */
  private sendStartedAt = 0;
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
  private abort: AbortController | undefined;
  private current: Job | undefined;
  private beforeFlush: (() => AnalyticsEvent[]) | undefined;
  /** Extras that did not fit the previous batch (pathological label counts); at most maxBatch. */
  private carry: AnalyticsEvent[] = [];

  constructor(
    private readonly send: Send,
    opts: QueueOptions = {},
  ) {
    const startSeq = opts.startSeq;
    this.nextSeq =
      typeof startSeq === 'number' && Number.isSafeInteger(startSeq) && startSeq >= 0 && startSeq < MAX_SEQ ? startSeq : 0;
    this.maxBatch = opts.maxBatch ?? 250;
    this.flushMs = opts.flushMs ?? 30_000;
    this.capacity = opts.capacity ?? 10_000;
    this.outageCapacity = Math.min(opts.outageCapacity ?? 1_000, this.capacity);
    // 1.2 s, well under the run-end budget (≤2 s extra): the rest of the run's end
    // (learn flush, run report, Crawlee's teardown) and timer jitter come on top,
    // and on a busy 4-core machine that added 0.5-1 s to a 1.8 s bound.
    this.finalFlushTimeoutMs = opts.finalFlushTimeoutMs ?? 1_200;
    this.maxBatchAttempts = opts.maxBatchAttempts ?? 5;
    this.maxBatchAgeMs = opts.maxBatchAgeMs ?? 600_000;
    this.maxBatchBytes = opts.maxBatchBytes ?? MAX_BATCH_BYTES;
    this.compress = opts.compress ?? ((j) => gzipAsync(j));
    this.wrap = opts.wrap ?? ((events) => events);
    this.ring = new Array<AnalyticsEvent | undefined>(this.capacity);
  }

  /** Events currently buffered. */
  get size(): number {
    return this.endIdx - this.startIdx;
  }

  /** Hold every send until `until` (epoch ms), clamped to ≤24 h ahead, like a server pause. NaN is ignored. */
  pause(until: number): void {
    if (typeof until !== 'number' || Number.isNaN(until)) return;
    this.pausedUntil = Math.max(this.pausedUntil, Math.min(until, Date.now() + MAX_PAUSE_MS));
  }

  setBeforeFlush(fn: () => AnalyticsEvent[]): void {
    this.beforeFlush = fn;
  }

  push(e: AnalyticsEvent): void {
    // While sends are failing, or one hangs (no failure yet: a send times out only after 5 s),
    // hold fewer events: an outage must not grow memory to the full ring.
    const outage =
      this.failures > 0 || (this.sendStartedAt > 0 && Date.now() - this.sendStartedAt >= SLOW_SEND_MS);
    const cap = outage ? this.outageCapacity : this.capacity;
    while (this.endIdx - this.startIdx >= cap) {
      this.ring[this.startIdx % this.capacity] = undefined;
      this.startIdx++;
      this.dropped++;
    }
    this.ring[this.endIdx % this.capacity] = e;
    this.endIdx++;
    if (this.endIdx - this.startIdx >= this.maxBatch && this.canKick()) this.kick();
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
      // Cancel work that outlived the deadline: stale results are discarded (generation),
      // the request is aborted, and the batch is kept so a later start() retries it with the same seq.
      if (this.inflight) {
        this.generation++;
        this.abort?.abort();
        if (this.current && !this.pending) this.pending = this.current;
        this.current = undefined;
        this.inflight = undefined;
      }
    }
  }

  /** Synchronous gate so a gated push() allocates nothing. */
  private canKick(): boolean {
    if (this.inflight || !this.timer) return false;
    const now = Date.now();
    return now >= this.notBefore && now >= this.pausedUntil;
  }

  private kick(): void {
    void this.flush(false).catch(() => {});
  }

  private async drain(): Promise<void> {
    const gen = this.generation;
    if (this.inflight) await this.inflight.catch(() => false);
    if (gen !== this.generation) return; // abandoned by stop()'s deadline
    await this.flush(true);
  }

  /** Send batches until the ring has less than a full batch (or, when final, is empty). */
  private async flush(final: boolean): Promise<void> {
    if (this.inflight) return;
    const gen = this.generation;
    const run = (async () => {
      let ok = true;
      for (;;) {
        if (gen !== this.generation) return false;
        const now = Date.now();
        if (now < this.pausedUntil) return ok;
        if (!final && now < this.notBefore) return ok;
        ok = await this.sendOne(gen);
        if (!ok || gen !== this.generation) return false;
        const left = this.size;
        if (left === 0 && this.carry.length === 0) return true;
        if (!final && left < this.maxBatch && this.carry.length === 0 && !this.cut) return true;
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
    const wait = Math.max(0, this.notBefore - Date.now(), this.pausedUntil - Date.now());
    this.retryTimer = setTimeout(() => this.kick(), wait);
    this.retryTimer.unref();
  }

  /** Build and send one batch. True on success or when there was nothing to send. */
  private async sendOne(gen: number): Promise<boolean> {
    let job = this.pending;
    if (!job) {
      let extras: AnalyticsEvent[] = [];
      try {
        extras = this.beforeFlush?.() ?? [];
      } catch {
        extras = [];
      }
      // Queued events + extras never exceed maxBatch (the server rejects larger batches).
      if (this.carry.length > 0) {
        extras = this.carry.concat(extras);
        this.carry = [];
      }
      if (extras.length > this.maxBatch) {
        this.setCarry(extras.slice(this.maxBatch));
        extras = extras.slice(0, this.maxBatch);
      }
      const n = Math.min(this.size, this.maxBatch - extras.length);
      if (n === 0 && extras.length === 0) return true;
      const b0 = this.startIdx;
      const batch: AnalyticsEvent[] = [];
      for (let i = 0; i < n; i++) batch.push(this.ring[(b0 + i) % this.capacity] as AnalyticsEvent);
      for (const e of extras) batch.push(e);
      const seq = this.nextSeq;
      let built: { json: string; k: number };
      try {
        built = this.serialize(batch, seq);
      } catch {
        // An unserializable batch would fail forever: discard it, counted. Its seq was never sent, so it is reused.
        this.dropped += batch.length;
        this.consume(b0, n);
        return true;
      }
      this.nextSeq++;
      this.cut = built.k < batch.length;
      if (built.k < n) {
        // Cut inside the ring part: later ring events stay queued, every extra waits in carry.
        this.setCarry(extras.concat(this.carry));
        job = { seq, batch: batch.slice(0, built.k), b0, n: built.k, attempts: 0, limited: 0, firstAt: Date.now(), json: built.json };
      } else {
        if (built.k < batch.length) this.setCarry(extras.slice(built.k - n).concat(this.carry));
        job = { seq, batch: batch.slice(0, built.k), b0, n, attempts: 0, limited: 0, firstAt: Date.now(), json: built.json };
      }
    }
    this.current = job;
    const ac = new AbortController();
    this.abort = ac;

    let gz: Uint8Array;
    try {
      // Serialized once when the batch was formed; a retry resends the compressed bytes.
      if (!job.gz) {
        job.gz = await this.compress(job.json ?? JSON.stringify(this.wrap(job.batch, job.seq)));
        job.json = undefined;
      }
      gz = job.gz;
    } catch {
      if (gen !== this.generation) return false;
      // An uncompressible batch would fail forever: discard it, counted.
      this.dropped += job.batch.length;
      this.current = undefined;
      this.pending = undefined;
      this.consume(job.b0, job.n);
      return true;
    }

    if (gen !== this.generation) return false;
    let result: SendResult = null;
    this.sendStartedAt = Date.now();
    try {
      result = await this.send(gz, ac.signal);
    } catch {
      result = null;
    } finally {
      this.sendStartedAt = 0;
    }
    if (gen !== this.generation) return false; // abandoned by stop(): discard
    this.current = undefined;

    if (result === null) {
      job.attempts++;
      // Backoff keeps escalating across dropped batches; only a successful send resets it.
      this.failures++;
      const delay = Math.min(BACKOFF_BASE_MS * 2 ** (this.failures - 1), BACKOFF_MAX_MS);
      this.notBefore = Date.now() + delay;
      // Bounded retries: a batch that keeps failing must not block the ring forever.
      // (A server pause is not a failure, so it never counts here; firstAt starts at the first attempt.)
      if (job.attempts >= this.maxBatchAttempts || Date.now() - job.firstAt >= this.maxBatchAgeMs) {
        this.dropped += job.batch.length;
        this.pending = undefined;
        this.consume(job.b0, job.n);
      } else {
        this.pending = job; // keeps its seq and aggregated events for the retry
      }
      return false; // flush() schedules the next attempt at notBefore
    }

    if (result.retry) {
      if (typeof result.pauseUntil === 'number') this.pause(result.pauseUntil);
      job.limited++;
      if (job.limited >= MAX_RATE_LIMITED_RESENDS || Date.now() - job.firstAt >= this.maxBatchAgeMs) {
        // Rate limited too often, or for longer than a failing batch may live: give it up, counted.
        this.dropped += job.batch.length;
        this.pending = undefined;
        this.consume(job.b0, job.n);
      } else {
        this.pending = job; // resent as-is (same seq and bytes) after the pause
      }
      return false; // flush() schedules the resend at pausedUntil
    }

    this.failures = 0;
    this.notBefore = 0;
    if (typeof result.pauseUntil === 'number') this.pause(result.pauseUntil);
    if (result.drop) {
      this.dropped += job.batch.length;
      this.pending = undefined;
      this.consume(job.b0, job.n);
      return true;
    }
    if (typeof result.sampleRate === 'number') this.sampleRate = result.sampleRate;
    this.pending = undefined;
    this.consume(job.b0, job.n);
    return true;
  }

  /**
   * The payload for the longest prefix of `batch` that fits maxBatchBytes (at least one event, so a
   * lone oversized event can't stall the queue; the API refuses it and it is dropped). Each event is
   * serialized once. Throws only if an event can't be serialized.
   */
  private serialize(batch: AnalyticsEvent[], seq: number): { json: string; k: number } {
    const envelope = JSON.stringify(this.wrap(eventsPlaceholder, seq));
    const at = envelope.indexOf(EVENTS_MARK_JSON);
    if (at < 0) return { json: JSON.stringify(this.wrap(batch, seq)), k: batch.length }; // wrap reshaped events
    let bytes = Buffer.byteLength(envelope) - Buffer.byteLength(EVENTS_MARK_JSON) + 2; // + "[]"
    const parts: string[] = [];
    for (const e of batch) {
      const part = JSON.stringify(e);
      const b = Buffer.byteLength(part) + (parts.length > 0 ? 1 : 0); // + ","
      if (parts.length > 0 && bytes + b > this.maxBatchBytes) break;
      parts.push(part);
      bytes += b;
    }
    const json = envelope.slice(0, at) + '[' + parts.join(',') + ']' + envelope.slice(at + EVENTS_MARK_JSON.length);
    return { json, k: parts.length };
  }

  /** Extras waiting for a later batch, bounded to one batch (the oldest beyond it drop, counted). */
  private setCarry(events: AnalyticsEvent[]): void {
    const over = events.length - this.maxBatch;
    if (over > 0) {
      this.dropped += over;
      events = events.slice(over);
    }
    this.carry = events;
  }

  private consume(b0: number, n: number): void {
    // The ring may have dropped some of these while the send was in flight.
    const newStart = Math.max(this.startIdx, b0 + n);
    for (let i = this.startIdx; i < newStart; i++) this.ring[i % this.capacity] = undefined;
    this.startIdx = newStart;
  }
}
