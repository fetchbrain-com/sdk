import type {
  FetchBrainConfig,
  RecallRequest,
  RecallResponse,
  LearnRequest,
  LearnResponse,
  StatsResponse,
  RecallResult,
  AskResponse,
  AskOptions,
  Logger,
  RawRequest,
  MemoryDepth,
  BatchConfig,
  LearnedData,
  ChangeStats,
  DriftItem,
  RunFlag,
  RunReport,
  UsageLimit,
  QuotaState,
  QuotaCap,
  UsageWarning,
} from "./types";
import { CircuitBreaker } from "./circuit-breaker";
import { RequestBatcher, LearnBatcher } from "./batch";
import { createLogger } from "./logger";
import { buildNativeContext, getPlatformBuildId, resolveScraperName } from "./native-context";
import { randomUUID } from "node:crypto";
import { ProfileAggregator, splitErrors, type ProfileReport } from "./profile";

const DEFAULT_BASE_URL = "https://api.fetchbrain.com";
// Per-request recall timeout. Measured against the real API (2026-11-22): server
// time 205-490ms by batch size plus network RTT (up to ~165ms observed), so 500ms
// timed out every 50-recall batch and opened the breaker. 1500ms leaves headroom;
// a degraded API still trips the breaker after a few timeouts.
const DEFAULT_TIMEOUT = 1500;
const REPORT_RUN_TIMEOUT = 3000; // End-of-run report: waits at most this long, never blocks shutdown
const DEFAULT_LEARN_TIMEOUT = 5000; // Longer timeout for batch learn operations
// Enqueue-time pre-recall is off the per-request hot path: favor reliability
// over fast-fail. 10 s, not 3 s: the timeout is wall-clock and includes the time
// this process takes to read the reply. 2026-11-29 real-SDK load test (one run
// per core): the slice in flight when the crawl starts missed 3 s in every run
// while the server answered in ~60 ms; at 10 s all 32 runs recalled every URL.
export const BULK_RECALL_TIMEOUT = 10_000;
// API's MAX_ITEMS_PER_REQUEST is 100, but API versions before the high-volume fix
// fail a recall with 97+ unknown items (database variable limit). 90 works on both,
// so this SDK is safe whichever side deploys first.
const MAX_BULK_ITEMS = 90;
// How long all calls pause after a 401 before trying the key again.
const KEY_REJECTED_PAUSE_MS = 60_000;
const BULK_RECALL_CONCURRENCY = 5; // Chunks in flight at once — caps enqueue latency for huge seed lists without stampeding the API
const MAX_LEARN_ENTRIES = 50; // API's MAX_ENTRIES_PER_REQUEST for /v1/learn
const MAX_LEARN_DATA_BYTES = 50 * 1024; // Largest per-entry cap of any plan (UTF-8 bytes of the data's JSON); the API enforces each plan's own
/** Learn rate limit without a usable Retry-After: the API's rate window is 10 s. */
const LEARN_RATE_LIMIT_PAUSE_SEC = 10;
/** Longest hold on queued learns after a rate limit, whatever Retry-After says. */
const LEARN_RATE_LIMIT_MAX_SEC = 60;
/** Longest learn-limit pause, whatever resetsAt says (a billing period is at most a month). */
const MAX_LEARN_CAP_PAUSE_MS = 32 * 24 * 60 * 60 * 1000;
/** One warning per run for every page refused as too large, whichever side refused it. */
const TOO_LARGE_WARNING =
  "Some pages were too large to learn (over 20 KB on the free plan, 50 KB on paid plans), so they were not learned " +
  "and will be fetched again on later runs. Use extractForLearning to keep only the fields you need.";

/**
 * A 4xx is the API refusing THIS request (hard cap, bad input, auth), not the
 * API being down. Counting it as an outage would open the shared breaker and
 * also stop learns the API would accept. Only 5xx, network errors and timeouts
 * are outages.
 */
type BreakerOutcome = { outage: boolean; success: boolean };

function isOutage(error: unknown): boolean {
  return !(error instanceof ApiError && error.status >= 400 && error.status < 500);
}
/**
 * Wait before the single learn retry: honor the API's Retry-After (capped so
 * a learn slot is not held long), else ~1 s. Equal jitter (half fixed, half
 * random) spreads the retries of concurrent learns that failed together.
 */
const LEARN_RETRY_BASE_MS = 1000;
const LEARN_RETRY_MAX_MS = 5000;
export function learnRetryDelayMs(error: unknown, random: () => number = Math.random): number {
  const hinted = error instanceof ApiError && error.retryAfterSec !== undefined
    ? error.retryAfterSec * 1000
    : LEARN_RETRY_BASE_MS;
  const base = Math.min(Math.max(hinted, 0), LEARN_RETRY_MAX_MS);
  return base / 2 + random() * (base / 2);
}

// Ask searches memory and, with `answer: true`, generates an answer: that takes
// 7-46s against the real API, so the default leaves room. Override with the
// `askTimeout` option or a per-call `timeout`.
const DEFAULT_ASK_TIMEOUT = 60000;
// setTimeout's largest delay. Node clamps anything above it, below 1, NaN or
// Infinity to ~1ms, so `askTimeout: Infinity` would abort every ask at once and
// trip the ask breaker.
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A user-supplied timeout in ms, or `fallback` when it is missing or outside
 * 1..MAX_TIMER_MS. Never throws: a bad option must not break the crawl.
 */
function resolveTimeout(value: unknown, fallback: number, name: string, logger: Logger): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= MAX_TIMER_MS) {
    return value;
  }
  logger.debug(`ignoring invalid ${name} (${String(value)}); using ${fallback}ms. Use 1-${MAX_TIMER_MS} ms.`);
  return fallback;
}

/** Clamp a user-configured batch size to an endpoint's per-request cap. */
function clampBatch(
  batch: Partial<BatchConfig> | undefined,
  cap: number,
): Partial<BatchConfig> | undefined {
  return batch?.maxSize ? { ...batch, maxSize: Math.min(batch.maxSize, cap) } : batch;
}

/**
 * Thrown by makeRequest when the API responds with a non-2xx status.
 * Carries the HTTP status so callers can decide whether a failure should
 * count against the circuit breaker (client errors are the caller's fault,
 * not the API's — they shouldn't trip degradation for everyone).
 */
class ApiError extends Error {
  constructor(
    public readonly status: number,
    statusText: string,
    /** Machine-readable `error` code from the API's response body, if any. */
    public readonly serverError?: string,
    /** Specific rejection reason (`details.code ?? code`), e.g. LEARN_CAP_EXCEEDED. */
    public readonly code?: string,
    /** Seconds from a `Retry-After` header, when the API sent one. */
    public readonly retryAfterSec?: number,
    /** `details.resetsAt` (epoch ms): when the account's billing period renews. Only a valid future time. */
    public readonly resetsAtMs?: number,
    /** `details.scope`: "scraper" when the refusal is this scraper's budget, not the account's limit. */
    public readonly scope?: "scraper",
  ) {
    super(`API error: ${status} ${statusText}`);
    this.name = "ApiError";
  }
}

/**
 * A cap reply's `details.resetsAt` as epoch ms, or undefined when it is not
 * an ISO string for a future time (never throws: an odd value falls back).
 */
export function parseResetsAt(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && ms > Date.now() ? ms : undefined;
}

/** A recall the API refused (a monthly limit, a scraper budget, a rate limit), not an outage. */
function isRecallRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 429) return true;
  return error.status === 403 && (error.code === "HARD_CAP_EXCEEDED" || error.serverError === "HARD_CAP_EXCEEDED");
}

