import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import type {
  DriftItem,
  FetchBrainConfig,
  RunReport,
  RunStatus,
  LearnedData,
  LearnResponse,
  Logger,
  MemoryDepth,
  RawRequest,
  RecallResult,
  QuotaCap,
  QuotaState,
} from "./types";
import {
  FetchBrainClient,
  setScrapeContext,
  clearScrapeContext,
  clipText,
  describeDrift,
  usageLimitLabel,
} from "./client";
import { createLogger } from "./logger";
import { splitErrors, mergeErrorCounts } from "./profile";
import { installDatasetCapture, setCaptureDebug } from "./capture";
import { getPlatformBuildId } from "./native-context";
import type { AnalyticsQueue, Collector } from "./analytics/collector";

type CollectorModule = typeof import("./analytics/collector");
let collectorModule: Promise<CollectorModule | undefined> | undefined;
/**
 * Analytics code is loaded only when `analytics.enabled`: one cached dynamic
 * import. A failed load disables analytics for that run and is retried next run.
 */
function loadCollector(): Promise<CollectorModule | undefined> {
  return (collectorModule ??= import("./analytics/collector").catch(() => {
    collectorModule = undefined;
    return undefined;
  }));
}

/** One crawl attempt's analytics state (keyed by its crawling context, fresh per attempt). */
interface Attempt {
  navStart?: number;
  navMs?: number;
  statusCode?: number;
  bytes?: number;
  handlerMs?: number;
  recallMs?: number;
  /** This attempt failed (errorHandler/failedRequestHandler ran): a late handler success must not count. */
  failed?: boolean;
  /** This attempt's block is already in the per-request blocked count. */
  blockCounted?: boolean;
  /** The request's `request` event was emitted from this attempt. */
  emitted?: boolean;
  /** The developer's `context` callback already ran for this attempt (result in `ctx`). */
  ctxDone?: boolean;
  ctx?: Record<string, string | number>;
}

type AnalyticsRequest = {
  id?: string;
  uniqueKey?: string;
  url: string;
  label?: unknown;
  retryCount?: number;
  userData?: Record<string, unknown>;
};

/** Children of one enqueue call: child label → [added, alreadyQueued]. */
type FanOutTally = Map<string, [number, number]>;
const MAX_TALLY_LABELS = 50;
// Unlabeled children use the run report / dashboard convention for "no label".
const DEFAULT_CHILD_LABEL = "_nolabel";

/** Max wait for the per-run analytics config; past it the run starts with defaults. */
const ANALYTICS_CONFIG_TIMEOUT_MS = 500;

/** Custom analytics event function (`context.brain.capture`, `crawler.fetchBrain.capture`, `capture`). */
export type CaptureFn = (name: string, props?: Record<string, unknown>) => void;

// Requests tracked for blocked attempts across retries (entries leave at the final outcome).
const MAX_BLOCKED_TRACKED = 10_000;

const msSince = (t0: number) => Math.round(performance.now() - t0);

/** Status code of an HTTP-crawler response (`statusCode`) or a browser response (`status()`). */
function statusFrom(response: unknown): number | undefined {
  const r = response as { statusCode?: unknown; status?: unknown } | undefined;
  if (!r) return undefined;
  if (typeof r.statusCode === "number") return r.statusCode;
  if (typeof r.status === "function") {
    const s: unknown = (r.status as () => unknown).call(r);
    return typeof s === "number" ? s : undefined;
  }
  return undefined;
}

/** Response size: the body the HTTP crawlers parsed, else undefined. */
function bodyBytes(context: Record<string, unknown>): number | undefined {
  const body = context.body;
  if (Buffer.isBuffer(body)) return body.length;
  if (typeof body === "string") return Buffer.byteLength(body);
  return undefined;
}

function headerBytes(response: unknown): number | undefined {
  const headers = (response as { headers?: Record<string, unknown> } | undefined)?.headers;
  const len = headers && typeof headers === "object" ? Number(headers["content-length"]) : NaN;
  return Number.isFinite(len) && len >= 0 ? len : undefined;
}

/**
 * Async context for tracking current request
 * `context.pushData` and the `pushData()` export are learned; other dataset
 * pushes only with `captureDatasetPushes` (see capture.ts, which reads this context).
 */
export interface RequestContext {
  request: RawRequest;
  client: FetchBrainClient;
  learning: boolean;
  aiKnown: boolean; // Whether the brain already knows this URL
  /** Known page re-scraped with change detection on: its items are relearned. */
  relearn: boolean;
  /** Items this request pushed; learned together once the handler succeeds. */
  items: Record<string, unknown>[];
  /**
   * Every record the handler pushed (context.pushData, the pushData() export and
   * captured dataset pushes), learned or not; recalled data is never included.
   */
  pushed: Record<string, unknown>[];
  /**
   * True only in the derived context an SDK push wrapper runs its push in, so the
   * dataset capture patch skips a push the wrapper already collected. Scoped by
   * AsyncLocalStorage, so a concurrent push from the same handler is unaffected.
   */
  inWrapperPush: boolean;
  /** Set once `context.brain.use()` pushed recalled data: later pushes are not collected. */
  servedFromMemory?: boolean;
  /** Analytics (set only while analytics is on): custom events and record counts for this request. */
  capture?: CaptureFn;
  records?: (count: number) => void;
}

/** Run-report limits (mirror the API): labels per report, label length, run id length. */
const REPORT_MAX_LABELS = 50;
const REPORT_LABEL_MAX_CHARS = 64;
const RUN_ID_MAX_CHARS = 128;
const NO_LABEL = "_nolabel";

// Run ids already issued per platform run: one Apify run can host several
// crawlers or run() calls, and each must report under its own id (the API keeps
// one report per id, so reusing the platform id made later runs overwrite earlier ones).
const platformRunSeq = new Map<string, number>();

/** Id for one run() report: the platform run id (suffixed -2, -3… after the first), else a UUID. */
function nextRunId(): string {
  const platform = process.env.APIFY_ACTOR_RUN_ID;
  if (!platform) return randomUUID();
  const id = platform.slice(0, RUN_ID_MAX_CHARS - 8);
  const n = (platformRunSeq.get(id) ?? 0) + 1;
  platformRunSeq.set(id, n);
  return n === 1 ? id : `${id}-${n}`;
}

/**
 * A request label as text. Crawlee types it as a string but stores whatever is in
 * `userData.label`, so a JS crawler can hand us a number. Numbers/booleans become
 * their string form; anything else counts as unlabeled. Never throws.
 */
function labelText(label: unknown): string | undefined {
  if (typeof label === "string") return label;
  if (typeof label === "number" || typeof label === "boolean") return String(label);
  return undefined;
}

function reportLabel(label?: unknown): string {
  const trimmed = (labelText(label) ?? "").trim().slice(0, REPORT_LABEL_MAX_CHARS);
  return trimmed || NO_LABEL;
}

/**
 * A label as analytics counts it. A leading "~" is dropped because analytics reserves
 * "~"-prefixed keys for its overflow bucket. Analytics paths only: memory (recall, learn,
 * the run report, the developer's callbacks) keeps the label exactly as given.
 */
function analyticsLabelText(label: unknown): string {
  return (labelText(label) ?? "").replace(/^[\s~]+/, "").trim().slice(0, REPORT_LABEL_MAX_CHARS);
}

function analyticsLabel(label?: unknown): string {
  return analyticsLabelText(label) || NO_LABEL;
}

const pct = (rate: number) => `${Math.round(rate * 100)}%`;

/** Quota helpers: a client without them (a test double) simply reports no limits. Never throw. */
function safeBeginRun(client: FetchBrainClient): void {
  try {
    client.beginRun();
  } catch {
    // no quota tracking on this client
  }
}

function safeEndRun(client: FetchBrainClient): void {
  try {
    client.endRun();
  } catch {
    // no run tracking on this client
  }
}

/** Profile helpers: a client without them (a test double) simply sends no profiles. Never throw. */
function safeProfile(client: FetchBrainClient, label: string | undefined, records: Record<string, unknown>[]): void {
  try {
    if (records.length > 0) client.profile(label, records);
  } catch {
    // no profiles on this client
  }
}

async function safeFlushProfiles(client: FetchBrainClient): Promise<void> {
  try {
    await client.flushProfiles();
  } catch {
    // no profiles on this client
  }
}

function safeProfileRun(client: FetchBrainClient, runId: string | undefined): void {
  try {
    if (runId === undefined) client.endProfileRun();
    else client.beginProfileRun(runId);
  } catch {
    // no profiles on this client
  }
}

function safeQuotaState(client: FetchBrainClient): QuotaState {
  try {
    return client.quotaState();
  } catch {
    return "ok";
  }
}

function safeOnQuotaReached(client: FetchBrainClient, listener: ((cap: QuotaCap) => void) | undefined): void {
  try {
    client.onQuotaReached(listener);
  } catch {
    // no quota tracking on this client
  }
}

/** The run summary's note after "recalled: N/M": a recall limit when one paused recall, else the percent. */
function recallRateNote(state: QuotaState, savingsPercent: string): string {
  if (state === "recall_cap") return "(monthly recall limit reached)";
  if (state === "recall_budget") return "(this scraper's recall budget reached)";
  return `(${savingsPercent}%)`;
}

/** "usage warnings: Ask credits 91%, recall lookups 85%", or "" when no limit warned this run. Never throws. */
function usageWarningsSummary(client: FetchBrainClient): string {
  try {
    const warnings = client.usageWarnings();
    return warnings.length > 0
      ? `, usage warnings: ${warnings.map((w) => `${usageLimitLabel(w.limit)} ${w.percent}%`).join(", ")}`
      : "";
  } catch {
    return "";
  }
}

/** Change totals from the client; a client without them (or a failure) reads as none. */
function safeChangeStats(client: FetchBrainClient) {
  try {
    return client.getChangeStats();
  } catch {
    return { changed: 0, unchanged: 0, firstSeen: 0, drift: [] as DriftItem[] };
  }
}

const STRIP_HEADERS = new Set(["authorization", "cookie", "set-cookie"]);
// SDK bookkeeping in request.userData: never part of a request's identity or learned data.
// __fetchBrainCounted marks a request already counted in the run-level stats
// (recalled, or scraped after a successful handler), so a retry never counts it twice.
const SDK_USERDATA_KEYS = new Set([
  "fetchBrainRecalled",
  "fetchBrainData",
  "__fetchBrainResult",
  "__fetchBrainCounted",
]);
// Cap on in-process pre-recalled payloads (see preRecalledData). Payloads are full
// learned records, so the worst case is roughly cap × record size; oldest-first
// eviction targets entries least likely to still execute.
export const MAX_STASH_ENTRIES = 5000;
// ...and on their total size (JSON length), so pages of large records can't hold
// unbounded memory before their requests run. Sized so Crawlee's pre-crawl
// look-ahead (~3000 requests) fits for pages averaging up to ~85KB: a smaller cap
// evicts answers before the crawl starts, and each eviction is a second recall.
export const MAX_STASH_BYTES = 256 * 1024 * 1024;
let stashBytesCap = MAX_STASH_BYTES;
/** @internal Tests only: exercising a 256MB cap for real would need ~1GB of test data. */
export function __setStashBytesCapForTests(bytes?: number): void {
  stashBytesCap = bytes ?? MAX_STASH_BYTES;
}
// Requests pre-recalled per step of a large addRequests() list (5 bulk calls).
export const PRE_RECALL_SLICE = 500;
/**
 * Request identities pre-recalled in one run() (see preRecalledKeys). Past it, new
 * identities are not tracked: a repeat enqueue is pre-recalled again (metered), never dropped.
 */
export const MAX_PRE_RECALLED_KEYS = 200_000;
// Longest a slice waits for stash room before degrading to FIFO eviction.
export const PRE_RECALL_STASH_WAIT_MS = 30_000;
// Longest a request handler waits for room in a full background learn backlog.
export const LEARN_ROOM_WAIT_MS = 5_000;

/**
 * True when addRequests() rejected its input's shape rather than failing for some
 * other reason: Crawlee < 3.13.9 iterates it as an array (`TypeError: requests is
 * not iterable`, `requests.map is not a function`) or type-checks it as one.
 */
