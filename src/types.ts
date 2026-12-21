/**
 * FetchBrain SDK Types
 *
 * Type definitions for the FetchBrain SDK — memory for your scrapers.
 */

import type { CustomStats, LabelStats, PatternStats } from "./analytics/collector";
import type { Contracts } from "./profile";

/** How far back the brain recalls: fresh=1h, recent=24h, standard=7d, deep=30d */
export type MemoryDepth = "fresh" | "recent" | "standard" | "deep";

/** Options for change detection. */
export interface ChangeDetectionConfig {
  /** Relearn known `alwaysRun` pages and report what changed (default: false). */
  enabled?: boolean;
  /** Field names to ignore when comparing versions (e.g. "scrapedAt"). */
  ignoreFields?: string[];
}

/**
 * A scraper-drift finding: a field whose fill rate or type shifted, or (`contract`)
 * a field below its contract's fill (`from` = the minimum, `to` = the fill seen).
 */
export interface DriftItem {
  label: string;
  field: string;
  kind: "fill_drop" | "missing" | "type_changed" | "contract";
  /** Fill rate 0..1 (or a type name for type_changed). */
  from: number | string;
  to: number | string;
}

/** A run-level flag returned by the run report. */
export interface RunFlag {
  label: string;
  kind: "empty_pages" | "failed_pages";
  rate: number;
}

/** Per-label page counts in a run report. */
export interface RunLabelCounts {
  scraped: number;
  empty: number;
  failed: number;
}

/** End-of-run report body (counts and labels only). */
/**
 * How a run ended. `failed`: `run()` threw. `aborted` / `migrated`: Crawlee's aborting /
 * migrating event (an Apify abort or a move to another server) arrived before the run ended.
 * Stopping a crawl from code, or hitting a limit such as maxRequestsPerCrawl, is `succeeded`.
 */
export type RunStatus = "succeeded" | "failed" | "aborted" | "migrated";

export interface RunReport {
  runId: string;
  status?: RunStatus;
  build?: string;
  startedAt?: string;
  endedAt?: string;
  scraped: number;
  learned: number;
  recalled: number;
  /** Recalled pages whose fetch was skipped (pre-recalled at enqueue). Per run() call. */
  requestsSkipped?: number;
  /** Recalled pages that were fetched first (recall happened in the handler). Per run() call. */
  lateRecalls?: number;
  /** Pages handled outside FetchBrain (`skipLabels`). Per run() call. */
  bypassed?: number;
  labels?: Record<string, RunLabelCounts>;
  /** Error records (`isError`) per `errorKey`; at most 50 keys, keys up to 64 characters. */
  errors?: Record<string, number>;
  /** Salted buyer hash (same as on analytics events). Omitted without a user id and account salt. */
  client?: string;
  /** Present only when analytics ran for this run. */
  analytics?: {
    labels: Record<string, LabelStats>;
    patterns: Record<string, PatternStats>;
    custom: Record<string, CustomStats>;
  };
}

/** Change counts accumulated by a client, once per learn HTTP batch. */
export interface ChangeStats {
  changed: number;
  unchanged: number;
  firstSeen: number;
  drift: DriftItem[];
  /** recall:false: learned pages memory already knew. Optional for older snapshots. */
  known?: number;
}

/** Configuration for FetchBrain SDK */
export interface FetchBrainConfig {
  /** API key for authentication */
  apiKey: string;

  /**
   * Recall known pages and skip their fetches (default: true). With `false`
   * FetchBrain never recalls or skips: every page is fetched, handled and learned
   * (sent with `observe: true` and your `memory` depth), and the run summary shows
   * how many fetches recall would have skipped. `alwaysRun` and `preRecall` have no
   * effect. Independent of `learning`.
   */
  recall?: boolean;

  /**
   * Name this scraper so it gets its own memory (otherwise every scraper on
   * your account outside Apify shares one default memory). Same as setting the
   * FETCHBRAIN_SCRAPER_ID env var; a valid option wins, an empty or invalid one
   * falls back to the env var. Lowercase letters, digits, '.', '_' and '-',
   * max 64, starting with a letter or digit. Invalid names are ignored with a
   * warning. On Apify a name overrides the actor id.
   */
  scraper?: string;