/** "until 2026-12-31 (UTC)" from a budget refusal's resetsAt, or "for the rest of this run". */
function budgetPauseText(resetsAtMs: number | undefined): string {
  return resetsAtMs !== undefined
    ? `until ${new Date(resetsAtMs).toISOString().slice(0, 10)} (UTC)`
    : "for the rest of this run";
}

/** How each limit reads in the usage warning log line and the run summary. */
const USAGE_LIMIT_LABELS: Record<UsageLimit, string> = {
  recalls: "recalls",
  lookups: "recall lookups",
  learns: "learns",
  askCredits: "Ask credits",
  askPages: "pages Ask can read",
  analyticsEvents: "analytics events",
};

/** A limit's product name ("Ask credits" for `askCredits`); never throws. */
export function usageLimitLabel(limit: UsageLimit): string {
  return Object.prototype.hasOwnProperty.call(USAGE_LIMIT_LABELS, limit) ? USAGE_LIMIT_LABELS[limit] : String(limit);
}

/**
 * `X-FB-Usage-Warning` (`recalls=82,learns=91`) as [limit, percent] pairs.
 * Entries that aren't a known limit with a whole percent from 80 to 1000 are
 * dropped, so a malformed header yields nothing. Never throws.
 */
export function parseUsageWarningHeader(header: string | null): Array<[UsageLimit, number]> {
  if (!header) return [];
  const out: Array<[UsageLimit, number]> = [];
  for (const part of header.split(",")) {
    const m = /^\s*([A-Za-z]+)=(\d{1,4})\s*$/.exec(part);
    if (!m || !Object.prototype.hasOwnProperty.call(USAGE_LIMIT_LABELS, m[1])) continue;
    const percent = Number(m[2]);
    if (percent >= 80 && percent <= 1000) out.push([m[1] as UsageLimit, percent]);
  }
  return out;
}

/** 4xx replies that mean this exact batch can never be accepted; any other 4xx is retried. */
const TERMINAL_ANALYTICS_STATUSES = new Set([400, 413, 415, 422]);
/** Pause after an analytics 429 without a usable Retry-After (the API rate window is 10 s). */
const ANALYTICS_RATE_LIMIT_PAUSE_SEC = 10;

/** A 2xx whose body is not what our API sends (e.g. a proxy's HTML page). */
class BadReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadReplyError";
  }
}

/** `Retry-After` as seconds: delta-seconds or an HTTP-date (RFC 9110). */
export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs)) return secs > 0 ? secs : undefined;
  const at = Date.parse(header);
  if (Number.isNaN(at)) return undefined;
  const delta = (at - Date.now()) / 1000;
  return delta > 0 ? delta : undefined;
}

/**
 * Scrape context sent with API requests
 */
interface ScrapeContext {
  crawler?: string;
  label?: string;
  url?: string;
}

// Track current scrape context (set by enhance wrapper)
let currentContext: ScrapeContext = {};

export function setScrapeContext(ctx: ScrapeContext): void {
  currentContext = ctx;
}

export function clearScrapeContext(): void {
  currentContext = {};
}

/**
 * FetchBrain API Client
 *
 * Handles all communication with the FetchBrain API including:
 * - Request batching for high concurrency
 * - Circuit breaker for graceful degradation
 * - Automatic retries and timeouts
 */
/** Upper bound on drift findings kept per process (the API sends few; this guards a bad response). */
const MAX_DRIFT_ITEMS = 100;
const DRIFT_KINDS = new Set(["fill_drop", "missing", "type_changed", "contract"]);
/** Profile reports: every hour on a long run (and at run end); spec limits for the aggregator. */
export const PROFILE_FLUSH_INTERVAL_MS = 60 * 60 * 1000;
const PROFILE_MAX_FIELDS = 100;
const PROFILE_MAX_DEPTH = 3;
/** 4xx replies after which a profile report is kept and sent again with the next flush. */
const RETRY_PROFILE_STATUSES = new Set([401, 404, 408, 429]);
/** Strip control, bidi-override and zero-width characters (incl. ANSI escapes) and clamp length — drift text is printed to the console. */
export const clipText = (v: unknown, max = 128): string =>
  String(v)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, " ")
    .slice(0, max);

const pctText = (rate: number) => `${Math.round(rate * 100)}%`;

/** One-line, user-facing text for a drift finding. Field names only, never data. */
export function describeDrift(d: DriftItem): string {
  const detail =
    d.kind === "type_changed"
      ? `type ${clipText(d.from, 32)} → ${clipText(d.to, 32)}`
      : d.kind === "contract"
        ? `filled ${pctText(Number(d.to))} (min ${pctText(Number(d.from))})`
        : `filled ${pctText(Number(d.from))} → ${pctText(Number(d.to))}`;
  const kind = d.kind === "contract" ? "contract" : "drift";
  return `⚠️ ${kind} [${clipText(d.label, 64)}] ${clipText(d.field, 64)}: ${detail}`;
}

/** A server drift item, validated and clipped; null when it isn't one. */
function cleanDrift(item: unknown): DriftItem | null {
  if (!item || typeof item !== "object") return null;
  const d = item as DriftItem;
  if (typeof d.label !== "string" || typeof d.field !== "string" || !DRIFT_KINDS.has(d.kind)) return null;
  return { ...d, label: clipText(d.label), field: clipText(d.field) };
}

/** Server-sent refusal codes are logged only in this shape. */
const SAFE_REFUSAL_CODE = /^[A-Z0-9_]{1,40}$/;
/** At most this many distinct learn refusal codes warn per run; the rest log at debug. */
const MAX_LEARN_REFUSAL_WARNINGS = 20;