export function isIterableInputRejection(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /iterable|\barray\b/i.test(message);
}

/**
 * Which property holds the request handler the crawler actually invokes.
 * Browser crawlers call `userProvidedRequestHandler` (their `requestHandler` is a
 * never-called shim); HTTP crawlers call `requestHandler`. `userDefinedRequestHandler`
 * is kept as a last-resort fallback for unusual crawler shapes.
 */
function resolveHandlerKey(
  crawler: object,
): "userProvidedRequestHandler" | "requestHandler" | "userDefinedRequestHandler" | null {
  const c = crawler as Record<string, unknown>;
  for (const key of ["userProvidedRequestHandler", "requestHandler", "userDefinedRequestHandler"] as const) {
    if (typeof c[key] === "function") return key;
  }
  return null;
}

/**
 * Snapshot the raw request the SDK forwards (credentials + SDK userData removed).
 * Note: non-SDK `userData` keys are forwarded as-is — credentials belong in headers
 * (which ARE stripped), not userData.
 */
function buildRawRequest(request: Record<string, unknown>): RawRequest {
  const r = request as {
    url: string; method?: string; uniqueKey?: string; payload?: unknown;
    headers?: Record<string, unknown>; userData?: Record<string, unknown>; label?: unknown;
  };
  let headers: Record<string, string> | undefined;
  if (r.headers) {
    headers = {};
    for (const [k, v] of Object.entries(r.headers)) {
      if (!STRIP_HEADERS.has(k.toLowerCase()) && typeof v === "string") headers[k] = v;
    }
    if (Object.keys(headers).length === 0) headers = undefined;
  }
  let userData: Record<string, unknown> | undefined;
  if (r.userData) {
    userData = {};
    for (const [k, v] of Object.entries(r.userData)) if (!SDK_USERDATA_KEYS.has(k)) userData[k] = v;
    if (Object.keys(userData).length === 0) userData = undefined;
  }
  let body: string | undefined;
  if (typeof r.payload === "string") body = r.payload;
  // binary payloads are omitted (identity is url+method+uniqueKey; body is metadata only)
  return { url: r.url, method: r.method, uniqueKey: r.uniqueKey, body, headers, userData, label: labelText(r.label) };
}

/**
 * How a request appears in SDK log lines: `logUrl` when set, else the URL. Fails
 * closed — a throw, a rejected promise or a non-string result omits the URL rather
 * than printing it raw — and never throws into the crawl.
 */
function logUrlFor(
  request: { url: string; uniqueKey?: string; label?: unknown; userData?: Record<string, unknown> },
  logUrl: FetchBrainConfig["logUrl"],
): string | undefined {
  if (!logUrl) return request.url;
  try {
    const shown: unknown = logUrl({
      url: request.url,
      uniqueKey: request.uniqueKey ?? request.url,
      label: labelText(request.label),
      userData: request.userData ?? {},
    });
    if (shown && typeof (shown as PromiseLike<unknown>).then === "function") {
      Promise.resolve(shown).catch(() => {}); // an async logUrl must not cause an unhandled rejection
      return undefined;
    }
    return typeof shown === "string" && shown !== "" ? shown : undefined;
  } catch {
    return undefined;
  }
}

/** `: <shown>`, or nothing when the URL is omitted — appended to a log line. */
const urlSuffix = (shown: string | undefined): string => (shown ? `: ${shown}` : "");

/** Warn once when a body-bearing request can't be differentiated by its key. */
function warnDefaultUniqueKey(
  request: { url: string; method?: string; uniqueKey?: string },
  logger: Logger,
  warned: Set<string>,
  shownUrl: () => string | undefined,
): void {
  const method = (request.method ?? "GET").toUpperCase();
  const isDefault = !request.uniqueKey || request.uniqueKey === request.url;
  if (method !== "GET" && isDefault && !warned.has(request.url)) {
    warned.add(request.url);
    logger.warn(`FetchBrain: ${method} ${shownUrl() ?? "request"} has a default uniqueKey — set request.uniqueKey to your stable identity, or these requests won't get their own memory.`);
  }
}

const asyncContext = new AsyncLocalStorage<RequestContext>();

const noopCapture: CaptureFn = () => {};

/** Records in one pushData call (an array is several). */
const recordCount = (data: unknown): number => (Array.isArray(data) ? data.length : 1);

/** The client attached as `crawler.fetchBrain`, with `capture()` for custom analytics events. */
export type EnhancedClient = FetchBrainClient & { capture: CaptureFn };

/** Label of an enqueued child request; "_nolabel" when it has none. Never throws. */
function childLabelOf(r: unknown): string {
  if (!r || typeof r !== "object") return DEFAULT_CHILD_LABEL;
  try {
    const o = r as { label?: unknown; userData?: { label?: unknown } };
    return analyticsLabelText(o.label ?? o.userData?.label) || DEFAULT_CHILD_LABEL;
  } catch {
    return DEFAULT_CHILD_LABEL;
  }
}

function tallyAdd(t: FanOutTally, label: string, added: number, already: number): void {
  // OVERFLOW_KEY in analytics/events.ts (not imported: enhance never loads analytics statically).
  const key = t.has(label) || t.size < MAX_TALLY_LABELS ? label : "~other";
  const cur = t.get(key);
  if (cur) {
    cur[0] += added;
    cur[1] += already;
  } else {
    t.set(key, [added, already]);
  }
}

/** userData as the developer's `context` callback sees it: SDK bookkeeping keys removed. */
function userDataForCallback(userData: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!userData) return {};
  let hasSdkKey = false;
  for (const k of SDK_USERDATA_KEYS) if (k in userData) hasSdkKey = true;
  if (!hasSdkKey) return userData;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(userData)) if (!SDK_USERDATA_KEYS.has(k)) out[k] = v;
  return out;
}

/** A dataset id/name was passed as pushData's 2nd argument (Crawlee 3 context/crawler.pushData). */
function hasDatasetArg(rest: unknown[]): boolean {
  return rest[0] !== undefined && rest[0] !== null && rest[0] !== "";
}

let duplicateCrawleeWarned = false;

/**
 * Warn once when the `crawlee` this SDK resolves is not the copy the crawler uses
 * (two installed copies): pushes made through the other copy's Dataset class are
 * then not captured. Never throws.
 */
async function warnDuplicateCrawlee(defaultDataset: object, logger: Logger): Promise<void> {
  if (duplicateCrawleeWarned) return;
  try {
    const { Dataset } = (await import("crawlee")) as { Dataset?: { prototype: object } };
    if (Dataset && !(defaultDataset instanceof (Dataset as unknown as new () => object))) {
      duplicateCrawleeWarned = true;
      logger.warn(
        "captureDatasetPushes: two copies of crawlee are installed — pushes made through the other copy are not learned. Deduplicate crawlee (npm ls crawlee).",
      );
    }
  } catch (importErr) {
    logger.debug(`captureDatasetPushes: duplicate check skipped: ${importErr}`);
  }
}

/**
 * Get the current request context (used by pushData wrapper)
 */
export function getCurrentContext(): RequestContext | undefined {
  return asyncContext.getStore();
}

