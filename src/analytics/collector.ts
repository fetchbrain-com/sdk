// Loaded lazily by enhance.ts (dynamic import) only when `analytics.enabled`.
import type { AnalyticsEvent, BaseProps, Outcome } from './events';
import type { AnalyticsQueue } from './queue';
import { detectBlockType } from './block';
import { generalizeUrlPath } from './url';
import { OVERFLOW_KEY, hashClient as hashClientImpl, sanitizeContext as sanitizeContextImpl, sanitizeCustom } from './events';
import { fingerprint, scrubMessage, topProjectFrame } from './scrub';
import { Aggregates, BUCKETS, bucketOf, percentile } from './aggregates';
import type { CustomStats, PatternStats } from './aggregates';

export type { CustomStats, PatternStats } from './aggregates';

export { AnalyticsQueue, startSeqFromEnv } from './queue';

declare const __FB_SDK_VERSION__: string | undefined;
/** Injected at build time by tsup (and vitest) from package.json. */
export const SDK_VERSION: string = typeof __FB_SDK_VERSION__ === 'string' ? __FB_SDK_VERSION__ : 'dev';

export interface LabelStats {
  requests: number;
  scraped: number;
  recalled: number;
  skipped: number;
  bypassed: number;
  failed: number;
  blocked: number;
  blockedAttempts: number;
  retries: number;
  records: number;
  bytes: number;
  navP50?: number;
  navP95?: number;
  handlerP95?: number;
  enqueued: Record<string, number>;
  alreadyQueued: Record<string, number>;
  /** Final status code → count, ≤20 codes, the rest under "other". */
  status: Record<string, number>;
}

export interface RequestRecord {
  label: string;
  outcome: Outcome;
  retries: number;
  url: string;
  statusCode?: number;
  navMs?: number;
  handlerMs?: number;
  recallMs?: number;
  bytes?: number;
  blockType?: string;
  blockedAttempts?: number;
  /** Context, or a thunk evaluated only when the event is kept (after sampling). */
  context?: Record<string, string | number> | (() => Record<string, string | number> | undefined);
}

const BLOCKED_STATUS = new Set([403, 429, 503]);
// detectBlockType's message markers that mean blocked ("rate limit" maps to "429"); "timeout" does not.
const BLOCKED_MESSAGE_TYPES = new Set(['captcha', 'blocked', '429']);

const MAX_LABELS = 50;
const MAX_STATUS_CODES = 20;
const MAX_CHILD_LABELS = 50;

// Adaptive sampling: above this many requests/s, routine request events are sampled.
const SAMPLE_THRESHOLD = 200;
// Rate window: sliding 10 s as 10 slots of 1 s (O(1) state; a slot is cleared as time moves past it).
const SLOTS = 10;
const SLOT_MS = 1_000;
const ROUTINE: ReadonlySet<Outcome> = new Set<Outcome>(['scraped', 'recalled', 'skipped']);

// Error grouping bounds (per run).
const MAX_FINGERPRINTS = 1_000;
const MAX_RAW_KEYS = 2_000;
const RAW_KEY_CHARS = 300;
const OVERFLOW_FINGERPRINT = 'overflow';
const MAX_REJECTED_NAMES_LOGGED = 100;

interface ErrorGroup {
  fingerprint: string;
  errorClass: string;
  message: string;
  frame?: string;
  count: number;
}

export interface CollectorOptions {
  /** First event seq (default 0): above any seq an earlier process of the same run used. */
  startSeq?: number;
  /** Clock for the rate window (tests). Default Date.now. */
  now?: () => number;
  /** Uniform [0,1) source for sampling (tests). Default Math.random. */
  random?: () => number;
  /** Debug log sink. */
  debug?: (msg: string) => void;
}

export interface RunStartedProps {
  memoryMb?: number;
  maxConcurrency?: number;
}

export interface RunFinishedProps {
  durationMs: number;
}