  /**
   * Change detection: relearn known pages your `alwaysRun` handlers re-scrape so
   * FetchBrain can tell what changed since last time. Off by default. Relearning
   * counts toward your learn usage.
   */
  changeDetection?: ChangeDetectionConfig;

  /**
   * Send a small end-of-run report so FetchBrain can flag runs where many pages
   * came back empty or failed. It contains exactly: the run id, start and end
   * timestamps, scraped/learned/recalled counts, per-label page counts
   * (scraped/empty/failed), and the build id only with `refreshOnRebuild`.
   * No URLs or data. Default: true. Set false to disable.
   */
  reportRuns?: boolean;

  /** Base URL for API (defaults to production) */
  baseUrl?: string;

  /** How far back the brain recalls: fresh=1h, recent=24h, standard=7d, deep=30d */
  memory?: MemoryDepth;

  /** Teach the brain from scraped data (default: true) */
  learning?: boolean;

  /**
   * Control which handlers run when the brain knows the request.
   * - false: Auto-skip all handlers when the request is known (default)
   * - true: Always run all handlers
   * - string[]: Only run handlers with these labels (e.g., ['listing', 'category'])
   * - 'default': Only run the default handler
   *
   * Recalled data always available via context.brain
   */
  alwaysRun?: boolean | string | string[];

  /**
   * Labels that bypass FetchBrain entirely — no recall round-trip, no learn, no brain context.
   * Use for dynamic requests (search, listing, pagination) that must always run live and should
   * never be remembered: unlike `alwaysRun` (which still recalls + can learn), these skip the
   * recall network round-trip and the learn write altogether, removing per-request overhead for
   * requests whose data is not worth remembering. Matches the request `label` (unlabeled = "default").
   * A label listed in both `skipLabels` and `alwaysRun` is bypassed.
   */
  skipLabels?: string[];

  /**
   * Mark a pushed record as an error record (a 404 row, a "not found" marker). Error
   * records are never learned and are counted per `errorKey` in the run report; a page
   * whose records all match counts as failed. A throwing function means "not an error".
   */
  isError?: (record: Record<string, unknown>) => boolean;

  /**
   * The report key an error record is counted under (default: `"error"`). Keys are cut to
   * 64 characters; a run keeps up to 49 distinct keys, the rest counted as `"other"`.
   */
  errorKey?: (record: Record<string, unknown>) => string;

  /**
   * Learn records a request handler writes to the crawler's dataset by any path —
   * the static `Dataset.pushData`, `Actor.pushData`, `crawler.pushData`,
   * `Dataset.open()` — not only `context.pushData` (default: false). Pushes outside
   * a request handler (failedRequestHandler, after `run()`) are never learned.
   * Crawlee 3 / apify 3.
   */
  captureDatasetPushes?: boolean;

  /**
   * Named datasets whose pushes are also learned when `captureDatasetPushes` is on
   * (default: none — only the crawler's default dataset).
   */
  datasets?: string[];

  /**
   * Send a per-label profile of the records your handlers push (field names, fill
   * counts and types, never values) to FetchBrain at run end, every hour on long runs,
   * and on an abort or migration. Drives Data health: drift and contracts.
   * Default (unset): only pages whose records are learned. `true`: every page, including
   * `learning: false` and `skipLabels` pages. `false`: none.
   */
  profiles?: boolean;

  /**
   * Fields each label must fill, checked on every profile report: `required` fields
   * must be filled in every record, `minFill` sets a minimum fill rate (0..1) per field.
   * Paths as in profiles (`a.b`, `items[].price`). Judged once a label has 20 records.
   */
  contracts?: Contracts;

  /**
   * Monitor data health without sending any record (default: false): no recall, no
   * learning, every handler runs; only profiles, contracts and run reports are sent.
   * Overrides `recall` and `learning`.
   */
  profileOnly?: boolean;