/** The per-run analytics config, or null after the short config wait / on any failure. Never throws. */
async function fetchAnalyticsConfig(client: FetchBrainClient) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Cancelled when the wait ends, so a slow or hanging API never keeps a request
  // open in the background while the crawl runs.
  const ac = new AbortController();
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve(null);
    }, ANALYTICS_CONFIG_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([client.getAnalyticsConfig(ac.signal).catch(() => null), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Crawlee crawler type - minimal interface for compatibility
 * We use a loose type to support various Crawlee crawler versions
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
type CrawlerLike = any;

/**
 * Brain context available in request handler
 */
export interface FetchBrainContext {
  /** Whether the brain knows this URL */
  known: boolean;
  /** Brain data if known */
  data?: LearnedData;
  /** Use brain data and skip scraping (call in handler to early return) */
  use: () => Promise<void>;
  /**
   * Send a custom analytics event for this request (up to 10 props: strings ≤200
   * characters, numbers or booleans). Does nothing when analytics is off; never throws.
   */
  capture: CaptureFn;
}

/**
 * Minimal request handler context interface
 */
interface RequestHandlerContext {
  request: {
    url: string;
    label?: string;
    userData?: Record<string, unknown>;
  };
  log?: {
    info: (message: string) => void;
    debug: (message: string) => void;
  };
  pushData?: (
    data: Record<string, unknown> | Record<string, unknown>[],
    datasetIdOrName?: string,
  ) => Promise<void>;
  /** FetchBrain context - check if the brain knows this URL */
  brain?: FetchBrainContext;
  [key: string]: unknown;
}

/**
 * Check if handler should run based on alwaysRun config and request label
 */
function shouldRunHandler(
  alwaysRun: boolean | string | string[] | undefined,
  label: string | undefined,
): boolean {
  // Default: skip when the brain knows
  if (alwaysRun === undefined || alwaysRun === false) {
    return false;
  }

  // Always run all handlers
  if (alwaysRun === true) {
    return true;
  }

  // Run specific label(s)
  const labels = Array.isArray(alwaysRun) ? alwaysRun : [alwaysRun];
  const requestLabel = label || "default";

  return labels.includes(requestLabel);
}

/**
 * FetchBrain main class
 *
 * Provides the static enhance() method to wrap Crawlee crawlers
 * with brain recall and learning
 */
export class FetchBrain {
  private client: FetchBrainClient;
  private logger: Logger;
  private profileRecords: boolean;

  constructor(config: FetchBrainConfig) {
    this.client = new FetchBrainClient(config);
    this.profileRecords =
      config.profiles !== false &&
      (config.profiles === true || config.profileOnly === true || config.learning !== false);
    this.logger = createLogger(config.debug ? "debug" : "info", true);
  }

  /**
   * Recall whether FetchBrain "knows" a URL
   */
  async recall(options: {
    url: string;
    method?: string;
    uniqueKey?: string;
    memory?: MemoryDepth;
  }): Promise<{ known: boolean; data?: LearnedData }> {
    const { memory, ...request } = options;
    const result = await this.client.recall(request, memory);
    return {
      known: result.known,
      data: result.data,
    };
  }

  /**
   * "Teach" FetchBrain new data. The records also join this process's profile
   * report (field names and counts only), sent hourly and by flush().
   */
  async learn(request: RawRequest, data: LearnedData): Promise<LearnResponse> {
    try {
      // By default only records that are also learned are profiled; profiles: true
      // (or profileOnly) profiles them with learning off too.
      if (this.profileRecords) {
        const records = (Array.isArray(data) ? data : [data]).filter(
          (r): r is Record<string, unknown> => r !== null && typeof r === "object" && !Array.isArray(r),
        );
        this.client.profile(labelText(request?.label), records);
      }
    } catch (err) {
      this.logger.debug(`Profile skipped: ${err}`);
    }
    return this.client.learn(request, data);
  }

  /**
   * Send what is still pending: queued learns and the profile report. Call it
   * before a script that uses learn() exits. Never throws.
   */
  async flush(): Promise<void> {
    try {
      await this.client.flushLearnBatch();
    } catch (err) {
      this.logger.debug(`Learn flush skipped: ${err}`);
    }
    await this.client.flushProfiles();
    // Each flush() closes one manual "run": later reports carry a new run id.
    this.client.rotateProfileRunId();
  }

  /**
   * Get usage statistics
   */
  async stats() {
    return this.client.stats();
  }

  /**
   * Enhance a Crawlee crawler with FetchBrain optimization
   *
   * This wraps the crawler's request handler to:
   * 1. Recall the brain before making requests (brain knows = skip request)
   * 2. Teach the brain after successful requests (learning)
   *
   * @param crawler - Any Crawlee crawler (CheerioCrawler, PlaywrightCrawler, etc.)
   * @param config - FetchBrain configuration
   * @returns Enhanced crawler with same interface
   */
  static enhance<T>(
    crawler: T,
    config: FetchBrainConfig,
  ): T & { fetchBrain: EnhancedClient } {
    // profileOnly: no record leaves the process — no recall, no learning; every handler runs.
    if (config.profileOnly === true) config = { ...config, recall: false, learning: false };
    // Data health profiles (field names and counts). By default only pages whose records
    // are also sent to FetchBrain (learning on, label not in skipLabels) are profiled;
    // profiles: true profiles every page (skipLabels pages included); profileOnly every
    // page except skipLabels pages (they bypass FetchBrain); profiles: false none.
    const profilesOn = config.profiles !== false;
    const profileAll = profilesOn && config.profiles === true;
    const profilePages = profilesOn && (profileAll || config.profileOnly === true || config.learning !== false);
    const client: EnhancedClient = Object.assign(new FetchBrainClient(config), { capture: noopCapture });
    const logger = createLogger(config.debug ? "debug" : "info", true);
    // recall:false (observe): never recall or skip — every page runs and is learned.
    const observe = config.recall === false;

    // Run stats tracking
    const runStats = {
      totalRequests: 0,
      recalled: 0,
      aiSkipped: 0, // brain knew + skipped scraping
      requestsSkipped: 0, // recalled without a fetch (pre-recalled at enqueue + skipNavigation)
      lateRecalls: 0, // recalled after the page was already fetched
      learned: 0,
      scraped: 0, // Actually ran handler
      bypassed: 0, // skipLabels match — ran handler outside FetchBrain
      dropped: 0, // enqueue-time fetch skipped, but remembered data gone by execution
      startTime: 0,
    };
    // Per-label page counts for the end-of-run report.
    const labelStats = new Map<string, { scraped: number; empty: number; failed: number }>();
    const labelCounts = (label?: unknown) => {
      const key = reportLabel(label);
      let counts = labelStats.get(key);
      if (!counts && labelStats.size < REPORT_MAX_LABELS) {
        counts = { scraped: 0, empty: 0, failed: 0 };
        labelStats.set(key, counts);
      } else if (!counts) {
        logger.debug(`Run report: more than ${REPORT_MAX_LABELS} labels; not tracking "${key}"`);
      }
      return counts;
    };
    // Error records (isError) counted per key for the run report.
    const runErrors = new Map<string, number>();
    // Background learns whose result has not been counted into runStats yet.
    const pendingLearns = new Set<Promise<void>>();

    // Get the handler the crawler actually calls. Browser crawlers (Playwright,
    // Puppeteer) keep the user's handler in `userProvidedRequestHandler` and call
    // it from their own `_runRequestHandler`; their `requestHandler` is an
    // internal shim that is never invoked, so wrapping it would be a no-op.
    // AdaptivePlaywrightCrawler (experimental in Crawlee) routes requests through
    // `adaptiveRequestHandler` and a proxy over the browser path, and needs a real
    // response there — skipping navigation would crash it. Not supported yet:
    // leave it untouched rather than wrap a handler it never calls.
    if ("adaptiveRequestHandler" in (crawler as object)) {
      logger.warn(
        "AdaptivePlaywrightCrawler is not supported yet — FetchBrain left this crawler unmodified",
      );
      return Object.assign(crawler as object, { fetchBrain: client }) as T & {
        fetchBrain: EnhancedClient;
      };
    }

    const handlerKey = resolveHandlerKey(crawler as object);
    const originalHandler = handlerKey ? (crawler as any)[handlerKey] : undefined;

    if (!originalHandler) {
      logger.warn("No request handler found on crawler, returning unmodified");
      return Object.assign(crawler as object, { fetchBrain: client }) as T & {
        fetchBrain: EnhancedClient;
      };
    }

    // Detect crawler type for context
    const crawlerType = (crawler as any).constructor?.name || "Unknown";

    // Per-crawl set to track urls already warned about default uniqueKey
    const warnedKeys = new Set<string>();

    // Pre-recalled payloads live here, NOT in the persisted request queue record — a
    // full learned record stashed in userData would bloat every queue write and can hit
    // platform request-size limits. userData carries only a small {known} marker; if the
    // process restarts between enqueue and execution (map lost), the handler falls back
    // to one batched recall. Entries are deleted on consumption; entries whose request
    // never executes (e.g. a resumed persisted queue dedups it) are bounded by FIFO
    // eviction at MAX_STASH_ENTRIES — an evicted entry degrades to handler-time recall.
    const preRecalledData = new Map<string, { data: LearnedData; bytes: number }>();
    // Identities already pre-recalled this run (cleared at run start): the same URL
    // enqueued from many handlers is recalled (and metered) once. A repeat is left
    // as is — Crawlee dedups it, or it falls back to handler-time recall.
    const preRecalledKeys = new Set<string>();
    let stashBytes = 0;
    // Set by the first request handler call: until then nothing consumes the stash.
    let crawlStarted = false;
    const stashDelete = (key: string): boolean => {
      const entry = preRecalledData.get(key);
      if (!entry) return false;
      preRecalledData.delete(key);
      stashBytes -= entry.bytes;
      return true;
    };
    // Identity key: `uniqueKey ?? url` folds Crawlee's GET default (uniqueKey = url), so
    // the enqueue-time key (often no explicit uniqueKey yet) matches the handler-time key.
    const stashKey = (r: { url: string; method?: string; uniqueKey?: string }) =>
      `${(r.method ?? "GET").toUpperCase()} ${r.uniqueKey ?? r.url}`;
    const stashSet = (key: string, data: LearnedData) => {
      // Re-stashing an existing key must not evict an unrelated entry; delete+set
      // also moves the key to the back of the FIFO (a re-enqueue is recent again).
      const reStash = stashDelete(key);
      const bytes = JSON.stringify(data).length;
      while (
        preRecalledData.size > 0 &&
        ((!reStash && preRecalledData.size >= MAX_STASH_ENTRIES) ||
          stashBytes + bytes > stashBytesCap)
      ) {
        const oldest = preRecalledData.keys().next().value;
        if (oldest === undefined) break;
        stashDelete(oldest);
      }
      preRecalledData.set(key, { data, bytes });
      stashBytes += bytes;
    };
    // Consume a stashed payload. Crawlee computes uniqueKey (a NORMALIZED url — host
    // lowercased, fragment stripped) at Request construction, AFTER the enqueue-time
    // stash was keyed by the raw url — so on a miss, retry under the raw-url identity.
    // Assumes no request's explicit uniqueKey equals a DIFFERENT request's raw url
    // (the fallback would consume the wrong entry); Crawlee's own dedup makes the
    // same assumption.
    const stashTake = (r: { url: string; method?: string; uniqueKey?: string }) => {
      for (const key of [stashKey(r), `${(r.method ?? "GET").toUpperCase()} ${r.url}`]) {
        const entry = preRecalledData.get(key);
        if (entry) {
          stashDelete(key); // consumed — keep the map from growing over long crawls
          return entry.data;
        }
      }
      return undefined;
    };

    // Opt-in: learn records pushed to the crawler's dataset by any path (static
    // Dataset.pushData, Actor.pushData, crawler.pushData, listed named datasets).
    // The patch is installed for the duration of each run() (see capture.ts).
    const captureOn = config.captureDatasetPushes === true;
    if (captureOn) setCaptureDebug(config.debug === true);
    const startDatasetCapture = async (): Promise<(() => void) | undefined> => {
      try {
        const getDataset = (crawler as { getDataset?: (idOrName?: string) => Promise<object> }).getDataset;
        if (typeof getDataset !== "function") {
          logger.warn("captureDatasetPushes: this crawler has no getDataset() — dataset pushes are not captured");
          return undefined;
        }
        const defaultDataset = await getDataset.call(crawler);
        // Listed named datasets match lazily by name or id at push time: opening
        // them here would create (persistent, on Apify) storages never pushed to.
        const listed = new Set(config.datasets ?? []);
        await warnDuplicateCrawlee(defaultDataset, logger);
        const field = (d: unknown, k: "id" | "name") =>
          d && typeof d === "object" ? (d as Record<string, unknown>)[k] : undefined;
        const defaultId = field(defaultDataset, "id");
        return installDatasetCapture(Object.getPrototypeOf(defaultDataset), (dataset) => {
          // Only pushes made inside THIS crawler's handlers, to its default or listed datasets.
          if (getCurrentContext()?.client !== client) return false;
          if (dataset === defaultDataset) return true;
          const id = field(dataset, "id");
          if (id !== undefined && id === defaultId) return true;
          if (listed.size === 0) return false;
          const name = field(dataset, "name");
          return (typeof name === "string" && listed.has(name)) || (typeof id === "string" && listed.has(id));
        });
      } catch (captureErr) {
        logger.debug(`captureDatasetPushes: capture not installed: ${captureErr}`);
        return undefined;
      }
    };

    // Labels that bypass FetchBrain entirely (no recall/learn/brain).
    const skipLabels = config.skipLabels && config.skipLabels.length ? new Set(config.skipLabels) : undefined;

    // Analytics: hooks and wrappers exist only when enabled; the collector is set
    // per run(). Every analytics call on the request path is synchronous and
    // guarded: it never awaits, throws into, retries or slows a request.
    const analyticsOn = config.analytics?.enabled === true;
    if (analyticsOn) void loadCollector(); // warm the lazy import; run() awaits it
    let collector: Collector | undefined;
    const attempts = new WeakMap<object, Attempt>();
    const blockedByRequest = new Map<string, number>();
    // Requests whose event was already emitted by an attempt Crawlee then failed
    // (e.g. a timeout after the handler succeeded). Only that rare path adds an
    // entry; any later emission for the request is suppressed. Cleared per run.
    const emittedThenFailed = new Set<string>();
    const attemptOf = (ctx: object): Attempt => {
      let a = attempts.get(ctx);
      if (!a) {
        a = {};
        attempts.set(ctx, a);
      }
      return a;
    };
    const requestKey = (r: AnalyticsRequest) => String(r.id ?? r.uniqueKey ?? r.url);
    /** Emit the request's one `request` event, at its final outcome. */
    const emitRequest = (
      c: Collector,
      ctx: { request: AnalyticsRequest },
      a: Attempt,
      outcome: "scraped" | "recalled" | "skipped" | "bypassed" | "failed" | "blocked",
      blockType?: string,
    ) => {
      if (a.emitted) return;
      a.emitted = true;
      const request = ctx.request;
      const key = requestKey(request);
      if (emittedThenFailed.size > 0 && emittedThenFailed.has(key)) return; // one event per request per run
      const blockedAttempts = blockedByRequest.get(key) ?? 0;
      if (blockedAttempts) blockedByRequest.delete(key);
      c.request({
        label: analyticsLabel(request.label),
        outcome,
        retries: typeof request.retryCount === "number" ? request.retryCount : 0,
        url: request.url,
        statusCode: a.statusCode,
        navMs: a.navMs,
        handlerMs: a.handlerMs,
        recallMs: a.recallMs,
        bytes: a.bytes,
        blockType,
        blockedAttempts,
        // Evaluated only if the event survives sampling.
        context: () => contextFor(c, a, request),
      });
    };
    /** A handler-path final outcome (scraped / recalled / bypassed). */
    const recordSuccess = (
      context: RequestHandlerContext,
      outcome: "scraped" | "recalled" | "skipped" | "bypassed",
      handlerMs: number | undefined,
      recallMs: number | undefined,
    ) => {
      const c = collector;
      if (!c) return;
      try {
        const a = attemptOf(context);
        if (a.failed) return; // Crawlee already failed this attempt (e.g. handler timeout)
        a.handlerMs = handlerMs;
        a.recallMs = recallMs;
        a.bytes = bodyBytes(context) ?? a.bytes;
        emitRequest(c, context as unknown as { request: AnalyticsRequest }, a, outcome);
      } catch (analyticsErr) {
        logger.debug(`Analytics skipped: ${analyticsErr}`);
      }
    };
    /** A failed attempt: count it as blocked once if the block rule matches. Returns the block type. */
    const noteFailure = (c: Collector, ctx: Record<string, unknown>, err: unknown): { a: Attempt; blockType?: string } => {
      const a = attemptOf(ctx);
      a.failed = true;
      if (a.emitted && emittedThenFailed.size < MAX_BLOCKED_TRACKED) {
        emittedThenFailed.add(requestKey(ctx.request as AnalyticsRequest));
      }
      a.statusCode ??= statusFrom(ctx.response);
      const message = err instanceof Error ? err.message : typeof err === "string" ? err : undefined;
      const blockType = c.blockType(a.statusCode, message);
      if (blockType && !a.blockCounted) {
        a.blockCounted = true;
        const key = requestKey(ctx.request as AnalyticsRequest);
        const n = blockedByRequest.get(key);
        if (n !== undefined || blockedByRequest.size < MAX_BLOCKED_TRACKED) blockedByRequest.set(key, (n ?? 0) + 1);
      }
      return { a, blockType };
    };
    // The developer's `context` callback: run at most once per attempt, guarded
    // (a throw, a promise or a bad shape yields no context), then sanitized.
    const contextFn = config.analytics?.context;
    const contextFor = (c: Collector, a: Attempt, request: AnalyticsRequest) => {
      if (!contextFn) return undefined;
      if (a.ctxDone) return a.ctx;
      a.ctxDone = true;
      try {
        const raw: unknown = contextFn({
          url: request.url,
          label: labelText(request.label),
          userData: userDataForCallback(request.userData),
        });
        if (raw && typeof (raw as PromiseLike<unknown>).then === "function") {
          Promise.resolve(raw).catch(() => {}); // async callbacks are unsupported; never an unhandled rejection
          return undefined;
        }
        a.ctx = c.sanitizeContext(raw);
      } catch {
        a.ctx = undefined;
      }
      return a.ctx;
    };
    /** Count `n` dataset records pushed. Synchronous and guarded. */
    const noteRecords = (label: string, n: number) => {
      const c = collector;
      if (!c) return;
      try {
        c.records(label, n);
      } catch (analyticsErr) {
        logger.debug(`Analytics skipped: ${analyticsErr}`);
      }
    };
    /** A custom event for this request (label + context), or a no-op when analytics is off for the run. */
    const captureFor = (context: object, request: AnalyticsRequest, label: string): CaptureFn => (name, props) => {
      const c = collector;
      if (!c) return;
      try {
        c.capture(name, props, label, contextFor(c, attemptOf(context), request));
      } catch (analyticsErr) {
        logger.debug(`Analytics skipped: ${analyticsErr}`);
      }
    };
    const emitTally = (parentLabel: string, t: FanOutTally) => {
      const c = collector;
      if (!c) return;
      for (const [child, [added, already]] of t) c.enqueued(parentLabel, child, added, already);
    };
    /**
     * Fan-out: wrap this handler call's `enqueueLinks` and `addRequests` to count
     * children per child label. Child requests are never modified, results and
     * errors pass through unchanged, and counting never throws into the handler.
     *
     * Aggregated per handler call: every enqueue call merges into one tally, and
     * the returned flush() (called once the handler settles) sends one `enqueued`
     * event per child label. Children counted after that (an enqueue the handler
     * didn't await, or a lazy list Crawlee drains in the background) are sent when
     * that enqueue call finishes.
     */
    const wrapFanOut = (context: RequestHandlerContext, parentLabel: string): (() => void) => {
      const handlerTally: FanOutTally = new Map();
      let late: FanOutTally | undefined; // children counted after flush()
      let flushed = false;
      const merge = (t: FanOutTally) => {
        const into = flushed ? (late ??= new Map()) : handlerTally;
        for (const [label, [added, already]] of t) tallyAdd(into, label, added, already);
      };
      /** End of one enqueue call: after flush(), send what it counted late. */
      const settle = () => {
        if (flushed && late && late.size > 0) {
          const t = late;
          late = undefined;
          emitTally(parentLabel, t);
        }
      };
      const flush = () => {
        if (flushed) return;
        flushed = true;
        try {
          emitTally(parentLabel, handlerTally);
        } catch (analyticsErr) {
          logger.debug(`Analytics skipped: ${analyticsErr}`);
        }
      };
      const origLinks = context.enqueueLinks;
      if (typeof origLinks === "function") {
        context.enqueueLinks = async function (this: unknown, options?: Record<string, unknown>) {
          // Crawlee's enqueueLinks lets caller options override its requestQueue, so
          // pass a thin view of the same queue whose addRequestsBatched sees the
          // final Request objects (label after transformRequestFunction, computed
          // uniqueKey) and the queue's answer (wasAlreadyPresent).
          const tally: FanOutTally = new Map();
          let viewUsed = false;
          let opts = options;
          if (collector) {
            try {
              const crawlerRef = context.crawler as { getRequestQueue?: () => Promise<unknown> } | undefined;
              const rq = (options?.requestQueue ??
                (typeof crawlerRef?.getRequestQueue === "function" ? await crawlerRef.getRequestQueue() : undefined)) as
                | { addRequestsBatched?: (reqs: unknown, o?: unknown) => Promise<unknown> }
                | undefined;
              const addBatched = rq?.addRequestsBatched;
              if (rq && typeof addBatched === "function") {
                const view = Object.create(rq) as Record<string, unknown>;
                view.addRequestsBatched = async (reqs: unknown, o?: unknown) => {
                  const res = await addBatched.call(rq, reqs, o);
                  try {
                    viewUsed = true;
                    if (Array.isArray(reqs)) {
                      // addedRequests covers the first chunk only (Crawlee adds the rest in
                      // the background); children past it count as added.
                      const present = new Set<unknown>();
                      const added = (res as { addedRequests?: unknown } | undefined)?.addedRequests;
                      if (Array.isArray(added)) {
                        for (const pr of added as { uniqueKey?: unknown; wasAlreadyPresent?: unknown }[]) {
                          if (pr && pr.wasAlreadyPresent === true) present.add(pr.uniqueKey);
                        }
                      }
                      for (const r of reqs) {
                        const already = present.has((r as { uniqueKey?: unknown } | undefined)?.uniqueKey);
                        tallyAdd(tally, childLabelOf(r), already ? 0 : 1, already ? 1 : 0);
                      }
                    }
                  } catch {
                    // analytics never affects the enqueue
                  }
                  return res;
                };
                opts = { ...(options ?? {}), requestQueue: view };
              }
            } catch {
              opts = options;
            }
          }
          const res = await origLinks.call(this, opts);
          try {
            if (collector) {
              if (!viewUsed) {
                // Fallback (the queue view was not used): the result's processedRequests,
                // all under the call's `label` option.
                const label = childLabelOf(options);
                const processed = (res as { processedRequests?: unknown } | undefined)?.processedRequests;
                if (Array.isArray(processed)) {
                  for (const pr of processed as { wasAlreadyPresent?: unknown }[]) {
                    const already = pr?.wasAlreadyPresent === true;
                    tallyAdd(tally, label, already ? 0 : 1, already ? 1 : 0);
                  }
                }
              }
              merge(tally);
              settle();
            }
          } catch (analyticsErr) {
            logger.debug(`Analytics skipped: ${analyticsErr}`);
          }
          return res;
        };
      }
      const origAdd = context.addRequests;
      if (typeof origAdd === "function") {
        // context.addRequests resolves to nothing useful in Crawlee 3, so its
        // children all count as added (alreadyQueued: 0); only enqueueLinks reports
        // already-queued children.
        context.addRequests = async function (this: unknown, requests: unknown, options?: unknown) {
          if (!collector) return origAdd.call(this, requests, options);
          if (Array.isArray(requests)) {
            const res = await origAdd.call(this, requests, options);
            try {
              const tally: FanOutTally = new Map();
              for (const r of requests) tallyAdd(tally, childLabelOf(r), 1, 0);
              merge(tally);
              settle();
            } catch (analyticsErr) {
              logger.debug(`Analytics skipped: ${analyticsErr}`);
            }
            return res;
          }
          const iterable = requests as { [Symbol.iterator]?: unknown; [Symbol.asyncIterator]?: unknown } | null;
          if (
            !iterable ||
            typeof iterable !== "object" ||
            (typeof iterable[Symbol.iterator] !== "function" && typeof iterable[Symbol.asyncIterator] !== "function")
          ) {
            return origAdd.call(this, requests, options);
          }
          // Lazy input: count children as Crawlee pulls them into the handler's tally;
          // whatever it pulls after the handler settled is sent on exhaustion.
          async function* counted() {
            try {
              for await (const r of requests as AsyncIterable<unknown>) {
                try {
                  tallyAdd(flushed ? (late ??= new Map()) : handlerTally, childLabelOf(r), 1, 0);
                } catch {
                  // analytics never affects the enqueue
                }
                yield r;
              }
            } finally {
              try {
                settle();
              } catch {
                // analytics never affects the enqueue
              }
            }
          }
          return origAdd.call(this, counted(), options);
        };
      }
      return flush;
    };
    /**
     * `crawler.fetchBrain.capture` / `context.brain.capture`: inside a handler of this
     * crawler it carries the request's label and context; elsewhere during a run
     * it has no label; outside a run (or with analytics off) it does nothing.
     */
    const clientCapture: CaptureFn = (name, props) => {
      try {
        const store = asyncContext.getStore();
        if (store?.capture && store.client === client) return store.capture(name, props);
        collector?.capture(name, props, NO_LABEL);
      } catch (analyticsErr) {
        logger.debug(`Analytics skipped: ${analyticsErr}`);
      }
    };
    client.capture = clientCapture;

    // Create wrapped handler
    const wrappedHandler = async (context: RequestHandlerContext) => {
      crawlStarted = true;
      const { request } = context;
      const url = request.url;
      const label = request.label;

      // Track request
      runStats.totalRequests++;
      // Analytics label of this request (only computed while analytics is on for the run).
      const aLabel = collector ? analyticsLabel(label) : NO_LABEL;

      // Bypass: this label opts out of FetchBrain — run the original handler live with no
      // recall round-trip and no learn interception. Cheapest possible path for dynamic
      // requests (search/pagination) whose data isn't worth remembering.
      if (skipLabels && skipLabels.has(label || "default")) {
        runStats.bypassed++;
        if (config.debug) {
          logger.debug(`Bypassing FetchBrain for [${label || "default"}]${urlSuffix(logUrlFor(buildRawRequest(request as Record<string, unknown>), config.logUrl))}`);
        }
        const b0 = analyticsOn ? performance.now() : 0;
        if (collector || profileAll) {
          // Bypassed labels still count records, fan-out and custom events, and are
          // profiled; learning stays off.
          const bypassPush = context.pushData;
          if (bypassPush) {
            context.pushData = async (
              data: Record<string, unknown> | Record<string, unknown>[],
              ...rest: unknown[]
            ) => {
              // A dataset id/name (Crawlee's 2nd argument): the capture patch decides.
              const push = () => bypassPush.apply(context, [data, ...rest] as Parameters<typeof bypassPush>);
              let res: void;
              if (hasDatasetArg(rest)) {
                res = await push();
              } else {
                bypassContext.pushed.push(...(Array.isArray(data) ? data : [data]));
                res = await asyncContext.run({ ...bypassContext, inWrapperPush: true }, push);
              }
              noteRecords(aLabel, recordCount(data));
              return res;
            };
          }
          const flushFanOut = collector ? wrapFanOut(context, aLabel) : undefined;
          const bypassContext: RequestContext = {
            request: buildRawRequest(request as Record<string, unknown>),
            client,
            learning: false,
            aiKnown: false,
            relearn: false,
            items: [],
            pushed: [],
            inWrapperPush: false,
            ...(collector
              ? { capture: captureFor(context, request as AnalyticsRequest, aLabel), records: (n: number) => noteRecords(aLabel, n) }
              : {}),
          };
          try {
            await asyncContext.run(bypassContext, async () => {
              await originalHandler.call(crawler, context);
            });
          } finally {
            flushFanOut?.();
          }
          if (profileAll) safeProfile(client, labelText(label), bypassContext.pushed);
        } else {
          await originalHandler.call(crawler, context);
        }
        if (analyticsOn) recordSuccess(context, "bypassed", msSince(b0), undefined);
        return;
      }

      // Set scrape context for API calls
      setScrapeContext({
        crawler: crawlerType,
        label: label,
        url: url,
      });

      // Snapshot BEFORE enhance mutates request.userData
      const rawRequest = buildRawRequest(request as Record<string, unknown>);
      // How this request appears in log lines; computed at most once, only when printed.
      let shown: { text: string | undefined } | undefined;
      const shownUrl = () => (shown ??= { text: logUrlFor(rawRequest, config.logUrl) }).text;
      warnDefaultUniqueKey(rawRequest, logger, warnedKeys, shownUrl);

      // Consume-on-confirmed-delivery: if the handler fails after a stashed payload
      // was read (dataset write error, handler timeout), the catch puts it back so a
      // Crawlee retry serves it without a fallback recall.
      let consumedStash: LearnedData | undefined;
      // Analytics timings for this attempt (set only when analytics is on).
      let recallMs: number | undefined;
      let handlerMs: number | undefined;

      try {
        // 1. Check if FetchBrain "knows" this URL. An enqueue-time pre-recall marker
        // (stashed on userData by the addRequests wrapper) wins: no second recall
        // round-trip, no double-billed query. A known marker carries no payload —
        // the data waits in the in-process map; if the process restarted since
        // enqueue (map empty), one batched recall restores it.
        const preRecalled = request.userData?.__fetchBrainResult as
          | RecallResult
          | undefined;
        let aiResult: RecallResult;
        if (preRecalled?.known) {
          const stashedData = stashTake(rawRequest);
          if (stashedData) {
            consumedStash = stashedData;
            aiResult = { known: true, data: stashedData };
          } else {
            const r0 = analyticsOn ? performance.now() : 0;
            aiResult = await client.recall(rawRequest);
            if (analyticsOn) recallMs = msSince(r0);
          }
        } else if (preRecalled) {
          aiResult = preRecalled; // pre-checked and unknown — no second recall
        } else if (observe) {
          // No recall round-trip (and no recall quota): the handler always runs
          // and its data is learned; learn reports what memory already knew.
          aiResult = { known: false };
        } else {
          const r0 = analyticsOn ? performance.now() : 0;
          aiResult = await client.recall(rawRequest);
          if (analyticsOn) recallMs = msSince(r0);
        }

        // A request we marked skipNavigation at enqueue never fetched. If its
        // remembered data is no longer available (memory expired across a process
        // restart), running the original handler without a response would crash it.
        // Fail the request instead — retrying is useless (the fetch already didn't
        // happen), so noRetry routes it straight to failedRequestHandler where the
        // missing record is visible, rather than reading as a silent success.
        if (
          preRecalled?.known &&
          (request as { skipNavigation?: boolean }).skipNavigation &&
          !(aiResult.known && aiResult.data)
        ) {
          // A refused recall (a monthly limit, this scraper's budget, a rate limit)
          // must never fail the crawl: clear skipNavigation and retry, so the
          // retry fetches the page live (the unknown marker means no second recall).
          if (aiResult.refused) {
            (request as { skipNavigation?: boolean }).skipNavigation = false;
            request.userData = { ...request.userData, __fetchBrainResult: { known: false } };
            throw new Error(
              `FetchBrain: ${shownUrl() ?? "a request"} skipped its fetch at enqueue time and its recall was refused by a limit — retrying with a live fetch.`,
            );
          }
          // A fallback result means the API was unreachable, not that the memory
          // expired — that's transient, so leave the request retryable: the next
          // attempt recalls again and may restore the data. Only an authoritative
          // "unknown" from a healthy API fails fast without retries.
          if (aiResult.fallback) {
            throw new Error(
              `FetchBrain: ${shownUrl() ?? "a request"} skipped its fetch at enqueue time and its remembered data could not be restored (API unreachable) — retrying.`,
            );
          }
          runStats.dropped++;
          (request as { noRetry?: boolean }).noRetry = true;
          throw new Error(
            `FetchBrain: ${shownUrl() ?? "a request"} skipped its fetch at enqueue time but its remembered data is no longer available — failing without retries; it will be re-scraped on a future run.`,
          );
        }

        // Track if brain data was used (to skip learning)
        let usedAIData = false;
        // A known page whose handler runs anyway (alwaysRun) is relearned only
        // when change detection is on, so changes can be detected.
        const relearn = aiResult.known && config.changeDetection?.enabled === true;
        const originalPushData = context.pushData;

        // Per-record bookkeeping (e.g. metrics, counters) normally lives in the
        // handler that recalled data replaces — this is its one hook. Never let it
        // break the crawl. userData comes from the rawRequest snapshot: SDK
        // bookkeeping keys already stripped, taken before enhance mutated
        // request.userData.
        const fireOnRecalled = async (data: LearnedData) => {
          if (!config.onRecalled) return;
          try {
            await config.onRecalled({
              url,
              label: request.label,
              userData: rawRequest.userData,
              data,
            });
          } catch (hookErr) {
            logger.debug(`onRecalled hook error: ${hookErr}`);
          }
        };

        // 2. Add brain context to handler - developers can check and decide
        context.brain = {
          known: aiResult.known,
          data: aiResult.data,
          use: async () => {
            if (aiResult.known && aiResult.data && originalPushData) {
              usedAIData = true;
              requestContext.servedFromMemory = true;
              // Recalled data: never collected by the dataset capture patch.
              const recalled = aiResult.data;
              await asyncContext.run({ ...requestContext, inWrapperPush: true }, () =>
                originalPushData.call(context, recalled),
              );
              noteRecords(aLabel, recordCount(aiResult.data));
              if (config.debug) logger.debug(`Used brain data${urlSuffix(shownUrl())}`);
              await fireOnRecalled(aiResult.data);
            }
          },
          // Custom analytics event for this request; a no-op when analytics is off. Never throws.
          capture: clientCapture,
        };

        // Save in userData for reference
        request.userData = {
          ...request.userData,
          fetchBrainRecalled: aiResult.known,
          fetchBrainData: aiResult.data,
        };

        // 3. Check if we should run handler based on label
        const handlerLabel = request.label;
        const runHandler = shouldRunHandler(config.alwaysRun, handlerLabel);

        // 4. Auto-optimization: if brain knows and handler should not run, skip
        if (aiResult.known && aiResult.data && !runHandler) {
          if (config.debug) logger.debug(`Recalled${urlSuffix(shownUrl())} [${handlerLabel || "default"}]`);
          if (originalPushData) {
            await originalPushData.call(context, aiResult.data);
            noteRecords(aLabel, recordCount(aiResult.data));
          }
          // Count only once the data was delivered, and once per request: a retry
          // after a failed push (or a handler timeout) must not count it again.
          try {
            if (!request.userData?.__fetchBrainCounted) {
              request.userData = { ...request.userData, __fetchBrainCounted: true };
              runStats.recalled++;
              runStats.aiSkipped++;
              // Only a request pre-recalled at enqueue AND marked skipNavigation
              // avoided its fetch. A late recall is a known page whose fetch DID
              // happen. A user-set skipNavigation was never fetched, so it counts
              // as recalled only — never as untapped savings or spend.
              const skippedNav = (request as { skipNavigation?: boolean }).skipNavigation === true;
              if (preRecalled?.known && skippedNav) {
                runStats.requestsSkipped++;
              } else if (!skippedNav) {
                runStats.lateRecalls++;
              }
            }
          } catch (countErr) {
            logger.debug(`Run stats skipped: ${countErr}`);
          }
          await fireOnRecalled(aiResult.data);
          // skipped: auto-skip without a fetch (navigation skipped); recalled: the
          // page was fetched, then memory's data replaced the handler.
          if (analyticsOn) {
            const fetchSkipped = (request as { skipNavigation?: boolean }).skipNavigation === true;
            recordSuccess(context, fetchSkipped ? "skipped" : "recalled", undefined, recallMs);
          }
          return;
        }

        // 5. Run handler (either brain doesn't know, or alwaysRun matches this label)
        // Per-label counts are per attempt (failure/empty rates need every attempt);
        // the run-level scraped/recalled are counted once per request, after the
        // handler succeeds (see below).
        const counts = labelCounts(request.label);
        if (counts) counts.scraped++;
        if (aiResult.known) {
          if (config.debug) {
            logger.debug(`Running handler [${handlerLabel || "default"}] with recalled data available${urlSuffix(shownUrl())}`);
          }
        } else if (config.debug) {
          // With learning off (learning: false, profileOnly) nothing is learned: say so.
          logger.debug(
            config.learning === false
              ? `Running handler [${handlerLabel || "default"}]${urlSuffix(shownUrl())}`
              : `Learning${urlSuffix(shownUrl())}`,
          );
        }

        // Intercept context.pushData to capture results for learning
        // Items the page pushes are collected, not learned one by one: a page that
        // pushes N items is ONE memory entry holding all N (learning them one at a
        // time kept only the last — 500 learned, 100 recalled). Collecting also
        // keeps pushData off the network: the learn is queued after the handler.
        const learnItems: Record<string, unknown>[] = [];
        // Every record the handler pushed (learned or not), for profiling.
        const pushedItems: Record<string, unknown>[] = [];
        // With analytics on, pushes are also counted as records (learning on or off).
        // With dataset capture on, the wrapper is needed so its pushes are not collected twice.
        if (
          originalPushData &&
          (config.learning !== false || collector || captureOn || profilePages || typeof config.isError === "function")
        ) {
          context.pushData = async (
            data: Record<string, unknown> | Record<string, unknown>[],
            ...rest: unknown[]
          ) => {
            // Crawlee 3's context.pushData(data, datasetIdOrName): forwarded as-is.
            // Such a push is never collected here: with captureDatasetPushes the
            // capture patch decides (default or listed dataset); without it, only
            // default-dataset pushes are learned.
            if (hasDatasetArg(rest)) {
              const res = await originalPushData.apply(context, [data, ...rest] as Parameters<typeof originalPushData>);
              noteRecords(aLabel, recordCount(data));
              return res;
            }
            const items = Array.isArray(data) ? data : [data];
            // Skip learning if the developer used brain data via use(), or the
            // brain already knows this URL (no need to re-learn).
            if (config.learning !== false && !usedAIData && (!aiResult.known || relearn)) {
              learnItems.push(...items);
            }
            if (!usedAIData) pushedItems.push(...items);
            // Collected above: the dataset capture patch skips this push (scoped
            // to this call, so a concurrent Dataset.pushData is still captured).
            const res = await asyncContext.run({ ...requestContext, inWrapperPush: true }, () =>
              originalPushData.apply(context, [data, ...rest] as Parameters<typeof originalPushData>),
            );
            noteRecords(aLabel, recordCount(data));
            return res;
          };
        }
        const flushFanOut = collector ? wrapFanOut(context, aLabel) : undefined;

        // Run handler with async context (for the pushData() export)
        const requestContext: RequestContext = {
          request: rawRequest,
          client,
          learning: config.learning !== false,
          aiKnown: aiResult.known,
          relearn,
          items: learnItems,
          pushed: pushedItems,
          inWrapperPush: false,
          ...(collector
            ? { capture: captureFor(context, request as AnalyticsRequest, aLabel), records: (n: number) => noteRecords(aLabel, n) }
            : {}),
        };

        const h0 = analyticsOn ? performance.now() : 0;
        try {
          await asyncContext.run(requestContext, async () => {
            await originalHandler.call(crawler, context);
          });
        } catch (handlerErr) {
          if (counts) counts.failed++;
          throw handlerErr;
        } finally {
          if (analyticsOn) handlerMs = msSince(h0);
          flushFanOut?.(); // one `enqueued` per child label for this handler call
        }

        // Once per request, and only once its handler succeeded: a retry never
        // counts it twice and a request that finally fails is not counted.
        try {
          if (!request.userData?.__fetchBrainCounted) {
            request.userData = { ...request.userData, __fetchBrainCounted: true };
            runStats.scraped++;
            if (aiResult.known) runStats.recalled++;
          }
        } catch (countErr) {
          logger.debug(`Run stats skipped: ${countErr}`);
        }

        // Error records (isError) never reach memory and are counted per key. Counted
        // from everything the handler pushed (not only what would be learned), so
        // learning:false and alwaysRun pages are covered; a page served from memory
        // pushes nothing here. Applied to the final lists, so every push path is covered.
        const split = splitErrors(pushedItems, config, logger);
        if (split.errors.size > 0) mergeErrorCounts(runErrors, split.errors);
        const toLearn = splitErrors(learnItems, config, logger).ok;
        // This page's records join the run's profiles (the client drops isError records).
        if (profilePages) safeProfile(client, labelText(request.label), pushedItems);

        // A page we would have learned from that pushed nothing counts as empty;
        // one whose records were all errors counts as failed.
        if (counts && pushedItems.length > 0 && split.ok.length === 0) {
          counts.failed++;
        } else if (
          counts &&
          learnItems.length === 0 &&
          originalPushData &&
          config.learning !== false &&
          !usedAIData &&
          (!aiResult.known || relearn)
        ) {
          counts.empty++;
        }

        // Learn only a page whose handler SUCCEEDED (a throw above skips this, so a
        // half-parsed page is never remembered). Not awaited: the learn batcher
        // sends it in the background and run() flushes whatever is still pending.
        if (toLearn.length > 0 && !usedAIData && (!aiResult.known || relearn)) {
          // When the background backlog is full (API slower than the crawl), hold
          // this handler briefly so the crawl slows to the API's pace. Bounded:
          // past the wait the learn is dropped, never the crawl stalled.
          await client.waitForLearnRoom(LEARN_ROOM_WAIT_MS);
          const pending = client
            .learn(rawRequest, toLearn.length === 1 ? toLearn[0] : toLearn)
            .then((res) => {
              // Count only what the API accepted (not refused, oversized, paused).
              if (res.status !== "rejected") runStats.learned += toLearn.length;
            })
            .catch((learnErr) => logger.debug(`Learn failed: ${learnErr}`));
          pendingLearns.add(pending);
          void pending.finally(() => pendingLearns.delete(pending));
        }
        // Last step of a successful attempt: nothing after this can still fail it
        // (the learn-room wait above counts against the handler timeout).
        if (analyticsOn) recordSuccess(context, "scraped", handlerMs, recallMs);
      } catch (err) {
        // The handler failed after its stashed payload was consumed — put it back
        // so a Crawlee retry is served from the stash instead of a fallback recall
        // (which, if the API is also degraded, would discard available data).
        if (consumedStash) {
          stashSet(stashKey(rawRequest), consumedStash);
        }
        // Keep this attempt's timings for its failure event (emitted at the final outcome).
        if (analyticsOn && collector) {
          try {
            const a = attemptOf(context);
            a.handlerMs = handlerMs;
            a.recallMs = recallMs;
          } catch {
            // analytics never affects the request
          }
        }
        throw err; // Re-throw original error
      } finally {
        // Clear scrape context
        clearScrapeContext();
      }
    };

    // Replace the handler
    const crawlerAny = crawler as any;
    crawlerAny[handlerKey!] = wrappedHandler;
    logger.debug(`Wrapped ${handlerKey}`);

    if (analyticsOn) {
      // Navigation timing: our pre hook runs last (just before the fetch), our post
      // hook first (right after it). New arrays: never mutate the caller's.
      const preNav = (ctx: Record<string, unknown>) => {
        if (!collector) return;
        try {
          attemptOf(ctx).navStart = performance.now();
        } catch {
          // analytics never affects the request
        }
      };
      const postNav = (ctx: Record<string, unknown>) => {
        if (!collector) return;
        try {
          const a = attemptOf(ctx);
          if (a.navStart !== undefined) a.navMs = msSince(a.navStart);
          a.statusCode = statusFrom(ctx.response);
          a.bytes = headerBytes(ctx.response);
        } catch {
          // analytics never affects the request
        }
      };
      if (Array.isArray(crawlerAny.preNavigationHooks)) {
        crawlerAny.preNavigationHooks = [...crawlerAny.preNavigationHooks, preNav];
      }
      if (Array.isArray(crawlerAny.postNavigationHooks)) {
        crawlerAny.postNavigationHooks = [postNav, ...crawlerAny.postNavigationHooks];
      }

      // errorHandler runs on every failed attempt that will be retried: count blocks.
      // The developer's handler (if any) is called with the same args and its
      // result or throw passes through unchanged.
      const userErrorHandler = crawlerAny.errorHandler;
      crawlerAny.errorHandler = function (this: unknown, ...args: unknown[]) {
        const c = collector;
        if (c) {
          try {
            noteFailure(c, args[0] as Record<string, unknown>, args[1]);
          } catch (analyticsErr) {
            logger.debug(`Analytics skipped: ${analyticsErr}`);
          }
        }
        return typeof userErrorHandler === "function" ? userErrorHandler.apply(this, args) : undefined;
      };

      // failedRequestHandler runs once, at a request's final failure.
      const userFailedHandler = crawlerAny.failedRequestHandler;
      crawlerAny.failedRequestHandler = function (this: unknown, ...args: unknown[]) {
        const c = collector;
        if (c) {
          try {
            const ctx = args[0] as Record<string, unknown>;
            const { a, blockType } = noteFailure(c, ctx, args[1]);
            const req = ctx.request as AnalyticsRequest;
            // Errors are recorded at the final failure only (one per failed request).
            c.error(analyticsLabel(req.label), args[1], contextFor(c, a, req));
            emitRequest(c, ctx as unknown as { request: AnalyticsRequest }, a, blockType ? "blocked" : "failed", blockType);
          } catch (analyticsErr) {
            logger.debug(`Analytics skipped: ${analyticsErr}`);
          }
        }
        return typeof userFailedHandler === "function" ? userFailedHandler.apply(this, args) : undefined;
      };
    }

    // Wrap the run method to flush pending learns and print summary when crawl completes
    if (typeof crawlerAny.run === "function") {
      const originalRun = crawlerAny.run.bind(crawlerAny);
      crawlerAny.run = async (...args: unknown[]) => {
        runStats.startTime = Date.now();
        preRecalledKeys.clear();
        // A new run retries recall once even if an earlier run hit the monthly limit
        // (plans can reset between runs); a still-capped account stops recall again.
        safeBeginRun(client);
        const runStartedAt = new Date(runStats.startTime).toISOString();
        // Per-run isolation: the report, `changed` and warnings cover this run() only.
        labelStats.clear();
        // Counters are cumulative per enhanced crawler; the summary and report use
        // deltas from this snapshot (one literal, so every field is from one instant).
        const runBase = {
          totalRequests: runStats.totalRequests,
          bypassed: runStats.bypassed,
          dropped: runStats.dropped,
          scraped: runStats.scraped,
          learned: runStats.learned,
          recalled: runStats.recalled,
          aiSkipped: runStats.aiSkipped,
          requestsSkipped: runStats.requestsSkipped,
          lateRecalls: runStats.lateRecalls,
        };
        const changeBase = safeChangeStats(client);
        const runId = nextRunId();
        // Profile reports carry this run's id: hourly while it runs, then at its end.
        if (profilesOn) safeProfileRun(client, runId);
        let analyticsQueue: AnalyticsQueue | undefined;
        // Same buyer hash as on events; undefined when analytics is inert or an input is missing.
        let reportClient: string | undefined;
        // Added to the run report only when the collector was active.
        let reportAnalytics: NonNullable<RunReport["analytics"]> | undefined;
        if (analyticsOn) {
          try {
            // Config and module load in parallel; the config wait is bounded so a slow
            // or hanging API never delays the crawl by more than ANALYTICS_CONFIG_TIMEOUT_MS.
            const [mod, cfg] = await Promise.all([loadCollector(), fetchAnalyticsConfig(client)]);
            // enabled:false (server-side): analytics is inert for this run.
            if (mod && cfg?.enabled !== false) {
              // The run report's id, so events join that run's report exactly.
              const analyticsRunId = runId;
              const scraper = client.getScraperName();
              const batchStartSeq = mod.startSeqFromEnv();
              analyticsQueue = new mod.AnalyticsQueue(
                (gz, signal) => client.postAnalyticsEvents(gz, analyticsRunId, signal),
                {
                  wrap: (events, seq) => ({ runId: analyticsRunId, scraper, seq, events }),
                  // Unique across Apify migrations: a restarted process must not reuse the earlier seqs.
                  startSeq: batchStartSeq,
                },
              );
              if (cfg) {
                if (Number.isFinite(cfg.sampleRate) && cfg.sampleRate > 0 && cfg.sampleRate <= 1) {
                  analyticsQueue.sampleRate = cfg.sampleRate;
                }
                // Over quota: hold sends until then (a pause still active at run end means nothing is sent).
                if (typeof cfg.pauseUntil === "number") analyticsQueue.pause(cfg.pauseUntil);
              }
              // Buyer hash: only with both the platform user id and the account's salt.
              const apifyUserId = process.env.APIFY_USER_ID;
              const clientHash = apifyUserId && cfg?.salt ? mod.Collector.hashClient(apifyUserId, cfg.salt) : undefined;
              collector = new mod.Collector(
                analyticsQueue,
                {
                  runId: analyticsRunId,
                  scraper,
                  ...(clientHash ? { client: clientHash } : {}),
                  crawlerType,
                  sdkVersion: mod.SDK_VERSION,
                  platform: process.env.APIFY_IS_AT_HOME || process.env.APIFY_ACTOR_ID ? "apify" : "other",
                },
                {
                  debug: (msg) => logger.debug(msg),
                  // Event seqs after a migration start above the earlier process's (batch seq
                  // is whole seconds x 1000, so x 1000 again leaves 1e6 events per second of run).
                  startSeq: batchStartSeq * 1000,
                },
              );
              reportClient = clientHash;
              // quota_reached: once per run per cap.
              const quotaSeen = new Set<string>();
              safeOnQuotaReached(client, (cap) => {
                // quota_reached names account limits only; a scraper budget is not one.
                if (cap !== "recall" && cap !== "learn") return;
                if (quotaSeen.has(cap)) return;
                quotaSeen.add(cap);
                collector?.quotaReached(cap);
              });
              blockedByRequest.clear();
              emittedThenFailed.clear();
              const memoryMb = Number(process.env.APIFY_MEMORY_MBYTES);
              const maxConcurrency = (crawlerAny.autoscaledPoolOptions as { maxConcurrency?: unknown } | undefined)
                ?.maxConcurrency;
              collector.runStarted({
                memoryMb: Number.isFinite(memoryMb) && memoryMb > 0 ? memoryMb : undefined,
                maxConcurrency: typeof maxConcurrency === "number" ? maxConcurrency : undefined,
              });
              analyticsQueue.start();
            }
          } catch (analyticsErr) {
            collector = undefined;
            analyticsQueue = undefined;
            reportClient = undefined;
            safeOnQuotaReached(client, undefined);
            logger.debug(`Analytics off for this run: ${analyticsErr}`);
          }
        }
        // The run's end, at most once: the analytics flush, learn flush, summary and run
        // report. Called from the finally below and from Crawlee's aborting/migrating
        // events, which arrive before an Apify abort or migration kills the process (so
        // that finally never runs). The first caller's status wins. Never rejects.
        let finishing: Promise<void> | undefined;
        const finishRun = (status: RunStatus): Promise<void> =>
          (finishing ??= (async () => {
          // Final analytics flush: bounded (1.2 s), never throws into the run.
          let analyticsStop: Promise<void> | undefined;
          if (analyticsQueue) {
            try {
              collector?.runFinished({ durationMs: Date.now() - runStats.startTime });
              if (collector) reportAnalytics = { labels: collector.labelStats(), ...collector.aggregateReport() };
            } catch (analyticsErr) {
              logger.debug(`Analytics skipped: ${analyticsErr}`);
            }
            // Runs alongside the learn flush and run report below, so its bounded wait
            // (1.2 s) overlaps theirs instead of adding to the run end. Never rejects.
            analyticsStop = analyticsQueue.stop().catch((analyticsErr: unknown) => {
              logger.debug(`Analytics flush skipped: ${analyticsErr}`);
            });
            collector = undefined;
          }
          // The analytics flush is always awaited, even if a step below throws.
          try {
            safeOnQuotaReached(client, undefined);
            // Flush pending learn requests before shutdown
            if (config.learning !== false) logger.debug("Flushing pending learn requests on crawl complete");
            await client.flushLearnBatch();
            // Let each learn's result land in runStats before the summary prints.
            await Promise.allSettled([...pendingLearns]);

            // Print run summary
            const duration = ((Date.now() - runStats.startTime) / 1000).toFixed(
              1,
            );
            // This run()'s counts (the counters themselves span every run() call).
            const run = {
              totalRequests: runStats.totalRequests - runBase.totalRequests,
              bypassed: runStats.bypassed - runBase.bypassed,
              dropped: runStats.dropped - runBase.dropped,
              scraped: runStats.scraped - runBase.scraped,
              learned: runStats.learned - runBase.learned,
              recalled: runStats.recalled - runBase.recalled,
              aiSkipped: runStats.aiSkipped - runBase.aiSkipped,
              requestsSkipped: runStats.requestsSkipped - runBase.requestsSkipped,
              lateRecalls: runStats.lateRecalls - runBase.lateRecalls,
            };
            // Bypassed requests opted out of FetchBrain, so they don't dilute the savings rate
            const managedRequests = run.totalRequests - run.bypassed;
            const savingsPercent =
              managedRequests > 0
                ? ((run.aiSkipped / managedRequests) * 100).toFixed(1)
                : "0";

            let changes: { changed: number; drift: DriftItem[]; known: number } = { changed: 0, drift: [], known: 0 };
            try {
              const now = safeChangeStats(client);
              const key = (d: DriftItem) => `${d.label}\u0000${d.field}\u0000${d.kind}`;
              const seen = new Set(changeBase.drift.map(key));
              changes = {
                changed: Math.max(0, now.changed - changeBase.changed) || 0,
                drift: now.drift.filter((d) => !seen.has(key(d))),
                known: Math.max(0, (now.known ?? 0) - (changeBase.known ?? 0)) || 0,
              };
            } catch (diffErr) {
              logger.debug(`Change summary skipped: ${diffErr}`);
            }
            const showChanged = observe || config.changeDetection?.enabled === true || changes.changed > 0;

            if (config.profileOnly === true) {
              logger.info(
                `📋 Profile-only run finished: scraped: ${run.scraped}` +
                  (skipLabels ? `, bypassed: ${run.bypassed}` : "") +
                  `, duration: ${duration}s` +
                  usageWarningsSummary(client),
              );
            } else if (observe) {
              logger.info(
                `👀 Observe run finished: learned: ${run.learned}, scraped: ${run.scraped}, changed: ${changes.changed}` +
                  (skipLabels ? `, bypassed: ${run.bypassed}` : "") +
                  `, duration: ${duration}s` +
                  usageWarningsSummary(client),
              );
              if (changes.known > 0) {
                logger.info(
                  `${changes.known} ${changes.known === 1 ? "page was" : "pages were"} already known — recall (the default) would have skipped ${changes.known === 1 ? "that fetch" : "those fetches"}.`,
                );
              }
            } else logger.info(
              `🧠 Finished! recalled: ${run.recalled}/${managedRequests} ` +
                recallRateNote(safeQuotaState(client), savingsPercent) +
                ", " +
                `requests skipped: ${run.requestsSkipped}, ` +
                `learned: ${run.learned}, scraped: ${run.scraped}` +
                (skipLabels ? `, bypassed: ${run.bypassed}` : "") +
                (run.dropped ? `, dropped: ${run.dropped}` : "") +
                (showChanged ? `, changed: ${changes.changed}` : "") +
                `, duration: ${duration}s` +
                usageWarningsSummary(client),
            );
            // Pages recalled only after their fetch could have skipped it. The tip does
            // not apply with retryOnBlocked (its blocked-check needs the fetch) or with
            // preRecall off.
            if (!observe && run.lateRecalls > 0 && !crawlerAny.retryOnBlocked && config.preRecall !== false) {
              logger.info(
                `${run.lateRecalls} ${run.lateRecalls === 1 ? "page was" : "pages were"} recalled after ${run.lateRecalls === 1 ? "it was" : "they were"} fetched; enqueue them with context.addRequests([...]) to skip the fetch (non-GET requests also need an explicit uniqueKey).`,
              );
            }

            for (const item of changes.drift) {
              try {
                logger.warn(describeDrift(item));
              } catch (warnErr) {
                logger.debug(`Drift warning skipped: ${warnErr}`);
              }
            }

            // Run report (counts + labels only). Bounded wait; never affects the crawl.
            if (config.reportRuns !== false) {
              try {
                const labels = Object.fromEntries(labelStats);
                const flags = await client.reportRun({
                  runId,
                  status,
                  build: config.refreshOnRebuild ? getPlatformBuildId() : undefined,
                  startedAt: runStartedAt,
                  endedAt: new Date().toISOString(),
                  scraped: run.scraped,
                  learned: run.learned,
                  recalled: run.recalled,
                  requestsSkipped: run.requestsSkipped,
                  // recall:false: pages memory already knew were fetched anyway —
                  // the same untapped savings late recalls report.
                  lateRecalls: observe ? changes.known : run.lateRecalls,
                  bypassed: run.bypassed,
                  labels,
                  ...(runErrors.size > 0 ? { errors: Object.fromEntries(runErrors) } : {}),
                  ...(reportClient ? { client: reportClient } : {}),
                  ...(reportAnalytics ? { analytics: reportAnalytics } : {}),
                });
                for (const flag of Array.isArray(flags) ? flags : []) {
                  if (
                    !flag ||
                    (flag.kind !== "failed_pages" && flag.kind !== "empty_pages") ||
                    typeof flag.rate !== "number" ||
                    !Number.isFinite(flag.rate)
                  ) {
                    continue;
                  }
                  const label = clipText(flag.label, 64);
                  logger.warn(
                    flag.kind === "failed_pages"
                      ? `⚠️ ${pct(flag.rate)} of ${label} pages failed`
                      : `⚠️ ${pct(flag.rate)} of ${label} pages pushed no data`,
                  );
                }
              } catch (reportErr) {
                logger.debug(`Run report skipped: ${reportErr}`);
              }
            }
          } finally {
            safeEndRun(client);
            await analyticsStop;
          }
          })().catch((endErr: unknown) => {
            logger.debug(`Run end step skipped: ${endErr}`);
          }));

        // Crawlee's event manager emits these on an Apify abort or migration. No process
        // signal listeners here: adding one would change Node's default exit on SIGTERM.
        const events = crawlerAny.events as
          | { on?: (e: string, fn: () => void) => unknown; off?: (e: string, fn: () => void) => unknown }
          | undefined;
        // The profile flush is not part of finishRun (which runs once): pages handled
        // after an abort-time flush are still sent by the flush at the run's end.
        const flushProfiles = () => (profilesOn ? safeFlushProfiles(client) : Promise.resolve());
        const onAborting = () => {
          void flushProfiles();
          void finishRun("aborted");
        };
        const onMigrating = () => {
          void flushProfiles();
          void finishRun("migrated");
        };
        try {
          events?.on?.("aborting", onAborting);
          events?.on?.("migrating", onMigrating);
        } catch (listenErr) {
          logger.debug(`Run end listeners skipped: ${listenErr}`);
        }
        const stopDatasetCapture = captureOn ? await startDatasetCapture() : undefined;
        let status: RunStatus = "succeeded";
        try {
          const result = await originalRun(...args);
          return result;
        } catch (runErr) {
          status = "failed";
          try {
            collector?.error(analyticsLabel(undefined), runErr);
          } catch (analyticsErr) {
            logger.debug(`Analytics skipped: ${analyticsErr}`);
          }
          throw runErr;
        } finally {
          try {
            events?.off?.("aborting", onAborting);
            events?.off?.("migrating", onMigrating);
          } catch (listenErr) {
            logger.debug(`Run end listeners skipped: ${listenErr}`);
          }
          try {
            stopDatasetCapture?.();
          } catch (captureErr) {
            logger.debug(`captureDatasetPushes: uninstall failed: ${captureErr}`);
          }
          await Promise.all([finishRun(status), flushProfiles()]);
          if (profilesOn) safeProfileRun(client, undefined);
        }
      };
    }

    // Pre-recall at enqueue time (default on). In HttpCrawler/CheerioCrawler the HTTP
    // fetch happens BEFORE the (wrapped) requestHandler runs, so a recall inside the
    // handler is too late to save the fetch. Recalling the batch as it enters the queue
    // lets known requests skip navigation entirely (request.skipNavigation) and removes
    // the per-request recall round-trip for the rest. `run(startRequests)` funnels
    // through addRequests, so wrapping it covers both entry points.
    // Covers array and (async) iterable input to crawler.addRequests()/run(requests)
    // and the context `addRequests()` (which calls it). `enqueueLinks()` feeds the
    // queue another way and passes through un-recalled — enqueue follow-ups with
    // `context.addRequests([...])` to get pre-recall (see README).
    if (!observe && config.preRecall !== false && typeof crawlerAny.addRequests === "function") {
      const originalAddRequests = crawlerAny.addRequests.bind(crawlerAny);
      if (crawlerAny.retryOnBlocked) {
        logger.info(
          "preRecall: this crawler uses retryOnBlocked, whose blocked-check needs a fetched response — known requests will keep their fetch; recalled data still replaces the handler.",
        );
      }
      // Annotate one slice in place: recall it, stash known payloads, mark
      // markers/skipNavigation. Never throws (enqueueing must not fail because of
      // FetchBrain) — on error the slice falls back to handler-time recall.
      const preRecallSlice = async (slice: unknown[], retryOnBlocked: boolean) => {
          try {
            type EnqueuedRequest = {
              url?: string;
              method?: string;
              uniqueKey?: string;
              label?: string;
              skipNavigation?: boolean;
              userData?: Record<string, unknown>;
            };
            // Eligible: has a url, label not bypassed, not already skipNavigation (a
            // request that intentionally skips navigation has its own handler logic —
            // auto-pushing recalled data over it would be wrong), and an identity that
            // is stable between enqueue and execution: for non-GET without an explicit
            // uniqueKey, Crawlee computes an extended key at Request construction, so an
            // enqueue-time recall would query the wrong identity — leave those to the
            // handler-time recall, which sees the computed key.
            const candidateIdx: number[] = [];
            const reserved: string[] = [];
            for (let i = 0; i < slice.length; i++) {
              const r = slice[i] as EnqueuedRequest;
              if (!r || typeof r.url !== "string") continue;
              // Already pre-recalled this run (another handler enqueued it): no second
              // recall. Checked before the marker strip below, so an instance annotated
              // earlier in this run keeps its annotation.
              if (preRecalledKeys.has(stashKey(r as { url: string }))) continue;
              // A marker already in userData is OUR annotation from a previous
              // enqueue/run (Request instances are annotated in place and may be
              // reused) — not user intent. Strip it, and the skipNavigation we set
              // alongside a known marker, so this enqueue re-decides from a fresh
              // recall; if that yields no answer (API down), the safe state is a
              // normal fetch — never a permanently poisoned, forever-dropped request.
              const prior = r.userData?.__fetchBrainResult as { known?: boolean } | undefined;
              if (prior || r.userData?.__fetchBrainCounted) {
                if (prior?.known && r.skipNavigation) r.skipNavigation = false;
                const rest = { ...(r.userData as Record<string, unknown>) };
                delete rest.__fetchBrainResult;
                delete rest.__fetchBrainCounted; // counted in an earlier run, not this one
                r.userData = rest;
              }
              if (r.skipNavigation) continue;
              if (skipLabels && skipLabels.has(r.label || "default")) continue;
              if ((r.method ?? "GET").toUpperCase() !== "GET" && !r.uniqueKey) continue;
              // Reserved before the recall, so concurrent handlers enqueuing the same
              // identity don't both recall it; released below when no answer came.
              const key = stashKey(r as { url: string });
              if (preRecalledKeys.size < MAX_PRE_RECALLED_KEYS) {
                if (preRecalledKeys.has(key)) continue; // a duplicate within this slice
                preRecalledKeys.add(key);
                reserved.push(key);
              }
              candidateIdx.push(i);
            }
            if (candidateIdx.length > 0) {
              const rawRequests = candidateIdx.map((i) =>
                buildRawRequest(slice[i] as Record<string, unknown>),
              );
              let results: Awaited<ReturnType<typeof client.recallBulk>>;
              try {
                results = await client.recallBulk(rawRequests);
              } catch (err) {
                for (const key of reserved) preRecalledKeys.delete(key);
                throw err;
              }
              let known = 0;
              candidateIdx.forEach((reqIdx, j) => {
                const result = results[j];
                // On fallback (API degraded) stash nothing — the handler-time recall
                // path stays as the retry, and a later enqueue may pre-recall it again.
                if (!result || result.fallback) {
                  preRecalledKeys.delete(stashKey(slice[reqIdx] as { url: string }));
                  return;
                }
                const r = slice[reqIdx] as EnqueuedRequest;
                if (result.known && result.data) {
                  // Marker in userData (persisted, tiny); payload in the in-process map.
                  r.userData = { ...r.userData, __fetchBrainResult: { known: true } };
                  stashSet(stashKey(rawRequests[j]), result.data);
                  if (!retryOnBlocked && !shouldRunHandler(config.alwaysRun, r.label)) {
                    r.skipNavigation = true; // Crawlee will never fetch this request
                    known++;
                  }
                } else {
                  r.userData = { ...r.userData, __fetchBrainResult: { known: false } };
                }
              });
              logger.debug(
                `Pre-recalled ${candidateIdx.length} enqueued request(s): ${known} known (fetch skipped)`,
              );
            }
          } catch (err) {
            // Enqueueing must never fail because of FetchBrain — fall back to
            // handler-time recall for this batch.
            logger.debug(`Pre-recall failed, falling back to handler-time recall: ${err}`);
          }
      };

      // Wait (bounded) until the stash has room for another slice, so payloads are
      // not FIFO-evicted before their requests run — an evicted payload costs a
      // second, double-billed recall per request. Bounded because entries for
      // requests Crawlee drops as duplicates never drain; once a wait times out the
      // call stops waiting and degrades to eviction rather than stalling the crawl.
      const waitForStashRoom = async (needed: number, state: { gaveUp: boolean }) => {
        // Before the first request handler runs nothing drains the stash, so a
        // wait could only time out — and Crawlee pulls a look-ahead of requests
        // before run() starts crawling, so waiting here would stall the start.
        if (!crawlStarted) return;
        const deadline = Date.now() + PRE_RECALL_STASH_WAIT_MS;
        // Room by count, and by the bytes actually stashed (not a projection).
        const hasRoom = () =>
          preRecalledData.size + needed <= MAX_STASH_ENTRIES && stashBytes < stashBytesCap;
        while (!state.gaveUp && !hasRoom()) {
          if (Date.now() >= deadline) {
            state.gaveUp = true;
            logger.debug("preRecall: stash still full after waiting; continuing (oldest payloads may be evicted)");
            return;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      };

      // Never mutate caller-owned inputs: a startRequests array reused for a second
      // run (or shared between crawlers) must not carry this run's stash into the
      // next. Strings are normalized, plain option objects shallow-cloned; Crawlee
      // Request instances pass through as-is (cloning would drop their internal
      // state) and are the one case annotated in place.
      const normalizeRequest = (r: unknown): unknown => {
        if (typeof r === "string") return { url: r };
        if (r && typeof r === "object" && Object.getPrototypeOf(r) === Object.prototype) {
          return { ...r };
        }
        return r;
      };
      // Pre-recall a slice, except requests Crawlee will drop for crawl depth
      // (context.addRequests marks children with crawlDepth): recalling them would
      // meter pages that are never crawled.
      const preRecallEligible = async (slice: unknown[], retryOnBlocked: boolean) => {
        const max = (crawlerAny as { maxCrawlDepth?: number }).maxCrawlDepth;
        const eligible =
          max === undefined
            ? slice
            : slice.filter((r) => {
                const depth = (r as { crawlDepth?: unknown } | null)?.crawlDepth;
                return !(typeof depth === "number" && depth > max);
              });
        if (eligible.length > 0) await preRecallSlice(eligible, retryOnBlocked);
      };
      // How long a partly filled slice waits on a slow (async) source before it
      // is recalled and handed to Crawlee anyway.
      const ITERABLE_FLUSH_MS = 50;

      crawlerAny.addRequests = async (requestsIn: unknown, options?: unknown) => {
        const requests = requestsIn;
        const iterable = requestsIn as { [Symbol.iterator]?: unknown; [Symbol.asyncIterator]?: unknown } | null;
        if (
          iterable &&
          typeof iterable === "object" &&
          !Array.isArray(iterable) &&
          (typeof iterable[Symbol.iterator] === "function" || typeof iterable[Symbol.asyncIterator] === "function")
        ) {
          // Crawlee's context.addRequests() hands over a generator. Never drain it
          // up front (it may be long or endless): pull PRE_RECALL_SLICE at a time,
          // pre-recall each slice and feed Crawlee lazily. A source error is
          // thrown inside the generator Crawlee iterates, so it surfaces as it
          // would without FetchBrain.
          const retryOnBlocked = Boolean((crawlerAny as { retryOnBlocked?: boolean }).retryOnBlocked);
          const state = { gaveUp: false };
          let started = false;
          const lazyFromIterable = async function* () {
            started = true;
            const it: AsyncIterator<unknown> =
              typeof iterable![Symbol.asyncIterator] === "function"
                ? (requestsIn as AsyncIterable<unknown>)[Symbol.asyncIterator]()
                : (async function* () {
                    yield* requestsIn as Iterable<unknown>;
                  })();
            let pending: Promise<IteratorResult<unknown>> | null = null;
            let done = false;
            let buffer: unknown[] = [];
            try {
              while (!done) {
                pending ??= it.next();
                let step: IteratorResult<unknown> | "timeout";
                if (buffer.length > 0) {
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  const timeout = new Promise<"timeout">((r) => {
                    timer = setTimeout(() => r("timeout"), ITERABLE_FLUSH_MS);
                  });
                  step = await Promise.race([pending, timeout]);
                  clearTimeout(timer);
                } else {
                  step = await pending;
                }
                if (step !== "timeout") {
                  pending = null;
                  if (step.done) done = true;
                  else buffer.push(normalizeRequest(step.value));
                }
                if (buffer.length >= PRE_RECALL_SLICE || (buffer.length > 0 && (done || step === "timeout"))) {
                  const slice = buffer;
                  buffer = [];
                  await waitForStashRoom(slice.length, state);
                  await preRecallEligible(slice, retryOnBlocked);
                  yield* slice;
                }
              }
            } finally {
              if (!done) void it.return?.(undefined)?.catch?.(() => {});
            }
          };
          try {
            return await originalAddRequests(lazyFromIterable(), options);
          } catch (err) {
            // Crawlee < 3.13.9 rejects iterable input before pulling anything: only
            // then (nothing consumed) hand it the caller's own input unchanged.
            if (started || !isIterableInputRejection(err)) throw err;
            logger.debug("preRecall: this Crawlee version does not accept lazy request lists; passing through");
            return originalAddRequests(requestsIn, options);
          }
        }
        if (!Array.isArray(requests) || requests.length === 0) {
          return originalAddRequests(requests, options);
        }
        // Crawlee's retryOnBlocked check (isRequestBlocked) reads the response
        // contentType, which never exists for a skipNavigation request — combining
        // them would crash every known request before the handler runs. Keep the
        // marker + stash (no second recall, handler still auto-skipped) but let the
        // fetch happen. Read per call: the flag lives on the crawler instance.
        const retryOnBlocked = Boolean(
          (crawlerAny as { retryOnBlocked?: boolean }).retryOnBlocked,
        );
        const batch: unknown[] = requests.map(normalizeRequest);

        if (batch.length <= PRE_RECALL_SLICE) {
          await preRecallEligible(batch, retryOnBlocked);
          return originalAddRequests(batch, options);
        }

        // Large list: hand Crawlee an async iterable and pre-recall slice by slice
        // AS Crawlee pulls requests. Crawlee adds its first batch before returning
        // and the rest in the background (its queue stays unfinished meanwhile), so
        // crawling starts after one slice instead of after the whole list.
        const state = { gaveUp: false };
        let started = false;
        async function* lazilyRecalled() {
          started = true;
          for (let i = 0; i < batch.length; i += PRE_RECALL_SLICE) {
            const slice = batch.slice(i, i + PRE_RECALL_SLICE);
            await waitForStashRoom(slice.length, state);
            await preRecallEligible(slice, retryOnBlocked);
            yield* slice;
          }
        }
        try {
          return await originalAddRequests(lazilyRecalled(), options);
        } catch (err) {
          // Iterable input to addRequests only exists since Crawlee 3.13.9; older
          // versions reject it up front ("requests is not iterable" / an array
          // type check) before pulling a single request. Only in that case — the
          // generator never started, so nothing was recalled or enqueued — retry
          // with a plain array. Any other error is the caller's and is rethrown.
          if (started || !isIterableInputRejection(err)) throw err;
          logger.debug(
            "preRecall: this Crawlee version does not accept lazy request lists; pre-recalling eagerly",
          );
          // The crawl has not started, so nothing drains the stash: waiting for room
          // would only time out. Pre-recall what fits; the rest is recalled at
          // handler time (the same outcome eviction gave before lazy lists existed).
          const eager = batch.slice(0, MAX_STASH_ENTRIES);
          for (let i = 0; i < eager.length && stashBytes < stashBytesCap; i += PRE_RECALL_SLICE) {
            await preRecallEligible(eager.slice(i, i + PRE_RECALL_SLICE), retryOnBlocked);
          }
          return originalAddRequests(batch, options);
        }
      };
    }

    // Attach client for direct access
    return Object.assign(crawler as object, { fetchBrain: client }) as T & {
      fetchBrain: EnhancedClient;
    };
  }
}

/**
 * Create a standalone FetchBrain client without crawler enhancement
 */
export function createFetchBrain(config: FetchBrainConfig): FetchBrain {
  return new FetchBrain(config);
}

/**
 * Dataset interface for pushData wrapper
 */
interface DatasetLike {
  pushData: (
    data: Record<string, unknown> | Record<string, unknown>[],
  ) => Promise<void>;
  open?: (name?: string | null) => Promise<DatasetLike>;
}

/**
 * Learning-aware pushData wrapper
 *
 * Use this instead of Dataset.pushData() so the brain learns from what you push.
 * Works with both static Dataset class and dataset instances.
 *
 * @example
 * ```typescript
 * import { Dataset } from 'crawlee';
 * import { pushData } from '@fetchbrain.com/sdk';
 *
 * // Default dataset:
 * await pushData(data, Dataset);
 *
 * // Named dataset (opens automatically):
 * await pushData(data, Dataset, 'products');
 *
 * // Pre-opened dataset instance:
 * const myDataset = await Dataset.open('products');
 * await pushData(data, myDataset);
 * ```
 */
export async function pushData(
  data: Record<string, unknown> | Record<string, unknown>[],
  dataset: DatasetLike,
  datasetName?: string,
): Promise<void> {
  const ctx = getCurrentContext();

  // Learn if we're in a FetchBrain-enhanced request and the brain doesn't already know
  if (ctx && ctx.learning && !ctx.servedFromMemory && (!ctx.aiKnown || ctx.relearn)) {
    // Collected with the page's other items; the enhanced handler learns them
    // together once it succeeds (see the requestHandler wrapper).
    ctx.items.push(...(Array.isArray(data) ? data : [data]));
  }
  if (ctx && !ctx.servedFromMemory) ctx.pushed.push(...(Array.isArray(data) ? data : [data]));

  const push = async () => {
    // Open named dataset if name provided and dataset has open method
    if (datasetName && dataset.open) {
      const namedDataset = await dataset.open(datasetName);
      await namedDataset.pushData(data);
    } else {
      // Push to dataset directly (default or pre-opened instance)
      await dataset.pushData(data);
    }
  };
  // Collected above: the dataset capture patch must not collect it again.
  if (ctx) await asyncContext.run({ ...ctx, inWrapperPush: true }, push);
  else await push();
  try {
    ctx?.records?.(Array.isArray(data) ? data.length : 1);
  } catch {
    // analytics never affects the push
  }
}

/**
 * Send a custom analytics event (e.g. `capture("price_changed", { delta: 3 })`)
 * from inside an enhanced crawler's request handler. Up to 10 props: strings
 * (≤200 characters), numbers or booleans. Does nothing outside a request handler
 * or when analytics is off, and never throws.
 */
export function capture(name: string, props?: Record<string, unknown>): void {
  try {
    asyncContext.getStore()?.capture?.(name, props);
  } catch {
    // never throws into the caller
  }
}