/** Class name of a thrown value, as a short identifier. Never throws. */
function errorClassOf(err: unknown): string {
  try {
    if (err instanceof Error) {
      const n = err.constructor?.name || err.name;
      return typeof n === 'string' && /^[\w$.]{1,64}$/.test(n) ? n : 'Error';
    }
    return err === null ? 'null' : typeof err;
  } catch {
    return 'Error';
  }
}

/** Raw message of a thrown value; a hostile getter/toString yields "". Never throws. */
function rawMessageOf(err: unknown): string {
  try {
    if (err instanceof Error) return typeof err.message === 'string' ? err.message : String(err.message);
    if (typeof err === 'string') return err;
    return String(err);
  } catch {
    return '';
  }
}

function stackOf(err: unknown): string | undefined {
  try {
    const s = (err as { stack?: unknown } | null)?.stack;
    return typeof s === 'string' ? s : undefined;
  } catch {
    return undefined;
  }
}

interface LabelState {
  stats: LabelStats;
  /** record_pushed count not yet sent (summed per label per batch). */
  pendingRecords: number;
  nav: Uint32Array;
  navN: number;
  handler: Uint32Array;
  handlerN: number;
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function newLabelState(): LabelState {
  return {
    stats: {
      requests: 0,
      scraped: 0,
      recalled: 0,
      skipped: 0,
      bypassed: 0,
      failed: 0,
      blocked: 0,
      blockedAttempts: 0,
      retries: 0,
      records: 0,
      bytes: 0,
      // Keyed by developer labels: no prototype, so "__proto__" is an ordinary key.
      enqueued: Object.create(null) as Record<string, number>,
      alreadyQueued: Object.create(null) as Record<string, number>,
      status: {},
    },
    pendingRecords: 0,
    nav: new Uint32Array(BUCKETS),
    navN: 0,
    handler: new Uint32Array(BUCKETS),
    handlerN: 0,
  };
}

/** Hostname only; never the URL. */
function domainOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Per-run analytics: exact in-memory counters per label and one `request` event
 * per request at its final outcome. Hot path is O(1): one event object, counter
 * increments and a histogram bucket; no sorting, no per-request growth.
 */
const RESERVED_PROPS = new Set([
  'client', 'scraper', 'runId', 'seq', 'ts', 'label', 'crawlerType', 'sdkVersion', 'platform', 'weight', 'context',
]);

export class Collector {
  private seq = 0;
  private readonly labels = new Map<string, LabelState>();
  private readonly aggregates = new Aggregates();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly debug: (msg: string) => void;

  // Rate window state.
  private readonly slots = new Uint32Array(SLOTS);
  private slotAbs = -1; // absolute index (time / SLOT_MS) of the newest slot
  private windowSum = 0;

  // Error grouping.
  private readonly groups = new Map<string, ErrorGroup>();
  private readonly rawKeys = new Map<string, string>(); // class+message+frame -> fingerprint
  private readonly rejectedNames = new Set<string>();

  constructor(
    private readonly queue: AnalyticsQueue,
    private readonly base: Omit<BaseProps, 'seq' | 'ts' | 'label'>,
    opts: CollectorOptions = {},
  ) {
    const start = opts.startSeq;
    if (typeof start === 'number' && Number.isSafeInteger(start) && start > 0) this.seq = start;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.debug = opts.debug ?? (() => {});
    // One record_pushed per label per batch, built just before each batch is sent.
    queue.setBeforeFlush(() => this.drainRecords());
  }

  /** Validated `context` keys from the developer's callback result (≤3 keys, values ≤64 chars). */
  sanitizeContext(raw: unknown): Record<string, string | number> | undefined {
    return sanitizeContextImpl(raw);
  }

  /** Salted buyer hash; exposed here so enhance.ts never imports events.ts statically. */
  static hashClient(apifyUserId: string, salt: string): string {
    return hashClientImpl(apifyUserId, salt);
  }

  private label(label: string): LabelState {
    let s = this.labels.get(label);
    if (s) return s;
    const key = this.labels.size < MAX_LABELS ? label : OVERFLOW_KEY;
    s = this.labels.get(key);
    if (!s) {
      s = newLabelState();
      this.labels.set(key, s);
    }
    return s;
  }