  /**
   * Recall requests in bulk as they are enqueued (default: true).
   *
   * In HttpCrawler/CheerioCrawler the HTTP fetch happens BEFORE the request handler runs,
   * so a recall inside the handler is too late to save the fetch. With preRecall the SDK
   * wraps `crawler.addRequests()` (which `run(requests)` also goes through), recalls the
   * whole batch in one API call, marks known requests with `skipNavigation` so Crawlee
   * never fetches them, and stashes the result so the handler does no second recall.
   *
   * Scope: applies to array and (async) iterable input passed to `crawler.addRequests()` /
   * `run(requests)`, and to the context `addRequests()`. Crawlee's context-level
   * `enqueueLinks()` reaches the queue via another path and is not pre-recalled (it still
   * gets handler-time recall) — in a handler, enqueue follow-ups with
   * `context.addRequests([...])` instead.
   * Note known recalls are counted at enqueue time, so known requests the queue later
   * dedups still count as recalls. The recall result is a snapshot as of enqueue: data learned
   * between enqueue and execution is not picked up (the request is simply scraped and
   * re-learned). If a request skipped its fetch but its remembered data expired before
   * execution (e.g. across a process restart), it fails once without retries and lands
   * in your `failedRequestHandler`; it will be re-scraped on a future run. A transient
   * API outage during that restore is retried normally instead.
   * On crawlers with `retryOnBlocked` the fetch is never skipped (Crawlee's blocked-check
   * needs a response); recalled data still replaces the handler.
   * Set to false to restore handler-time recall only.
   */
  preRecall?: boolean;

  /**
   * Called whenever recalled data is delivered in place of a live scrape — the handler
   * was auto-skipped and the remembered data pushed, or your handler called
   * `context.brain.use()`. Use it for per-record bookkeeping that normally lives in your
   * handler — e.g. metrics or counters. Errors are swallowed: a hook failure never
   * breaks the crawl.
   */
  onRecalled?: (event: RecalledEvent) => void | Promise<void>;

  /** Transform each pushed record before the brain learns it */
  extractForLearning?: (data: unknown) => Record<string, unknown>;

  /**
   * If true, scope both learn and recall to the current build version.
   * Recall only returns known data from the same build; learn stores new
   * data tagged with it. When a scraper updates, it will re-scrape instead
   * of using stale data, and freshly learned data won't be masked by an
   * older build's memory.
   * Uses the platform's native build identifier, auto-detected from the environment.
   * Default: false
   */
  refreshOnRebuild?: boolean;

  /**
   * Request timeout in ms (default: 1500ms; see DEFAULT_TIMEOUT in client.ts).
   * Accepts 1-2147483647; anything else (0, negative, NaN, Infinity) uses the default.
   */
  timeout?: number;

  /**
   * ask() timeout in ms (default: 60000). Answer mode can take tens of seconds.
   * A per-call `timeout` passed to ask() wins over this. Both accept 1-2147483647;
   * anything else (0, negative, NaN, Infinity) uses the default.
   */
  askTimeout?: number;

  /** Enable debug logging */
  debug?: boolean;

  /**
   * Controls how a request appears in FetchBrain's log lines and error messages (it changes output
   * only; recall and learn still send the request to the API). Return the text to print
   * in place of the URL, or `undefined` to print the line without it. If it throws (or
   * returns anything but a non-empty string), the URL is omitted, never shown raw, and
   * the crawl continues. Default: the request URL.
   */
  logUrl?: (request: LogUrlRequest) => string | undefined;

  /**
   * Field name to use as URL for learning.
   * Note: accepted and stored, but not currently applied by the SDK.
   */
  learnUrlField?: string;

  /**
   * Batching configuration for high-performance crawling
   */
  batch?: Partial<BatchConfig>;

  /**
   * Circuit breaker configuration for stability
   */
  circuitBreaker?: Partial<CircuitBreakerConfig>;

  /** Scraper analytics. Off by default. */
  analytics?: AnalyticsConfig;
}

/** Scraper analytics options. */
export interface AnalyticsConfig {
  enabled: boolean;
  /** Up to 3 keys attached to each event for this request (values ≤64 characters). */
  context?: (request: { url: string; label?: string; userData: Record<string, unknown> }) => Record<string, unknown>;
}

/**
 * What one remembered request holds: the record the page pushed, or every
 * record when the page pushed several (a listing page). Recalled arrays are
 * pushed as-is — Crawlee's pushData accepts both shapes.
 */
export type LearnedData = Record<string, unknown> | Record<string, unknown>[];

/** The request passed to `logUrl` (userData excludes FetchBrain's own bookkeeping keys) */
export interface LogUrlRequest {
  url: string;
  uniqueKey: string;
  label?: string;
  userData: Record<string, unknown>;
}