export class FetchBrainClient {
  private config: Required<
    Omit<
      FetchBrainConfig,
      "extractForLearning" | "learnUrlField" | "batch" | "circuitBreaker" | "skipLabels" | "preRecall" | "onRecalled" | "logUrl" | "scraper" | "changeDetection" | "analytics" | "captureDatasetPushes" | "datasets" | "isError" | "errorKey" | "contracts"
    >
  > &
    Pick<
      FetchBrainConfig,
      "extractForLearning" | "learnUrlField" | "batch" | "circuitBreaker" | "skipLabels" | "preRecall" | "onRecalled" | "logUrl" | "scraper" | "changeDetection" | "analytics" | "captureDatasetPushes" | "datasets" | "isError" | "errorKey" | "contracts"
    >;
  private circuitBreaker: CircuitBreaker;
  /**
   * ask() has its own breaker: slow or failing asks must not pause recall/learn,
   * and an open recall breaker must not block ask.
   */
  private askCircuitBreaker: CircuitBreaker;
  /** Analytics has its own breaker: an analytics-only outage must not degrade recall/learn. */
  private analyticsCircuitBreaker: CircuitBreaker;
  private batcher: RequestBatcher;
  private learnBatcher: LearnBatcher;
  private logger: Logger;
  /**
   * Epoch ms until which learns are paused after the API reported the monthly
   * learn cap — when the billing period renews. 0 = not paused.
   */
  private learnPausedUntil = 0;
  /**
   * Set at the start of a run while the learn cap pause is active: exactly one
   * learn batch is let through (a top-up or upgrade may have raised the cap).
   * Success clears the pause; a new refusal re-arms it to resetsAt.
   */
  private learnProbePending = false;
  /**
   * Epoch ms until which queued learns are held after a learn rate limit (429).
   * New learns still queue; the batches are sent once the hold ends.
   */
  private learnRateLimitedUntil = 0;
  /**
   * Set by a 401 (key invalid or revoked): calls answer locally until then
   * instead of each paying a failing round-trip. A pause, not a permanent stop:
   * a key used right after it is created can see a brief 401 while the key
   * propagates, and that must not switch FetchBrain off for a whole run.
   */
  private keyRejectedUntil = 0;
  private keyRejectedWarned = false;
  /** Learn refusal codes already warned about this run (one warning per code); reset by beginRun(). */
  private learnRefusalsWarned = new Set<string>();
  private serverRefusalCodes = new Set<string>();
  /** Warn about the learn cap once per pause, independent of the pause state. */
  private learnCapWarnedUntil = 0;
  /**
   * The monthly recall limit answered HARD_CAP_EXCEEDED. Recall (handler-time and
   * enqueue-time bulk) stops for the rest of the run. Per client instance; reset by
   * beginRun() so each new run() tries once more (a plan can reset between runs).
   */
  private recallCapped = false;
  /**
   * This scraper's recall / learn budget answered a 403 with scope "scraper":
   * that op pauses for this client until `resetsAt` (Infinity when the API sent
   * none), or until the next run. Reset by beginRun(), like recallCapped.
   */
  private recallBudgetUntil = 0;
  private learnBudgetUntil = 0;
  /** Each budget warning is logged once per run. */
  private recallBudgetWarned = false;
  private learnBudgetWarned = false;
  private quotaListener: ((cap: QuotaCap) => void) | undefined;
  /** Usage warnings seen this run (highest percent per limit); reset by beginRun(). */
  private runUsageWarnings = new Map<UsageLimit, UsageWarning>();
  private usageWarningListeners = new Set<(warning: UsageWarning) => void>();
  /** Valid, normalized scraper name (option, else env var); undefined = default memory. */
  private scraperName: string | undefined;
  /** Change counts, accumulated once per learn HTTP batch (never per learn() promise). */
  private changeStats: ChangeStats = { changed: 0, unchanged: 0, firstSeen: 0, drift: [], known: 0 };
  /** Per-label profiles since the last report (null when `profiles: false`). */
  private profileAggregator: ProfileAggregator | null;
  /** The run the profile reports belong to: set by beginProfileRun, else made on first manual use. */
  private profileRunId: string | undefined;
  /** Hourly report timer (unref'd): one per run, or one for manual use outside a run. */
  private profileTimer: ReturnType<typeof setInterval> | undefined;
  private profileRunActive = false;
  /** Set by the first crawler run: profiles then only count inside a run. */
  private profileEnhanced = false;
  private profileLateWarned = false;
  /** Profile flushes run one after another, never two at once. */
  private profileFlushChain: Promise<void> = Promise.resolve();
  /** Once per run: the over-plan notice and each drift finding. */
  private profileOverPlanWarned = false;
  private profileDriftSeen = new Set<string>();

  constructor(config: FetchBrainConfig) {
    this.logger = createLogger(config.debug ? "debug" : "info", true);
    // profileOnly: no record leaves the process — no recall, no learning.
    if (config.profileOnly === true) config = { ...config, recall: false, learning: false };
    this.config = {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl || DEFAULT_BASE_URL,
      memory: config.memory || "recent",
      recall: config.recall ?? true,
      learning: config.learning ?? true,
      alwaysRun: config.alwaysRun ?? false,
      refreshOnRebuild: config.refreshOnRebuild ?? false,
      timeout: resolveTimeout(config.timeout, DEFAULT_TIMEOUT, "timeout", this.logger),
      askTimeout: resolveTimeout(config.askTimeout, DEFAULT_ASK_TIMEOUT, "askTimeout", this.logger),
      debug: config.debug || false,
      extractForLearning: config.extractForLearning,
      learnUrlField: config.learnUrlField,
      batch: config.batch,
      circuitBreaker: config.circuitBreaker,
      skipLabels: config.skipLabels, // enhance-only; stored so getConfig() round-trips
      preRecall: config.preRecall, // enhance-only; stored so getConfig() round-trips
      onRecalled: config.onRecalled, // enhance-only; stored so getConfig() round-trips
      logUrl: config.logUrl, // enhance-only; stored so getConfig() round-trips
      scraper: config.scraper,
      changeDetection: config.changeDetection,
      analytics: config.analytics, // enhance-only; stored so getConfig() round-trips
      reportRuns: config.reportRuns ?? true,
      isError: config.isError,
      errorKey: config.errorKey,
      profiles: config.profiles ?? true,
      contracts: config.contracts,
      profileOnly: config.profileOnly ?? false,
    };
    this.profileAggregator =
      this.config.profiles === false
        ? null
        : new ProfileAggregator({
            maxFields: PROFILE_MAX_FIELDS,
            maxDepth: PROFILE_MAX_DEPTH,
            contracts: config.contracts,
            logger: this.logger,
          });

    // Scraper name, resolved once: invalid values are dropped (never thrown).
    const scraper = resolveScraperName(config.scraper);
    this.scraperName = scraper.name;
    for (const source of scraper.rejected) {
      this.logger.warn(
        `ignoring invalid scraper name from ${source === "option" ? "the scraper option" : source}; ` +
          "use 1-64 lowercase letters, digits, '.', '_' or '-', starting with a letter or digit. " +
          (scraper.name ? `Using "${scraper.name}" instead.` : "This scraper uses the shared default memory."),
      );
    }

    this.circuitBreaker = new CircuitBreaker(
      this.config.circuitBreaker,
      this.logger,
    );
    this.askCircuitBreaker = new CircuitBreaker(
      this.config.circuitBreaker,
      this.logger,
      "Ask",
    );
    this.analyticsCircuitBreaker = new CircuitBreaker(
      this.config.circuitBreaker,
      this.logger,
      "Analytics",
    );

    // Each batcher's maxSize is clamped to its endpoint's per-request cap — an
    // oversized flush 400s (recall degrades to fallback, learn is swallowed), so a
    // large user-configured maxSize would silently zero the recall rate.
    this.batcher = new RequestBatcher(
      (items) => this.executeBatchQuery(items),
      clampBatch(this.config.batch, MAX_BULK_ITEMS),
      this.logger,
    );

    this.learnBatcher = new LearnBatcher(
      (entries) => this.executeBatchLearn(entries),
      clampBatch(this.config.batch, MAX_LEARN_ENTRIES),
      this.logger,
      () => this.learnRateLimitedUntil,
      (n) =>
        this.warnLearnRefusal(
          "RATE_LIMITED_UNSENT",
          `${n} learns were not sent because the service asked to slow down; those pages will be fetched again on later runs.`,
        ),
    );
  }

  /** True when recalls must not reach the API right now (crawl continues without). */
  private recallBlocked(): boolean {
    return this.recallPaused() || this.isKeyRejected() || this.circuitBreaker.isOpen();
  }

  /** Recall is paused by a limit (the account's monthly limit or this scraper's budget). */
  private recallPaused(): boolean {
    return this.recallCapped || Date.now() < this.recallBudgetUntil;
  }

  /**
   * Where this client stands against its limits. Recall wins over learn, and
   * the account's limit over this scraper's budget.
   */
  quotaState(): QuotaState {
    if (this.recallCapped) return "recall_cap";
    if (Date.now() < this.recallBudgetUntil) return "recall_budget";
    if (Date.now() < this.learnCapWarnedUntil) return "learn_cap";
    if (Date.now() < this.learnBudgetUntil) return "learn_budget";
    return "ok";
  }

  /**
   * Start of a run(): the recall limit is retried once (plans can reset between
   * runs); if the API still answers HARD_CAP_EXCEEDED, recall stops again for
   * that run. The learn cap is month-bound and keeps its own pause. Scraper
   * budgets are retried too (the budget may have been raised in the dashboard).
   */
  beginRun(): void {
    this.recallCapped = false;
    this.recallBudgetUntil = 0;
    this.learnBudgetUntil = 0;
    // The learn cap can be raised mid-period (top-up, upgrade): try one learn.
    this.learnProbePending = Date.now() < this.learnPausedUntil;
    this.recallBudgetWarned = false;
    this.learnBudgetWarned = false;
    this.learnRefusalsWarned.clear();
    this.serverRefusalCodes.clear();
    this.runUsageWarnings.clear();
    // Learns wait up to the full batch window while a crawler runs.
    this.learnBatcher.setRunActive(true);
  }

