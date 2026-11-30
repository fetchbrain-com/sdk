// Loaded lazily by enhance.ts (dynamic import) only when `analytics.enabled`.
import type { AnalyticsEvent, BaseProps, Outcome } from './events';
import type { AnalyticsQueue } from './queue';
import { detectBlockType } from './block';
import { generalizeUrlPath } from './url';

export { AnalyticsQueue } from './queue';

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
  context?: Record<string, string | number>;
}

// Log-bucket histogram: 32 buckets from 1 ms to 120 s. Bucket k holds values ≤ R^k.
const BUCKETS = 32;
const MAX_MS = 120_000;
const LOG_R = Math.log(MAX_MS) / (BUCKETS - 1);

function bucketOf(ms: number): number {
  if (!(ms > 1)) return 0;
  const k = Math.ceil(Math.log(ms) / LOG_R);
  return k >= BUCKETS ? BUCKETS - 1 : k;
}

/** Upper edge of the bucket holding the p-th percentile, or undefined when empty. */
function percentile(h: Uint32Array, total: number, p: number): number | undefined {
  if (total === 0) return undefined;
  const rank = Math.ceil(total * p);
  let seen = 0;
  for (let k = 0; k < BUCKETS; k++) {
    seen += h[k];
    // Geometric midpoint of the bucket (R^(k-1), R^k]; bucket 0 (≤1 ms) reports 1 ms.
    if (seen >= rank) return k === 0 ? 1 : Math.round(Math.exp((k - 0.5) * LOG_R));
  }
  return MAX_MS;
}

const BLOCKED_STATUS = new Set([403, 429, 503]);
// detectBlockType's message markers that mean blocked ("rate limit" maps to "429"); "timeout" does not.
const BLOCKED_MESSAGE_TYPES = new Set(['captcha', 'blocked', '429']);

const MAX_LABELS = 50;
const OTHER_LABEL = '_other';
const MAX_STATUS_CODES = 20;

interface LabelState {
  stats: LabelStats;
  nav: Uint32Array;
  navN: number;
  handler: Uint32Array;
  handlerN: number;
}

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
      enqueued: {},
      alreadyQueued: {},
      status: {},
    },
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
export class Collector {
  private seq = 0;
  private readonly labels = new Map<string, LabelState>();

  constructor(
    private readonly queue: AnalyticsQueue,
    private readonly base: Omit<BaseProps, 'seq' | 'ts' | 'label'>,
  ) {}

  private label(label: string): LabelState {
    let s = this.labels.get(label);
    if (s) return s;
    const key = this.labels.size < MAX_LABELS ? label : OTHER_LABEL;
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

    const event: AnalyticsEvent = {
      name: 'request',
      props: {
        outcome: p.outcome,
        retries: p.retries,
        statusCode: p.statusCode,
        domain: domainOf(p.url),
        urlPattern: generalizeUrlPath(p.url),
        navMs: p.navMs,
        handlerMs: p.handlerMs,
        recallMs: p.recallMs,
        bytes: p.bytes,
        blockType: p.blockType,
        blockedAttempts,
        context: p.context,
        ...this.props(p.label),
      },
    };
    this.queue.push(event);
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