/** A monthly limit a usage warning can name. */
export type UsageLimit = "recalls" | "lookups" | "learns" | "askCredits" | "askPages" | "analyticsEvents";

/**
 * Passed to `crawler.fetchBrain.onUsageWarning` listeners: the account has used
 * `percent`% (80 or more) of this month's `limit`. Each limit once per run.
 */
export interface UsageWarning {
  limit: UsageLimit;
  percent: number;
  /** When the limit resets (ISO), when the API said. */
  resetsAt?: string;
}

/**
 * Where this client stands against its limits (`crawler.fetchBrain.quotaState()`):
 * `recall_cap` / `learn_cap` — the account's monthly limit is reached;
 * `recall_budget` / `learn_budget` — this scraper's monthly budget (set in the
 * dashboard) is reached. Recall states win over learn states, account over scraper.
 */
export type QuotaState = "ok" | "recall_cap" | "learn_cap" | "recall_budget" | "learn_budget";

/** The limit passed to `onQuotaReached` listeners. */
export type QuotaCap = "recall" | "learn" | "recall_budget" | "learn_budget";

/** Info passed to `onRecalled` when remembered data is delivered in place of a live scrape */
export interface RecalledEvent {
  url: string;
  label?: string;
  userData?: Record<string, unknown>;
  data: LearnedData;
}

/** The raw request the SDK forwards; the API derives identity from a subset. */
export interface RawRequest {
  url: string;
  method?: string;
  uniqueKey?: string;
  body?: string;
  headers?: Record<string, string>;
  userData?: Record<string, unknown>;
  label?: string;
}

/** Recall request to the API */
export interface RecallRequest {
  items: { ref: string; request: RawRequest }[];
  memory: MemoryDepth;
  build?: string;
}

/** Single recall result (matched by ref) */
export interface RecallResultItem {
  ref: string;
  data?: LearnedData;
}

/** Recall response from the API */
export interface RecallResponse {
  known: { ref: string; data: LearnedData }[];
  unknown: string[]; // refs
}

/** Learn request to the API */
export interface LearnRequest {
  entries: { request: RawRequest; data: LearnedData }[];
  build?: string;
  ignore?: string[];
  /** recall:false: learn without the hot recall copy; the response reports `known`. */
  observe?: boolean;
  /** Memory depth `known` is judged against (recall:false). */
  memory?: MemoryDepth;
}

/** Learn response from the API */
export interface LearnResponse {
  learned: number;
  status: "success" | "partial" | "rejected";
  errors?: string[];
  changed?: number;
  unchanged?: number;
  firstSeen?: number;
  changedByLabel?: Record<string, number>;
  drift?: DriftItem[];
  /** recall:false: entries memory already knew (fetches recall would have skipped). */
  known?: number;
  /** Entries of this batch the API refused (by position), e.g. `ENTRY_TOO_LARGE`; the rest were learned. */
  rejected?: Array<{ index: number; code: string }>;
}

/** Stats response from the API */
export interface StatsResponse {
  queries: number;
  known: number;
  recallRate: number;
  learned: number;
  period: string;
  /** The AI add-on in effect ("none" on a free plan). */
  aiAddon?: "none" | "small" | "medium" | "large";
  limits?: {
    /** Scrapers within the plan per billing period. */
    scraperCap?: number;
    [key: string]: unknown;
  };
  account?: {
    /** Scrapers active this billing period. */
    scrapers?: number;
    /** Active scrapers beyond `scraperCap`. */
    scrapersOverPlan?: number;
    [key: string]: unknown;
  };
}

/** Result of a recall */
export interface RecallResult {
  known: boolean;
  data?: LearnedData;
  // Note: No learnedAt
  fallback?: boolean; // True if circuit breaker triggered fallback
  /**
   * With `fallback`: the API refused this recall (a monthly limit, this
   * scraper's budget, or a rate limit) rather than being unreachable. The page
   * is fetched live.
   */
  refused?: true;
}

/** Response from a natural-language ask, answered from everything the account has learned */
/** One source an ask was answered from. */
export interface AskSource {
  score: number;
  url?: string;
  data: unknown;
  /** The page's version in memory (1, then +1 each time its content changed). */
  version?: number;
  /** ISO time the page was last learned (a past version: when that version was learned). */
  learnedAt?: string;
  /** Set on a past version of a changed page (asks with `versions: "all"`). */
  pastVersion?: true;
}