  /** Base props, applied last so no caller field can overwrite them. */
  private props(label: string): BaseProps {
    return { ...this.base, seq: this.seq++, ts: Date.now(), label };
  }

  /**
   * Block type of a failed attempt, or undefined when it was not blocked. Blocked =
   * status 403/429/503 or a captcha/blocked/rate-limit message; 404, 500, timeouts
   * and plain handler errors are failures, not blocks.
   */
  blockType(statusCode: number | undefined, message: string | undefined): string | undefined {
    // Two independent axes: a blocking status, else a blocking message (whatever the status).
    if (statusCode !== undefined && BLOCKED_STATUS.has(statusCode)) return String(statusCode);
    const byMsg = message ? detectBlockType(undefined, message) : undefined;
    return byMsg !== undefined && BLOCKED_MESSAGE_TYPES.has(byMsg) ? byMsg : undefined;
  }

  request(p: RequestRecord): void {
    const s = this.label(p.label);
    const st = s.stats;
    st.requests++;
    st[p.outcome]++;
    st.retries += p.retries;
    const blockedAttempts = p.blockedAttempts ?? 0;
    st.blockedAttempts += blockedAttempts;
    if (isNum(p.bytes)) st.bytes += p.bytes;
    if (isNum(p.navMs)) {
      s.nav[bucketOf(p.navMs)]++;
      s.navN++;
    }
    if (isNum(p.handlerMs)) {
      s.handler[bucketOf(p.handlerMs)]++;
      s.handlerN++;
    }
    if (isNum(p.statusCode)) {
      const code = String(p.statusCode);
      if (code in st.status || Object.keys(st.status).length < MAX_STATUS_CODES) {
        st.status[code] = (st.status[code] ?? 0) + 1;
      } else {
        st.status.other = (st.status.other ?? 0) + 1;
      }
    }

    // Counted whatever the sampling decision: labelStats() and the aggregates stay exact.
    const urlPattern = generalizeUrlPath(p.url);
    this.aggregates.request(p.label, urlPattern, p.outcome, isNum(p.navMs) ? p.navMs : undefined);
    const keep = this.sampleRequest(p.outcome);
    if (keep === 0) return;
    let context: Record<string, string | number> | undefined;
    if (typeof p.context === 'function') {
      try {
        context = p.context();
      } catch {
        context = undefined;
      }
    } else {
      context = p.context;
    }

    const event: AnalyticsEvent = {
      name: 'request',
      props: {
        outcome: p.outcome,
        retries: p.retries,
        statusCode: p.statusCode,
        domain: domainOf(p.url),
        urlPattern,
        navMs: p.navMs,
        handlerMs: p.handlerMs,
        recallMs: p.recallMs,
        bytes: p.bytes,
        blockType: p.blockType,
        blockedAttempts,
        context,
        // Absent weight = 1 (every non-sampled event).
        weight: keep === 1 ? undefined : keep,
        ...this.props(p.label),
      },
    };
    this.queue.push(event);
  }

  /** Requests/s over the last 10 s; counts this request. O(1) amortized. */
  private tickRate(): number {
    const t = this.now();
    const abs = Math.floor(t / SLOT_MS);
    if (this.slotAbs < 0) this.slotAbs = abs;
    if (abs > this.slotAbs) {
      const gap = Math.min(abs - this.slotAbs, SLOTS);
      for (let i = 1; i <= gap; i++) {
        const k = (this.slotAbs + i) % SLOTS;
        this.windowSum -= this.slots[k];
        this.slots[k] = 0;
      }
      this.slotAbs = abs;
    }
    this.slots[this.slotAbs % SLOTS]++;
    this.windowSum++;
    // Divided by the whole 10 s window (never less), so a startup burst does not
    // read as a high rate (sampling starts once the window really holds >2,000).
    // Weights stay exact whatever the estimate, since weight = 1/p.
    return this.windowSum / ((SLOTS * SLOT_MS) / 1000);
  }

