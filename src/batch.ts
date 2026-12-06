import type { BatchConfig, LearnedData, RecallResult, Logger, LearnResponse, RawRequest } from "./types";

/**
 * Learns are sent in the background, so nothing ties their rate to the crawl's
 * own concurrency. These caps keep a slow API from piling up open requests
 * (each up to 50 entries x 50KB) and unbounded memory in the scraper.
 */
export const MAX_CONCURRENT_LEARN_FLUSHES = 3;
export const MAX_QUEUED_LEARNS = 500;

/** Recall answers a request that is waiting, so its batch window stays short. */
const DEFAULT_RECALL_CONFIG: BatchConfig = {
  maxSize: 50,
  maxWait: 50, // 50ms
};

/**
 * During a crawler run, learns are sent in the background and each request
 * counts at least 10 toward the learn cap, so a longer window packs more entries
 * into each request. The run-end flush (forceFlush) does not wait for it and does not send during it.
 */
const DEFAULT_LEARN_CONFIG: BatchConfig = {
  maxSize: 50,
  maxWait: 1_000, // 1s
};

/**
 * Outside a crawler run a caller usually awaits each learn() in turn, so the
 * window stays as short as recall's: a 1 s wait would slow every call.
 */
export const IDLE_LEARN_WAIT_MS = 50;

interface PendingRequest {
  ref: string;
  request: RawRequest;
  resolve: (result: RecallResult) => void;
  reject: (error: Error) => void;
}

type BatchExecutor = (items: { ref: string; request: RawRequest }[]) => Promise<Map<string, RecallResult>>;

/**
 * Request Batcher
 *
 * Batches individual URL queries into bulk API calls to reduce connections.
 * Important for high-concurrency scrapers (50-100+ concurrent requests).
 */
export class RequestBatcher {
  private queue: PendingRequest[] = [];
  private flushTimeout: ReturnType<typeof setTimeout> | null = null;
  private config: BatchConfig;
  private executor: BatchExecutor;
  private logger: Logger;
  private refSeq = 0;

  constructor(
    executor: BatchExecutor,
    config: Partial<BatchConfig> = {},
    logger: Logger,
  ) {
    this.executor = executor;
    this.config = { ...DEFAULT_RECALL_CONFIG, ...config };
    this.logger = logger;
  }

  /**
   * Add a request to the batch queue
   */
  async query(request: RawRequest): Promise<RecallResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ ref: String(this.refSeq++), request, resolve, reject });

      // Flush immediately if batch is full
      if (this.queue.length >= this.config.maxSize) {
        this.flush();
        return;
      }

      // Schedule flush if not already scheduled
      if (!this.flushTimeout) {
        this.flushTimeout = setTimeout(() => this.flush(), this.config.maxWait);
      }
    });
  }

  /**
   * Flush the current batch
   */
  private async flush(): Promise<void> {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }

    if (this.queue.length === 0) {
      return;
    }

    // Take current queue and reset
    const batch = this.queue.splice(0, this.config.maxSize);
    const items = batch.map((r) => ({ ref: r.ref, request: r.request }));

    this.logger.debug(`Flushing batch of ${items.length} requests`);

    try {
      const results = await this.executor(items);

      // Resolve all pending requests, fallback to {known:false} if ref missing
      for (const r of batch) {
        r.resolve(results.get(r.ref) ?? { known: false });
      }
    } catch (error) {
      // Reject all pending requests
      for (const r of batch) {
        r.reject(error as Error);
      }
    }

    // If there are more items in queue, schedule another flush
    if (this.queue.length > 0) {
      this.flushTimeout = setTimeout(() => this.flush(), this.config.maxWait);
    }
  }

  /**
   * Get current queue size
   */
  getQueueSize(): number {
    return this.queue.length;
  }

  /**
   * Clear the queue (for cleanup)
   */
  clear(): void {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }

    // Resolve all pending with fallback
    for (const r of this.queue) {
      r.resolve({ known: false, fallback: true });
    }
    this.queue = [];
  }
}

// =============================================================================
// LEARN BATCHER
// =============================================================================

interface LearnEntry {
  request: RawRequest;
  data: LearnedData;
}