/** Options for one ask() call. */
export interface AskOptions {
  /**
   * Also write an answer from the sources (default: sources only). `"auto"`
   * writes one only when the question needs it: lookups get the sources
   * (1 credit), other questions an answer. `mode` in the response says which.
   */
  answer?: boolean | "auto";
  /** Most sources to return (the API caps it). */
  limit?: number;
  /** Generation model slug for answer mode, or "byok" for your linked model. */
  model?: string;
  /** Timeout in ms (1-2147483647) for this call; overrides `askTimeout`. */
  timeout?: number;
  /**
   * Skip sources last learned longer ago than this depth; "any" = no limit,
   * even over the scraper's stored Ask default.
   */
  memory?: MemoryDepth | "any";
  /**
   * "latest" = each scraper's newest build only; "all" = every build, even
   * over a stored default; or an exact build id. Wins over the
   * `refreshOnRebuild` platform build.
   */
  build?: string;
  /**
   * "all" also searches past versions of pages that changed (kept 30 days;
   * keys with past versions turned on, paid plans; one more query, so an
   * answer can use one more Ask credit). "latest" = current pages only.
   */
  versions?: "latest" | "all";
  /**
   * Leave out sources whose page was found to be an error page, captcha,
   * wall or empty record (pages are checked daily; paid plans, when Ask is
   * on for all of the account's API keys).
   * Pages not checked yet are kept.
   */
  skipInvalid?: boolean;
}

export interface AskResponse {
  sources: AskSource[];
  /** Sources left out by `memory` or `build: "latest"` (present when either applied). */
  skippedOld?: number;
  /** Sources left out by `skipInvalid` (present when it was set). */
  skippedInvalid?: number;
  /** Only with `answer: "auto"`: "sources" when the sources were enough, "answer" when one was written. */
  mode?: "answer" | "sources";
  answer?: string;
  /**
   * "ok" — answered; "rejected" — the API refused this request (bad input,
   * unknown model slug, byok not linked — see `error`); "unavailable" — the
   * API is degraded or unreachable.
   */
  status: "ok" | "unavailable" | "rejected";
  /** Why the request was rejected (only when status is "rejected"). */
  error?: string;
  /** Slug of the generation model actually used (answer mode; reveals fallbacks). */
  model?: string;
  /** Ask credits this ask used (present when status is "ok"). */
  credits?: number;
  /**
   * Why `model` isn't the one you asked for: "busy" — it was at capacity;
   * "unavailable" — it failed. The default model answered, at its own credits.
   * "provider_error" — your linked model (`model: "byok"`) didn't answer: no
   * `answer`, the `sources` are still returned, and `code` says why.
   */
  fallback?: "busy" | "unavailable" | "provider_error";
  /**
   * With `fallback: "provider_error"`: why your linked model didn't answer
   * (`BYOK_*`). With `status: "rejected"`: the API's reason, when it sent one,
   * e.g. `ASK_CAP_EXCEEDED` (the account's Ask credits, or this scraper's Ask
   * budget, are used up for this billing period).
   */
  code?:
    | "BYOK_KEY_INVALID"
    | "BYOK_PROVIDER_BUSY"
    | "BYOK_PROVIDER_FAILED"
    | "ASK_CAP_EXCEEDED"
    | (string & {});
}

/** Circuit breaker states */
export type CircuitState = "closed" | "open" | "half-open";

/** Circuit breaker configuration */
export interface CircuitBreakerConfig {
  /** Number of failures before opening circuit */
  failureThreshold: number;
  /** Time to wait before trying half-open state (ms) */
  resetTimeout: number;
  /** Number of successful calls to close circuit from half-open */
  successThreshold: number;
}

/** Batch configuration */
export interface BatchConfig {
  /** Max items per batch */
  maxSize: number;
  /** Max wait time before flushing (ms) */
  maxWait: number;
}

/** SDK internal state */
export interface FetchBrainState {
  circuitState: CircuitState;
  failures: number;
  successes: number;
  lastFailure: number;
  lastSuccess: number;
}

/** Log levels */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Logger interface */
export interface Logger {
  debug: (message: string, ...args: unknown[]) => void;
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
}