  /**
   * 0 = drop, 1 = keep with weight 1, otherwise keep with this weight (1/p).
   * Only routine scraped/recalled/skipped events are sampled, and only above
   * 200 requests/s or when the server asked for a lower sampleRate.
   */
  private sampleRequest(outcome: Outcome): number {
    const rate = this.tickRate();
    if (!ROUTINE.has(outcome)) return 1;
    const sr = this.queue.sampleRate;
    const serverRate = typeof sr === 'number' && sr > 0 && sr <= 1 ? sr : 1;
    const p = Math.min(1, SAMPLE_THRESHOLD / rate) * serverRate;
    if (!(p > 0) || p >= 1) return 1;
    return this.random() < p ? 1 / p : 0;
  }

  /** Records pushed (dataset items). Summed per label; sent as one record_pushed per label per batch. */
  records(label: string, count: number): void {
    if (!isNum(count) || count <= 0) return;
    const s = this.label(label);
    s.stats.records += count;
    s.pendingRecords += count;
  }

  private drainRecords(): AnalyticsEvent[] {
    const out: AnalyticsEvent[] = [];
    for (const [label, s] of this.labels) {
      if (s.pendingRecords <= 0) continue;
      out.push({ name: 'record_pushed', props: { count: s.pendingRecords, ...this.props(label) } });
      s.pendingRecords = 0;
    }
    return out;
  }

  /** Children one handler call enqueued under one child label (count = newly added). */
  enqueued(parentLabel: string, childLabel: string, count: number, alreadyQueued = 0): void {
    const added = isNum(count) && count > 0 ? count : 0;
    const already = isNum(alreadyQueued) && alreadyQueued > 0 ? alreadyQueued : 0;
    if (added + already === 0) return;
    const st = this.label(parentLabel).stats;
    const child =
      hasOwn(st.enqueued, childLabel) || hasOwn(st.alreadyQueued, childLabel) || Object.keys(st.enqueued).length < MAX_CHILD_LABELS
        ? childLabel
        : OVERFLOW_KEY;
    st.enqueued[child] = (hasOwn(st.enqueued, child) ? st.enqueued[child] : 0) + added;
    st.alreadyQueued[child] = (hasOwn(st.alreadyQueued, child) ? st.alreadyQueued[child] : 0) + already;
    this.queue.push({
      name: 'enqueued',
      props: { childLabel: child, count: added, alreadyQueued: already, ...this.props(parentLabel) },
    });
  }

  /**
   * A request's final failure. Grouped by fingerprint (class + scrubbed message +
   * top project frame); the message is scrubbed once per new raw message and the
   * result cached. Each event carries the cumulative per-run count for its
   * fingerprint (the server sets it, never adds).
   *
   * Bounds: at most 1,000 fingerprints per run. Past that, a new fingerprint is
   * counted under the single fingerprint "overflow" (class "Overflow", empty
   * message). The raw-message cache holds ≤2,000 truncated keys; past that, new
   * raw messages are scrubbed without caching.
   */
  error(label: string, err: unknown, context?: Record<string, string | number>): void {
    const errorClass = errorClassOf(err);
    const raw = rawMessageOf(err);
    let frame: string | undefined;
    try {
      frame = topProjectFrame(stackOf(err));
    } catch {
      frame = undefined;
    }
    const rawKey = `${errorClass}\n${frame ?? ''}\n${raw.slice(0, RAW_KEY_CHARS)}`;
    let fp = this.rawKeys.get(rawKey);
    let message = '';
    if (fp === undefined) {
      try {
        message = scrubMessage(raw);
      } catch {
        message = '';
      }
      fp = fingerprint(errorClass, message, frame);
      if (this.rawKeys.size < MAX_RAW_KEYS) this.rawKeys.set(rawKey, fp);
    }
    let g = this.groups.get(fp);
    if (!g) {
      if (this.groups.size < MAX_FINGERPRINTS) {
        g = { fingerprint: fp, errorClass, message, frame, count: 0 };
        this.groups.set(fp, g);
      } else {
        g = this.groups.get(OVERFLOW_FINGERPRINT);
        if (!g) {
          g = { fingerprint: OVERFLOW_FINGERPRINT, errorClass: 'Overflow', message: '', count: 0 };
          this.groups.set(OVERFLOW_FINGERPRINT, g);
        }
      }
    }
    g.count++;
    this.queue.push({
      name: 'error',
      props: {
        fingerprint: g.fingerprint,
        errorClass: g.errorClass,
        message: g.message,
        frame: g.frame,
        count: g.count,
        context,
        ...this.props(label),
      },
    });
  }