interface PendingLearnRequest {
  entry: LearnEntry;
  resolve: (result: LearnResponse) => void;
  reject: (error: Error) => void;
}

type LearnBatchExecutor = (entries: { request: RawRequest; data: LearnedData }[]) => Promise<LearnResponse>;

/**
 * Learn Request Batcher
 *
 * Batches individual learn calls into bulk API calls to reduce connections.
 * Critical for high-concurrency scrapers that push data frequently.
 */
export class LearnBatcher {
  private queue: PendingLearnRequest[] = [];
  private flushTimeout: ReturnType<typeof setTimeout> | null = null;
  private config: BatchConfig;
  private executor: LearnBatchExecutor;
  private logger: Logger;
  /** Flushes whose API call has not settled yet (awaited by forceFlush). */
  private inFlight = new Set<Promise<void>>();
  /**
   * Callers of waitForRoom(), oldest first. A settling flush wakes only as many
   * as there are free backlog slots: waking all of them would tell each one
   * "room" when only some fit, and the rest would then be dropped.
   */
  private roomWaiters: (() => void)[] = [];
  /** A crawler run is in progress: wait the full window (see setRunActive). */
  private runActive = false;
  /** Epoch ms until which queued batches are held (e.g. the API asked to slow down). */
  private holdUntil: () => number;
  /** Called with the number of queued learns dropped at run end during a hold. */
  private onHeldDrop: (count: number) => void;

  constructor(
    executor: LearnBatchExecutor,
    config: Partial<BatchConfig> = {},
    logger: Logger,
    holdUntil: () => number = () => 0,
    onHeldDrop: (count: number) => void = () => {},
  ) {
    this.onHeldDrop = onHeldDrop;
    this.executor = executor;
    this.config = { ...DEFAULT_LEARN_CONFIG, ...config };
    this.logger = logger;
    this.holdUntil = holdUntil;
  }

  /**
   * In a crawler run, entries wait up to `maxWait` to fill a batch; otherwise at
   * most IDLE_LEARN_WAIT_MS, so a standalone `await learn()` returns quickly.
   */
  setRunActive(active: boolean): void {
    this.runActive = active;
  }

  private windowMs(): number {
    return this.runActive ? this.config.maxWait : Math.min(this.config.maxWait, IDLE_LEARN_WAIT_MS);
  }

  /** Arm the flush timer (no-op when one is armed). */
  private schedule(delayMs: number): void {
    if (!this.flushTimeout) {
      this.flushTimeout = setTimeout(() => this.flush(), Math.max(0, delayMs));
    }
  }

  /**
   * Add a learn entry to the batch queue
   */
  async learn(
    request: RawRequest,
    data: LearnedData,
  ): Promise<LearnResponse> {
    // Bounded backlog: past the cap the entry is dropped (not learned) rather
    // than held in memory without limit. Callers that can wait use waitForRoom().
    if (this.queue.length >= MAX_QUEUED_LEARNS) {
      this.logger.debug("Learn backlog full; not learning this entry");
      return { status: "rejected", learned: 0, errors: ["backlog_full"] };
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ entry: { request, data }, resolve, reject });

      // Flush immediately if batch is full
      if (this.queue.length >= this.config.maxSize) {
        this.flush();
        return;
      }