  /** End of a run(): learns outside a run are sent after a short window again. */
  endRun(): void {
    this.learnBatcher.setRunActive(false);
  }

  /** Warn once per run per refusal code; repeats go to debug. */
  private warnLearnRefusal(code: string, message: string, serverCode = false): void {
    // Only server-supplied codes count against the cap; the SDK's own codes always warn once.
    if (
      this.learnRefusalsWarned.has(code) ||
      (serverCode && this.serverRefusalCodes.size >= MAX_LEARN_REFUSAL_WARNINGS)
    ) {
      this.logger.debug(message);
      return;
    }
    if (serverCode) this.serverRefusalCodes.add(code);
    this.learnRefusalsWarned.add(code);
    this.logger.warn(message);
  }

  /**
   * Call `listener` when the account reaches 80% or more of a monthly limit
   * (recalls, recall lookups, learns, Ask credits, pages Ask can read,
   * analytics events): each limit once per run. A listener that throws is
   * ignored; it never breaks the crawl. Returns a function that removes it.
   */
  onUsageWarning(listener: (warning: UsageWarning) => void): () => void {
    this.usageWarningListeners.add(listener);
    return () => {
      this.usageWarningListeners.delete(listener);
    };
  }

  /** Limits at 80% or more seen this run, highest percent first (the run summary). */
  usageWarnings(): UsageWarning[] {
    return [...this.runUsageWarnings.values()].sort((a, b) => b.percent - a.percent);
  }

  /** A successful reply's usage warning header: log and notify each limit once per run. Never throws. */
  private noteUsageWarning(headers: Headers): void {
    try {
      const pairs = parseUsageWarningHeader(headers.get("X-FB-Usage-Warning"));
      if (pairs.length === 0) return;
      const resetsMs = parseResetsAt(headers.get("X-FB-Usage-Resets-At"));
      const resetsAt = resetsMs !== undefined ? new Date(resetsMs).toISOString() : undefined;
      for (const [limit, percent] of pairs) {
        const seen = this.runUsageWarnings.get(limit);
        const warning: UsageWarning = { limit, percent, ...(resetsAt ? { resetsAt } : {}) };
        if (seen) {
          if (percent > seen.percent) this.runUsageWarnings.set(limit, { ...seen, percent });
          continue;
        }
        this.runUsageWarnings.set(limit, warning);
        this.logger.warn(
          `${percent}% of this month's ${USAGE_LIMIT_LABELS[limit]} used` + (resetsAt ? ` (resets ${resetsAt.slice(0, 10)})` : ""),
        );
        for (const listener of this.usageWarningListeners) {
          try {
            listener({ ...warning });
          } catch (err) {
            this.logger.debug("Usage warning listener failed:", err);
          }
        }
      }
    } catch (err) {
      this.logger.debug("Usage warning skipped:", err);
    }
  }

  /** Called (never throws into the caller) when a limit is first seen. Pass undefined to clear. */
  onQuotaReached(listener: ((cap: QuotaCap) => void) | undefined): void {
    this.quotaListener = listener;
  }

  private notifyQuota(cap: QuotaCap): void {
    try {
      this.quotaListener?.(cap);
    } catch (err) {
      this.logger.debug("Quota listener failed:", err);
    }
  }

  private isKeyRejected(): boolean {
    return Date.now() < this.keyRejectedUntil;
  }

  /**
   * A 403 HARD_CAP_EXCEEDED on recall: warn once, pause recall, tell the listener.
   * The account's limit pauses recall for the run; this scraper's budget (scope
   * "scraper") pauses it for this client until resetsAt or the next run.
   */
  private noteRecallCap(error: unknown): void {
    if (
      !(error instanceof ApiError) ||
      error.status !== 403 ||
      (error.code !== "HARD_CAP_EXCEEDED" && error.serverError !== "HARD_CAP_EXCEEDED")
    ) {
      return;
    }
    if (error.scope === "scraper") {
      this.recallBudgetUntil = Math.max(this.recallBudgetUntil, error.resetsAtMs ?? Infinity);
      if (this.recallBudgetWarned) return;
      this.recallBudgetWarned = true;
      this.logger.warn(
        `Recall paused ${budgetPauseText(error.resetsAtMs)}: this scraper's monthly recall budget is reached; pages are fetched normally. ` +
          "You can raise the scraper budget in the dashboard.",
      );
      this.notifyQuota("recall_budget");
      return;
    }
    if (this.recallCapped) return;
    this.recallCapped = true;
    this.logger.warn("Monthly recall limit reached — recall is paused until your plan resets; pages are fetched normally.");
    this.notifyQuota("recall");
  }

  /**
   * React to a 4xx the API returned. These are not outages (they don't open the
   * shared breaker). A 401 means the next calls would fail the same way, so all
   * calls pause for KEY_REJECTED_PAUSE_MS. (429 on recall deliberately does NOT
   * pause recalls locally: a locally refused handler-time recall fails a
   * fetch-skipped request, whereas the API's own answer can still succeed.)
   */
  private noteRefusal(error: unknown): void {
    if (!(error instanceof ApiError) || error.status !== 401) return;
    this.keyRejectedUntil = Date.now() + KEY_REJECTED_PAUSE_MS;
    if (!this.keyRejectedWarned) {
      this.keyRejectedWarned = true;
      this.logger.warn(
        "FetchBrain API key was rejected (401: invalid or revoked). FetchBrain pauses for 60s at a time while it is; the crawl continues without it.",
      );
    }
  }

  /**
   * Recall if FetchBrain "knows" a request
   */
  async recall(request: RawRequest, memory?: MemoryDepth): Promise<RecallResult> {
    if (this.config.profileOnly) return { known: false };
    if (this.recallBlocked()) {
      return this.recallPaused() ? { known: false, fallback: true, refused: true } : { known: false, fallback: true };
    }
    try {
      // Batches carry one `memory` per request body, so a recall asking for a
      // different depth than the client's own is sent alone, never mixed in.
      if (memory && memory !== this.config.memory) {
        const resultMap = await this.executeBatchQuery([{ ref: "0", request }], undefined, undefined, memory);
        return resultMap.get("0") ?? { known: false };
      }
      return await this.batcher.query(request);
    } catch (error) {
      this.logger.debug("Recall failed:", error);
      return isRecallRefusal(error) ? { known: false, fallback: true, refused: true } : { known: false, fallback: true };
    }
  }

