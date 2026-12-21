/**
 * FetchBrain SDK
 *
 * Memory for your scrapers — recall before you fetch, teach what you learn.
 *
 * @example
 * ```typescript
 * import { FetchBrain } from '@fetchbrain.com/sdk';
 * import { CheerioCrawler } from 'crawlee';
 *
 * const crawler = FetchBrain.enhance(new CheerioCrawler({
 *   requestHandler: async ({ $, pushData }) => {
 *     // Runs only when the brain doesn't know this request yet
 *     const data = { title: $('h1').text() };
 *     await pushData(data); // context.pushData — the brain learns from it
 *   },
 * }), {
 *   apiKey: process.env.FETCHBRAIN_API_KEY,
 *   memory: 'recent',      // How far back the brain recalls
 *   learning: true,        // Teach the brain from scraped data
 * });
 *
 * await crawler.run(urls);
 * ```
 */

// Main exports
export {
  FetchBrain,
  createFetchBrain,
  pushData,
  getCurrentContext,
  capture,
} from "./enhance";
export type { FetchBrainContext, CaptureFn, EnhancedClient } from "./enhance";
export { FetchBrainClient } from "./client";
export type { Contracts, ContractBreach, LabelProfile, FieldStat, ProfileReport } from "./profile";

// Supporting modules
export { CircuitBreaker } from "./circuit-breaker";
export { RequestBatcher } from "./batch";
export { createLogger } from "./logger";

// Types
export type {
  FetchBrainConfig,
  AnalyticsConfig,
  MemoryDepth,
  RawRequest,
  RecallRequest,
  RecallResponse,
  RecallResultItem,
  LearnRequest,
  LearnResponse,
  StatsResponse,
  RecallResult,
  RecalledEvent,
  LogUrlRequest,
  AskResponse,
  AskOptions,
  AskSource,
  CircuitState,
  CircuitBreakerConfig,
  BatchConfig,
  Logger,
  LogLevel,
  // Change detection types
  ChangeDetectionConfig,
  ChangeStats,
  DriftItem,
  RunFlag,
  RunReport,
  RunStatus,
  UsageLimit,
  UsageWarning,
  QuotaState,
  QuotaCap,
} from "./types";