      this.schedule(this.windowMs());
    });
  }

  /** True when queued batches are being held (see the constructor's holdUntil). */
  isHeld(): boolean {
    return Date.now() < this.holdUntil();
  }

  /** True when another learn() would be dropped for lack of backlog room. */
  isBacklogFull(): boolean {
    return this.queue.length >= MAX_QUEUED_LEARNS;
  }

  /**
   * Wait until the backlog has room, at most `timeoutMs`. Resolves true when
   * there is room. Bounded so a slow API slows the crawl but never stalls it.
   */
  async waitForRoom(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.isBacklogFull()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          // Timed out: leave the queue so a later wake-up isn't spent on us.
          const i = this.roomWaiters.indexOf(wake);
          if (i !== -1) this.roomWaiters.splice(i, 1);
          resolve();
        }, remaining);
        this.roomWaiters.push(wake);
      });
    }
    return true;
  }

  /**
   * Start sending the next batch, unless MAX_CONCURRENT_LEARN_FLUSHES are
   * already in flight — a settling flush starts the next one.
   */
  private flush(force = false): void {
    if (this.inFlight.size >= MAX_CONCURRENT_LEARN_FLUSHES) {
      if (this.flushTimeout) {
        clearTimeout(this.flushTimeout);
        this.flushTimeout = null;
      }
      return;
    }
    // Held: send nothing until the hold ends, then resume. The run-end flush
    // (force) never waits it out.
    const heldUntil = this.holdUntil();
    if (!force && Date.now() < heldUntil) {
      if (this.flushTimeout) clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
      this.schedule(heldUntil - Date.now());
      return;
    }
    const run = this.flushOnce();
    this.inFlight.add(run);
    void run.finally(() => {
      this.inFlight.delete(run);
      // Start the next batch first (it moves entries out of the backlog), then
      // wake one waiter per free slot below.
      if (this.queue.length >= this.config.maxSize) {
        this.flush();
      } else if (this.queue.length > 0) {
        this.schedule(this.windowMs());
      }
      const free = MAX_QUEUED_LEARNS - this.queue.length;
      for (const wake of this.roomWaiters.splice(0, Math.max(0, free))) wake();
    });
  }

  private async flushOnce(): Promise<void> {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }

    if (this.queue.length === 0) {
      return;
    }

    // Take current queue and reset
    const batch = this.queue.splice(0, this.config.maxSize);
    const entries = batch.map((r) => r.entry);

    this.logger.debug(`Flushing learn batch of ${entries.length} entries`);

    try {
      const result = await this.executor(entries);

      // The API may refuse single entries of an accepted batch (`rejected`, by
      // index): those resolve as not learned; the rest get the batch result.
      const refused = new Map<number, string>();
      for (const item of Array.isArray(result?.rejected) ? result.rejected : []) {
        if (Number.isInteger(item?.index) && item.index >= 0 && item.index < batch.length) {
          refused.set(item.index, typeof item.code === "string" && /^[A-Z0-9_]{1,40}$/.test(item.code) ? item.code : "rejected");
        }
      }
      batch.forEach((r, i) => {
        if (!refused.has(i)) r.resolve(result);
        else {
          const code = refused.get(i)!;
          r.resolve({ status: "rejected", learned: 0, errors: [code === "ENTRY_TOO_LARGE" ? "too_large" : code] });
        }
      });
    } catch (error) {
      // Reject all pending requests
      for (const r of batch) {
        r.reject(error as Error);
      }
    }
    // The next batch is started by flush()'s settle handler (concurrency-capped).
  }

  /**
   * Force flush and wait for completion (for cleanup/shutdown)
   */
  async forceFlush(): Promise<void> {
    // Drain everything queued (possibly several batches) AND wait for flushes
    // started earlier — otherwise learns still in flight are lost at shutdown.
    while (this.queue.length > 0 || this.inFlight.size > 0) {
      if (this.queue.length > 0 && this.isHeld()) {
        // The API asked us to slow down: do not bypass its backoff. These learns
        // are not sent (those pages are fetched again on later runs).
        const dropped = this.queue.splice(0);
        for (const r of dropped) {
          r.resolve({ status: "rejected", learned: 0, errors: ["rate_limited"] });
        }
        for (const wake of this.roomWaiters.splice(0, dropped.length)) wake();
        this.onHeldDrop(dropped.length);
        if (this.flushTimeout) {
          clearTimeout(this.flushTimeout);
          this.flushTimeout = null;
        }
      } else if (this.queue.length > 0) this.flush(true);
      await Promise.allSettled([...this.inFlight]);
    }
  }

  /**
   * Get current queue size
   */
  getQueueSize(): number {
    return this.queue.length;
  }

  /**
   * Clear the queue (for cleanup)
   */
  clear(): void {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }

    // Resolve all pending with rejected status
    for (const r of this.queue) {
      r.resolve({ status: "rejected", learned: 0 });
    }
    this.queue = [];
  }
}