  /**
   * Recall multiple requests at once — returns ordered array matching input order.
   * Chunks to MAX_BULK_ITEMS (under the API's 100-item cap) and runs chunks with bounded concurrency; a
   * failed chunk degrades to fallback results for its own items only.
   */
  async recallBulk(requests: RawRequest[]): Promise<RecallResult[]> {
    if (this.config.profileOnly) return requests.map(() => ({ known: false }));
    const chunks: RawRequest[][] = [];
    for (let start = 0; start < requests.length; start += MAX_BULK_ITEMS) {
      chunks.push(requests.slice(start, start + MAX_BULK_ITEMS));
    }
    const chunkResults: RecallResult[][] = new Array(chunks.length);
    // The chunks of one bulk recall run in parallel and fail together (one slow
    // moment, one blocked event loop), so they count as ONE breaker outcome. Per
    // chunk, a single slice's 5 timeouts opened the 3-failure breaker at once
    // and switched FetchBrain off for 30 s (2026-11-29 real-SDK load test).
    const outcome: BreakerOutcome = { outage: false, success: false };
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const idx = next++;
        const chunk = chunks[idx];
        if (this.recallBlocked()) {
          chunkResults[idx] = chunk.map(() => ({ known: false, fallback: true }));
          continue;
        }
        try {
          const items = chunk.map((request, i) => ({ ref: String(i), request }));
          const resultMap = await this.executeBatchQuery(items, BULK_RECALL_TIMEOUT, outcome);
          chunkResults[idx] = items.map((i) => resultMap.get(i.ref) ?? { known: false });
        } catch {
          chunkResults[idx] = chunk.map(() => ({ known: false, fallback: true }));
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(BULK_RECALL_CONCURRENCY, chunks.length) }, worker),
    );
    if (outcome.outage) this.circuitBreaker.recordFailure();
    else if (outcome.success) this.circuitBreaker.recordSuccess();
    return chunkResults.flat();
  }

  /**
   * "Teach" FetchBrain new data (batched for high-concurrency)
   */
  async learn(request: RawRequest, data: LearnedData): Promise<LearnResponse> {
    if (!this.config.learning) {
      return { status: "rejected", learned: 0 };
    }
    if (
      this.isKeyRejected() ||
      (Date.now() < this.learnPausedUntil && !this.learnProbePending) ||
      Date.now() < this.learnBudgetUntil ||
      this.circuitBreaker.isOpen()
    ) {
      return { status: "rejected", learned: 0 };
    }
    // Size is checked per page, before batching, so an oversized page is
    // refused on its own (and reported as not learned) instead of being dropped
    // silently inside a batch whose result says "success". The page's records
    // are kept or refused together: learning only the ones that fit would later
    // recall a listing with items missing and no sign that anything is.
    const processed = this.extractForLearning(data);
    // UTF-8 bytes, the unit the API enforces, not characters. A smaller plan
    // limit is enforced by the API, per entry (see LearnBatcher).
    if (Buffer.byteLength(JSON.stringify(processed), "utf8") > MAX_LEARN_DATA_BYTES) {
      this.warnLearnRefusal("ENTRY_TOO_LARGE", TOO_LARGE_WARNING);
      return { status: "rejected", learned: 0, errors: ["too_large"] };
    }
    try {
      const result = await this.learnBatcher.learn(request, processed);
      if (result.errors?.includes("too_large")) this.warnLearnRefusal("ENTRY_TOO_LARGE", TOO_LARGE_WARNING);
      return result;
    } catch (error) {
      // The batch's refusal was already reported once (executeBatchLearn), so
      // each of its entries only logs at debug.
      this.logger.debug("Learn not sent:", error);
      if (error instanceof ApiError && error.code === "ENTRY_TOO_LARGE") {
        return { status: "rejected", learned: 0, errors: ["too_large"] };
      }
      return { status: "rejected", learned: 0 };
    }
  }

  /**
   * Get usage statistics
   */
  async stats(): Promise<StatsResponse | null> {
    if (this.circuitBreaker.isOpen()) {
      return null;
    }

    try {
      const response = await this.makeRequest<StatsResponse>("/v1/stats", {
        method: "GET",
      });
      this.circuitBreaker.recordSuccess();
      return response;
    } catch (error) {
      if (isOutage(error)) this.circuitBreaker.recordFailure();
      this.logger.warn("Stats request failed:", error);
      return null;
    }
  }

  /**
   * Ask a natural-language question, answered from everything the account has learned
   *
   * `model` picks the generation model for answer mode from the server's
   * menu (e.g. "llama-3.3-70b", "glm-5.3" — larger models use more Ask
   * credits), or "byok" to answer with your own linked provider model.
   * Omit it for the default model.
   *
   * `timeout` (ms, 1-2147483647) overrides the `askTimeout` option for this call;
   * an invalid value falls back to `askTimeout`.
   */
  async ask(
    question: string,
    opts?: AskOptions,
  ): Promise<AskResponse> {
    if (this.isKeyRejected() || this.askCircuitBreaker.isOpen()) {
      return { sources: [], status: "unavailable" };
    }

    const askBody: {
      query: string;
      answer?: AskOptions["answer"];
      limit?: number;
      build?: string;
      model?: string;
      memory?: AskOptions["memory"];
      versions?: AskOptions["versions"];
      skipInvalid?: boolean;
    } = {
      query: question,
      answer: opts?.answer,
      limit: opts?.limit,
      model: opts?.model,
      memory: opts?.memory,
      versions: opts?.versions,
      ...(opts?.skipInvalid === true ? { skipInvalid: true } : {}),
    };

    const platformBuildId = getPlatformBuildId();
    if (opts?.build !== undefined) {
      askBody.build = opts.build;
    } else if (this.config.refreshOnRebuild && platformBuildId) {
      askBody.build = platformBuildId;
    }

    try {
      const response = await this.makeRequest<AskResponse>(
        "/v1/ask",
        {
          method: "POST",
          body: JSON.stringify(askBody),
        },
        resolveTimeout(opts?.timeout, this.config.askTimeout, "ask timeout", this.logger),
      );
      this.askCircuitBreaker.recordSuccess();
      return response;
    } catch (error) {
      // A 4xx means the request itself was rejected (bad input, unknown
      // model slug, byok not linked, etc.) — that's not the API degrading,
      // so don't trip the ask breaker,
      // and tell the caller why instead of masking it as an outage.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        this.logger.debug("Ask rejected:", error);
        return {
          sources: [],
          status: "rejected",
          error: error.serverError ?? error.message,
          ...(error.code ? { code: error.code } : {}),
        };
      }
      this.askCircuitBreaker.recordFailure();
      this.logger.debug("Ask request failed:", error);
      return { sources: [], status: "unavailable" };
    }
  }

  /**
   * Execute a batch query against the API
   */
  private async executeBatchQuery(
    items: { ref: string; request: RawRequest }[],
    timeout?: number,
    // When given, the caller records one breaker outcome for many calls.
    outcome?: BreakerOutcome,
    memory?: MemoryDepth,
  ): Promise<Map<string, RecallResult>> {
    const results = new Map<string, RecallResult>();

    const request: RecallRequest = {
      items,
      memory: memory ?? this.config.memory,
    };

    const platformBuildId = getPlatformBuildId();
    if (this.config.refreshOnRebuild && platformBuildId) {
      request.build = platformBuildId;
    }

    try {
      const response = await this.makeRequest<RecallResponse>(
        "/v1/recall",
        {
          method: "POST",
          body: JSON.stringify(request),
        },
        timeout,
      );

      if (outcome) outcome.success = true;
      else this.circuitBreaker.recordSuccess();

      // Index known items by ref
      for (const item of response.known) {
        results.set(item.ref, { known: true, data: item.data });
      }

      // Index unknown refs
      for (const ref of response.unknown) {
        results.set(ref, { known: false });
      }

      return results;
    } catch (error) {
      if (!isOutage(error)) {
        this.noteRefusal(error);
        this.noteRecallCap(error);
      } else if (outcome) outcome.outage = true;
      else this.circuitBreaker.recordFailure();
      throw error;
    }
  }

  /** Apply the user's extractForLearning hook to each learned record. */
  private extractForLearning(data: LearnedData): LearnedData {
    const extract = this.config.extractForLearning;
    if (!extract) return data;
    return Array.isArray(data) ? data.map((d) => extract(d)) : extract(data);
  }

  /**
   * Execute a batch learn against the API
   */
  private async executeBatchLearn(
    entries: { request: RawRequest; data: LearnedData }[],
  ): Promise<LearnResponse> {
    // Entries arrive already extracted and size-checked by learn().
    if (entries.length === 0) return { status: "rejected", learned: 0 };
    // A limit reached after these were queued: the API would refuse them too.
    if (Date.now() < this.learnBudgetUntil) return { status: "rejected", learned: 0 };
    let probing = false;
    if (Date.now() < this.learnPausedUntil) {
      // Only the run-start probe may pass; every other batch waits for its verdict.
      if (!this.learnProbePending) return { status: "rejected", learned: 0 };
      this.learnProbePending = false;
      probing = true;
    }

    const request: LearnRequest = { entries };

    const ignore = this.config.changeDetection?.ignoreFields;
    if (ignore && ignore.length > 0) request.ignore = ignore;

    if (this.config.recall === false) {
      request.observe = true;
      request.memory = this.config.memory;
    }

    const platformBuildId = getPlatformBuildId();
    if (this.config.refreshOnRebuild && platformBuildId) {
      request.build = platformBuildId;
    }

    try {
      const response = await this.sendLearnWithRetry(request);

      this.circuitBreaker.recordSuccess();
      if (probing) {
        // The cap was raised: learning resumes.
        this.learnPausedUntil = 0;
        this.learnCapWarnedUntil = 0;
        this.logger.debug("Learning resumed: the learn limit allows learns again.");
      }
      try {
        this.accumulateChanges(response);
      } catch (statsErr) {
        this.logger.debug("Change stats skipped:", statsErr);
      }
      return response;
    } catch (error) {
      // A 4xx is the learn being refused (cap reached, rate-limited, invalid
      // entry), not the API degrading — tripping the shared breaker here would
      // also stop RECALLS, so the crawl would re-scrape pages FetchBrain
      // already knows. Back-pressure is handled with a learn-only pause instead.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        this.noteRefusal(error);
        if (error.code === "LEARN_CAP_EXCEEDED" && error.scope === "scraper") {
          // This scraper's learn budget: learns pause for this client until
          // resetsAt (or the next run); recall keeps working.
          this.learnBudgetUntil = Math.max(this.learnBudgetUntil, error.resetsAtMs ?? Infinity);
          if (!this.learnBudgetWarned) {
            this.learnBudgetWarned = true;
            this.logger.warn(
              `Learning paused ${budgetPauseText(error.resetsAtMs)}: this scraper's monthly learn budget is reached; recall keeps working. ` +
                "You can raise the scraper budget in the dashboard.",
            );
            this.notifyQuota("learn_budget");
          }
        } else if (error.code === "LEARN_CAP_EXCEEDED") {
          // The account's billing period renews at details.resetsAt; an API
          // that didn't send one (or an unusable one) means the 1st (UTC).
          const now = new Date();
          const until = Math.min(
            error.resetsAtMs ?? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
            now.getTime() + MAX_LEARN_CAP_PAUSE_MS,
          );
          // Always extend (an earlier pause may already be active).
          this.learnPausedUntil = Math.max(this.learnPausedUntil, until);
          this.notifyQuota("learn");
          if (this.learnCapWarnedUntil < until) {
            this.learnCapWarnedUntil = until;
            this.logger.warn(
              error.resetsAtMs !== undefined
                ? `FetchBrain learning limit reached for this billing period — learning is paused until ${new Date(until).toISOString().slice(0, 10)} (UTC) or until you upgrade or buy a top-up in the dashboard; recall keeps working.`
                : "FetchBrain monthly learning limit reached — learning is paused until the 1st (UTC) or until you upgrade or buy a top-up in the dashboard; recall keeps working.",
            );
          }
        } else if (error.status === 429) {
          // Hold the queued batches for Retry-After (bounded), then resume. The
          // entries of this batch are not learned.
          const waitSec = Math.ceil(
            Math.min(Math.max(error.retryAfterSec ?? LEARN_RATE_LIMIT_PAUSE_SEC, 1), LEARN_RATE_LIMIT_MAX_SEC),
          );
          this.learnRateLimitedUntil = Math.max(this.learnRateLimitedUntil, Date.now() + waitSec * 1000);
          this.warnLearnRefusal(
            "RATE_LIMITED",
            `Learning is rate limited: queued learns wait ${waitSec}s, then resume; recall keeps working. ` +
              "Pages refused meanwhile are fetched again on later runs.",
          );
        } else if (error.code === "ENTRY_TOO_LARGE") {
          this.warnLearnRefusal("ENTRY_TOO_LARGE", TOO_LARGE_WARNING);
        } else {
          // The code comes from the server: echo it only when it looks like a code.
          const code =
            typeof error.code === "string" && SAFE_REFUSAL_CODE.test(error.code)
              ? error.code
              : error.status
                ? String(error.status)
                : "unknown";
          this.warnLearnRefusal(
            code,
            `Some learns were refused (${code}), so those pages will be fetched again on later runs.`,
            true,
          );
        }
        throw error;
      }
      this.circuitBreaker.recordFailure();
      this.warnLearnRefusal(
        "unreachable",
        "Some learns could not be sent (FetchBrain API unreachable), so those pages will be fetched again on later runs; your crawl continues.",
      );
      throw error;
    }
  }

  /**
   * POST one learn batch, retrying once after a jittered wait on a timeout,
   * network error or 5xx. Learns run off the crawl's hot path, so a short
   * stall is not an outage: in the 2026-11-28 load test one storage shard
   * paused for ~5 s, the ~3 learns a run keeps in flight all timed out
   * together, and that opened the breaker shared with recall. Only a batch
   * that fails twice reaches executeBatchLearn's breaker accounting.
   */
  private async sendLearnWithRetry(request: LearnRequest): Promise<LearnResponse> {
    const send = () =>
      this.makeRequest<LearnResponse>(
        "/v1/learn",
        { method: "POST", body: JSON.stringify(request) },
        DEFAULT_LEARN_TIMEOUT,
      );
    try {
      return await send();
    } catch (error) {
      if (!isOutage(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, learnRetryDelayMs(error)));
      return send();
    }
  }

  /** Fold one batch response into the change totals (called once per HTTP batch). */
  private accumulateChanges(response: LearnResponse): void {
    const stats = this.changeStats;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    stats.changed += num(response.changed);
    stats.unchanged += num(response.unchanged);
    stats.firstSeen += num(response.firstSeen);
    stats.known = (stats.known ?? 0) + num(response.known);
    const drift = Array.isArray(response.drift) ? response.drift : [];
    for (const item of drift) {
      const clean = cleanDrift(item);
      if (!clean) continue;
      if (stats.drift.length >= MAX_DRIFT_ITEMS) break;
      const exists = stats.drift.some(
        (d) => d.label === clean.label && d.field === clean.field && d.kind === clean.kind,
      );
      if (!exists) stats.drift.push(clean);
    }
  }

  /** Change counts so far (a copy). */
  getChangeStats(): ChangeStats {
    return { ...this.changeStats, drift: [...this.changeStats.drift] };
  }

  /**
   * Send the end-of-run report. Counts and labels only. Never throws: on
   * failure or timeout it returns no flags.
   */
  async reportRun(report: RunReport, timeoutMs = REPORT_RUN_TIMEOUT): Promise<RunFlag[]> {
    // Not recallBlocked(): the report is how a capped run reaches the dashboard.
    if (this.config.reportRuns === false || this.isKeyRejected() || this.circuitBreaker.isOpen()) return [];
    try {
      const response = await this.makeRequest<{ flags?: RunFlag[] }>(
        "/v1/runs",
        { method: "POST", body: JSON.stringify(report) },
        Math.min(timeoutMs, REPORT_RUN_TIMEOUT),
      );
      this.circuitBreaker.recordSuccess();
      return Array.isArray(response?.flags) ? response.flags : [];
    } catch (error) {
      if (isOutage(error)) this.circuitBreaker.recordFailure();
      this.logger.debug("Run report failed:", error);
      return [];
    }
  }

  /**
   * Feed one page's pushed records into this run's profiles (field names and
   * counts only). `isError` records are left out. Never throws.
   */
  profile(label: string | undefined, records: Record<string, unknown>[]): void {
    const agg = this.profileAggregator;
    if (!agg || !Array.isArray(records) || records.length === 0) return;
    try {
      // isError only filters here: error records are counted by the run report.
      const { ok } = splitErrors(records, this.config, this.logger);
      if (ok.length === 0) return;
      if (this.profileEnhanced && !this.profileRunActive) {
        // A page finishing after its crawler run ended: no run to report it under.
        if (!this.profileLateWarned) {
          this.profileLateWarned = true;
          this.logger.debug("Profile skipped: records arrived after the run ended");
        }
        return;
      }
      agg.add(label, ok);
      // Outside a crawler run (manual learn): report hourly from first use.
      if (!this.profileRunActive) this.startProfileTimer();
    } catch (err) {
      this.logger.debug("Profile skipped:", err);
    }
  }

  /**
   * Start a crawler run's profile reports: they carry `runId`, go out every hour
   * until endProfileRun(), and the over-plan notice warns once again.
   */
  beginProfileRun(runId: string): void {
    this.profileRunId = runId;
    this.profileRunActive = true;
    this.profileEnhanced = true;
    this.profileOverPlanWarned = false;
    this.profileDriftSeen.clear();
    this.stopProfileTimer();
    this.startProfileTimer();
  }

  /** End of a crawler run: stop the hourly timer (the caller flushes first). */
  endProfileRun(): void {
    this.profileRunActive = false;
    this.profileRunId = undefined;
    this.stopProfileTimer();
  }

  /** Outside a crawler run, the next profile report starts a new run id (manual flush()). */
  rotateProfileRunId(): void {
    if (!this.profileRunActive) this.profileRunId = undefined;
  }

  private startProfileTimer(): void {
    if (this.profileTimer || !this.profileAggregator) return;
    this.profileTimer = setInterval(() => void this.flushProfiles(), PROFILE_FLUSH_INTERVAL_MS);
    // Never keeps the process alive.
    this.profileTimer.unref?.();
  }

  private stopProfileTimer(): void {
    if (this.profileTimer) clearInterval(this.profileTimer);
    this.profileTimer = undefined;
  }

  /**
   * Send the profiles gathered since the last report, if any. Flushes run one
   * after another; while the API is unreachable the data is kept for the next
   * one. Never throws.
   */
  flushProfiles(): Promise<void> {
    const next = this.profileFlushChain.then(() => this.flushProfilesNow());
    this.profileFlushChain = next.catch(() => {});
    return this.profileFlushChain;
  }

  private async flushProfilesNow(): Promise<void> {
    const agg = this.profileAggregator;
    if (!agg || agg.isEmpty()) return;
    if (this.isKeyRejected() || this.circuitBreaker.isOpen()) return; // kept for the next flush
    let report: ProfileReport;
    try {
      report = agg.drain();
    } catch (err) {
      this.logger.debug("Profile report skipped:", err);
      return;
    }
    const platformBuildId = getPlatformBuildId();
    const build = this.config.refreshOnRebuild && platformBuildId ? platformBuildId : undefined;
    const runId = (this.profileRunId ??= randomUUID());
    const result = await this.sendProfiles({ runId, ...(build ? { build } : {}), report });
    if (result.retry) {
      // Not delivered: kept for the next flush, within the aggregator's bounds.
      try {
        agg.merge(report);
      } catch (err) {
        this.logger.debug("Profile report dropped:", err);
      }
      return;
    }
    try {
      if (result.overPlan && !this.profileOverPlanWarned) {
        this.profileOverPlanWarned = true;
        this.logger.warn(
          "Data health report not stored: this account has more active scrapers than its plan includes. The crawl continues; upgrade the plan to monitor this scraper.",
        );
      }
      for (const item of result.drift) {
        const key = `${item.label}\u0000${item.field}\u0000${item.kind}`;
        if (this.profileDriftSeen.has(key) || this.profileDriftSeen.size >= MAX_DRIFT_ITEMS) continue;
        this.profileDriftSeen.add(key);
        this.logger.warn(describeDrift(item));
      }
    } catch (err) {
      this.logger.debug("Profile report reply skipped:", err);
    }
  }

  /**
   * POST one profile report (field names and counts only). Never throws: on
   * failure or timeout it returns no drift.
   */
  async reportProfiles(body: { runId: string; build?: string; report: ProfileReport }): Promise<{ drift: DriftItem[]; overPlan?: boolean }> {
    const { drift, overPlan } = await this.sendProfiles(body);
    return { drift, ...(overPlan ? { overPlan } : {}) };
  }

  /**
   * reportProfiles plus whether the report should be sent again: yes after an
   * outage (5xx, network error, timeout), a 401, 404, 408 or 429; no after a
   * refusal of the report itself (400, 403, 413, 422 and other 4xx).
   */
  private async sendProfiles(body: {
    runId: string;
    build?: string;
    report: ProfileReport;
  }): Promise<{ drift: DriftItem[]; overPlan?: boolean; retry: boolean }> {
    if (this.isKeyRejected() || this.circuitBreaker.isOpen()) return { drift: [], retry: true };
    try {
      const response = await this.makeRequest<{ drift?: unknown; overPlan?: unknown }>(
        "/v1/profiles",
        { method: "POST", body: JSON.stringify(body) },
        REPORT_RUN_TIMEOUT,
      );
      this.circuitBreaker.recordSuccess();
      const drift: DriftItem[] = [];
      for (const item of Array.isArray(response?.drift) ? response.drift : []) {
        const clean = cleanDrift(item);
        if (clean) drift.push(clean);
        if (drift.length >= MAX_DRIFT_ITEMS) break;
      }
      return { drift, retry: false, ...(response?.overPlan === true ? { overPlan: true } : {}) };
    } catch (error) {
      if (isOutage(error)) this.circuitBreaker.recordFailure();
      else this.noteRefusal(error);
      this.logger.debug("Profile report failed:", error);
      const retry = isOutage(error) || (error instanceof ApiError && RETRY_PROFILE_STATUSES.has(error.status));
      return { drift: [], retry };
    }
  }

  /**
   * Ship one gzipped analytics batch. Never throws. null = retry later (outage,
   * breaker open, key rejected, other 4xx, 429 without Retry-After, bad 2xx body);
   * `{ drop: true }` = the server permanently refused this batch (400/413/415/422),
   * so discard it.
   */
  async postAnalyticsEvents(
    body: Uint8Array,
    _runId: string, // identity travels in the gzipped body, not a header
    signal?: AbortSignal,
  ): Promise<{ sampleRate?: number; pauseUntil?: number; drop?: boolean; retry?: boolean } | null> {
    if (this.isKeyRejected() || this.analyticsCircuitBreaker.isOpen()) return null;
    try {
      const response = await this.makeRequest<{ sampleRate?: unknown; pauseUntil?: unknown } | null>(
        "/v1/analytics/events",
        {
          method: "POST",
          body: body as unknown as RequestInit["body"],
          headers: {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
          },
        },
        DEFAULT_LEARN_TIMEOUT,
        { signal, lenientBody: true },
      );
      this.analyticsCircuitBreaker.recordSuccess();
      const out: { sampleRate?: number; pauseUntil?: number } = {};
      if (response && typeof response.sampleRate === "number") out.sampleRate = response.sampleRate;
      if (response && typeof response.pauseUntil === "number") out.pauseUntil = response.pauseUntil;
      return out;
    } catch (error) {
      this.noteRefusal(error);
      if (signal?.aborted) {
        return null; // cancelled by the queue, not an API failure
      } else if (error instanceof BadReplyError) {
        this.analyticsCircuitBreaker.recordFailure(); // analytics breaker only, never recall/learn
        this.logger.debug("Analytics reply was not JSON:", error);
        return null; // retried (bounded by the queue)
      } else if (isOutage(error)) {
        this.analyticsCircuitBreaker.recordFailure();
      } else if (error instanceof ApiError) {
        if (error.status === 429) {
          // Rate limited: the queue keeps the batch and resends it after the pause.
          const hinted = error.retryAfterSec;
          const waitSec =
            typeof hinted === "number" && Number.isFinite(hinted) && hinted > 0
              ? Math.min(Math.max(hinted, 1), 3600)
              : ANALYTICS_RATE_LIMIT_PAUSE_SEC;
          return { pauseUntil: Date.now() + waitSec * 1000, retry: true };
        } else if (TERMINAL_ANALYTICS_STATUSES.has(error.status)) {
          this.logger.debug("Analytics batch refused:", error);
          return { drop: true };
        }
      }
      this.logger.debug("Analytics events post failed:", error);
      return null;
    }
  }

  /** The resolved scraper name (valid option, else env var); undefined = default memory. */
  getScraperName(): string | undefined {
    return this.scraperName;
  }

  /** Fetch the analytics config for this key. Never throws: failure returns null. */
  async getAnalyticsConfig(signal?: AbortSignal): Promise<{
    salt: string;
    sampleRate: number;
    pauseUntil?: number;
    enabled: boolean;
  } | null> {
    if ((this.isKeyRejected() || this.analyticsCircuitBreaker.isOpen())) return null;
    try {
      const r = await this.makeRequest<{
        salt?: unknown;
        sampleRate?: unknown;
        pauseUntil?: unknown;
        enabled?: unknown;
      }>("/v1/analytics/config", { method: "GET" }, undefined, { signal });
      this.analyticsCircuitBreaker.recordSuccess();
      if (!r || typeof r.enabled !== "boolean") return null;
      // `enabled` decides first: a disabled reply is honoured whether or not it carries a salt.
      // An enabled reply without a salt still returns (salt ""), so the caller omits `client`.
      const salt = typeof r.salt === "string" ? r.salt : "";
      if (!r.enabled) return { enabled: false, salt, sampleRate: 1 };
      return {
        salt,
        sampleRate: typeof r.sampleRate === "number" ? r.sampleRate : 1,
        ...(typeof r.pauseUntil === "number" ? { pauseUntil: r.pauseUntil } : {}),
        enabled: true,
      };
    } catch (error) {
      if (signal?.aborted) return null; // the caller stopped waiting: not an API failure
      this.noteRefusal(error);
      if (isOutage(error)) this.analyticsCircuitBreaker.recordFailure();
      this.logger.debug("Analytics config fetch failed:", error);
      return null;
    }
  }

  /**
   * Make an HTTP request to the API
   */
  private async makeRequest<T>(
    path: string,
    options: RequestInit,
    timeout?: number,
    extra?: { signal?: AbortSignal; lenientBody?: boolean },
  ): Promise<T> {
    const url = `${this.config.baseUrl}${path}`;

    const controller = new AbortController();
    const external = extra?.signal;
    const onExternalAbort = () => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timeoutId = setTimeout(
      () => controller.abort(),
      timeout ?? this.config.timeout,
    );
    // The timeout must also bound reading the BODY, without trusting the HTTP
    // stack to reject a body read on abort. 2026-11-29 real-SDK load test: 40
    // warm runs on one 16-core host (Node 22, Crawlee 3.18) got status 200 for
    // a pre-recall slice, the body never arrived, the abort fired and
    // response.json() still never settled: every run hung forever at 2,000 of
    // 3,000 requests. A crawl must never hang because of FetchBrain.
    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(new DOMException("FetchBrain request timed out", "AbortError"));
      if (controller.signal.aborted) fail();
      else controller.signal.addEventListener("abort", fail, { once: true });
    });
    aborted.catch(() => {}); // never an unhandled rejection when the body wins
    const readBody = <B>(response: Response, read: (r: Response) => Promise<B>): Promise<B> =>
      Promise.race([read(response), aborted]).catch((err) => {
        // Release the stalled connection (best effort) before giving up.
        response.body?.cancel().catch(() => {});
        throw err;
      });

    // Build context headers
    const contextHeaders: Record<string, string> = {
      "X-FB-SDK": "js",
      "X-FB-Node": process.version || "unknown",
      "X-FB-Platform": process.platform || "unknown",
    };

    // Environment
    if (process.env.NODE_ENV) {
      contextHeaders["X-FB-Env"] = process.env.NODE_ENV;
    }

    // Native platform context (allowlisted env vars, picked apart server-side)
    const nativeContext = buildNativeContext(process.env, this.scraperName);
    if (nativeContext) {
      contextHeaders["X-FB-Context"] = nativeContext;
    }

    // Scrape context
    if (currentContext.crawler) {
      contextHeaders["X-FB-Crawler"] = currentContext.crawler;
    }
    if (currentContext.label) {
      contextHeaders["X-FB-Label"] = currentContext.label;
    }

    try {
      const response = await fetch(url, {
        ...options,
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
          ...contextHeaders,
          ...options.headers,
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        let serverError: string | undefined;
        let code: string | undefined;
        let resetsAtMs: number | undefined;
        let scope: "scraper" | undefined;
        try {
          const errBody = (await readBody(response, (r) => r.json())) as {
            error?: unknown;
            code?: unknown;
            details?: { code?: unknown; resetsAt?: unknown; scope?: unknown };
          };
          if (typeof errBody.error === "string") serverError = errBody.error;
          const specific = errBody.details?.code ?? errBody.code;
          if (typeof specific === "string") code = specific;
          resetsAtMs = parseResetsAt(errBody.details?.resetsAt);
          if (errBody.details?.scope === "scraper") scope = "scraper";
        } catch {
          // Non-JSON error body — no machine-readable code to carry.
        }
        throw new ApiError(
          response.status,
          response.statusText,
          serverError,
          code,
          parseRetryAfter(response.headers.get("Retry-After")),
          resetsAtMs,
          scope,
        );
      }

      this.noteUsageWarning(response.headers);

      if (extra?.lenientBody) {
        // Success is an empty body or a JSON object; anything else (HTML from a
        // proxy, an array, a primitive) is not our API answering, so it is a failure.
        const text = await readBody(response, (r) => r.text());
        if (response.status === 204 || text.length === 0) return {} as T;
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new BadReplyError("Unexpected non-JSON reply");
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new BadReplyError("Unexpected reply shape");
        }
        return parsed as T;
      }
      return (await readBody(response, (r) => r.json())) as T;
    } finally {
      clearTimeout(timeoutId);
      external?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Get the current configuration
   */
  getConfig(): FetchBrainConfig {
    return { ...this.config };
  }

  /**
   * Get the circuit breaker state
   */
  getCircuitState() {
    return this.circuitBreaker.getStats();
  }

  /**
   * Reset the circuit breaker (for testing)
   */
  resetCircuit(): void {
    this.circuitBreaker.reset();
    this.askCircuitBreaker.reset();
  }

  /**
   * Clear pending batched requests
   */
  clearBatch(): void {
    this.batcher.clear();
    this.learnBatcher.clear();
  }

  /**
   * Flush pending learn requests (call before shutdown)
   */
  /**
   * Wait (at most `timeoutMs`) until the background learn backlog has room.
   * Lets the crawler slow to the API's pace instead of queueing without limit.
   */
  async waitForLearnRoom(timeoutMs: number): Promise<boolean> {
    // While learns are held, waiting would only stall handlers: answer at once.
    if (this.learnBatcher.isHeld()) return !this.learnBatcher.isBacklogFull();
    return this.learnBatcher.waitForRoom(timeoutMs);
  }

  async flushLearnBatch(): Promise<void> {
    await this.learnBatcher.forceFlush();
  }
}