  runStarted(p: RunStartedProps): void {
    this.queue.push({
      name: 'run_started',
      props: {
        memoryMb: isNum(p.memoryMb) ? p.memoryMb : undefined,
        maxConcurrency: isNum(p.maxConcurrency) ? p.maxConcurrency : undefined,
        ...this.props(''),
      },
    });
  }

  /** The account hit a monthly limit. The caller emits it at most once per run per cap. */
  quotaReached(cap: 'recall' | 'learn'): void {
    this.queue.push({ name: 'quota_reached', props: { cap, ...this.props('') } });
  }

  /** Exact run totals from the in-memory counters (failed = failed + blocked final outcomes). */
  runFinished(p: RunFinishedProps): void {
    let requests = 0;
    let records = 0;
    let failed = 0;
    for (const s of this.labels.values()) {
      requests += s.stats.requests;
      records += s.stats.records;
      failed += s.stats.failed + s.stats.blocked;
    }
    this.queue.push({
      name: 'run_finished',
      props: { requests, records, failed, durationMs: isNum(p.durationMs) ? p.durationMs : 0, ...this.props('') },
    });
  }

  /**
   * A developer event. Never sampled. Invalid names/props are dropped; each rejected
   * name (reserved, fixed, or invalid) logs one debug line per run.
   */
  capture(name: string, props?: Record<string, unknown>, label = '', context?: Record<string, string | number>): void {
    const clean = sanitizeCustom(name, props);
    if (!clean) {
      if (typeof name === 'string' && name.length > 0) {
        const key = name.slice(0, 64);
        if (!this.rejectedNames.has(key) && this.rejectedNames.size < MAX_REJECTED_NAMES_LOGGED) {
          this.rejectedNames.add(key);
          this.debug(`Analytics: event "${key}" rejected (reserved or invalid name, or invalid props)`);
        }
      }
      return;
    }
    const custom: Record<string, string | number | boolean> = {};
    for (const k of Object.keys(clean.props)) if (!RESERVED_PROPS.has(k)) custom[k] = clean.props[k];
    if (!clean.name.startsWith('antibot.')) this.aggregates.custom(clean.name, label, custom);
    this.queue.push({
      name: clean.name,
      custom: true,
      // Base keys are reserved: a custom prop with those names is dropped, never overrides them.
      props: { ...custom, weight: undefined, context, ...this.props(label) } as BaseProps &
        Record<string, string | number | boolean>,
    });
  }

  /** Exact per-run URL-pattern and custom-event aggregates for the run report. */
  aggregateReport(): { patterns: Record<string, PatternStats>; custom: Record<string, CustomStats> } {
    return this.aggregates.toReport();
  }

  /** Exact counters per label (copies), with percentiles from the histograms. */
  labelStats(): Record<string, LabelStats> {
    const out: Record<string, LabelStats> = {};
    for (const [label, s] of this.labels) {
      const st: LabelStats = {
        ...s.stats,
        enqueued: { ...s.stats.enqueued },
        alreadyQueued: { ...s.stats.alreadyQueued },
        status: { ...s.stats.status },
      };
      const navP50 = percentile(s.nav, s.navN, 0.5);
      const navP95 = percentile(s.nav, s.navN, 0.95);
      const handlerP95 = percentile(s.handler, s.handlerN, 0.95);
      if (navP50 !== undefined) st.navP50 = navP50;
      if (navP95 !== undefined) st.navP95 = navP95;
      if (handlerP95 !== undefined) st.handlerP95 = handlerP95;
      out[label] = st;
    }
    return out;
  }
}
