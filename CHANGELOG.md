# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.18.2] - 2026-12-22

### Fixed

- With `learning: false` or `profileOnly`, the debug line for a page memory doesn't know says `Running handler [label]` instead of `Learning`, and the end-of-run "Flushing pending learn requests" line is not printed. Nothing was ever learned in these modes; only the wording was wrong.

## [0.18.1] - 2026-12-21

### Fixed

- Field profiles count `NaN` and `±Infinity` as empty, the way they are sent (`null` in JSON), so fill rates and contract checks no longer overstate a field that computed to `NaN`.

## [0.18.0] - 2026-12-21

### Added
- `isError` / `errorKey`: keep error records (404 rows, "not found" markers) out of memory. Records `isError`
  matches are never learned and are counted per `errorKey` (default `"error"`, up to 49 distinct keys per run, the rest counted as `"other"`) in the run report; a page whose
  records all match counts as failed. A throwing `isError` means "not an error".
- `captureDatasetPushes` (default off): learn what a request handler writes to the crawler's dataset by any path —
  the static `Dataset.pushData`, `Actor.pushData` (apify 3), `crawler.pushData`, `Dataset.open()` — not only
  `context.pushData`. Each record is learned once. Pushes from `failedRequestHandler`/`errorHandler` or outside a
  request handler are never learned, and what lands in your dataset never changes. Crawlee 3 / apify 3 only.
- `datasets`: named datasets (matched by name or id at push time) whose pushes are also learned with
  `captureDatasetPushes`.
- Data health profile reports: per label, the record count and per field (nested paths to depth 3, arrays as
  `items[]`) how many records filled it and its type — field names and counts, never values — sent to
  `POST /v1/profiles` at run end, every hour on long runs, and on Crawlee's `aborting` / `migrating` events.
  By default only pages whose records are learned are profiled; `profiles: true` also profiles `learning: false`
  and `skipLabels` pages, `profiles: false` turns it off. `isError` records are left out, and keys that look like data
  (URLs, emails, UUIDs, long digit runs) are sent as `<key>`. Drift warnings print at each profile flush (run end,
  hourly, abort/migrate), each finding once per run. A report that could not be delivered is sent again with the next one; a report the server stored but whose
  reply was lost may be counted twice, and data left undelivered after a failed run-end report goes out only if the
  same process runs again (under that run's id), otherwise it is lost.
- `contracts`: fields each label must fill (`required`, `minFill`), checked on every profile report once a label has
  20 records; breaches are sent with the profile, and a contract finding in FetchBrain's reply is logged at that flush
  as `⚠️ contract [label] field: filled X% (min Y%)`.
- `profileOnly` (default off): monitor data health without sending any record — no recall, no learning, every
  handler runs; only profiles, contract breaches and run reports are sent.
- `FetchBrain.flush()`: sends queued learns and the profile report; call it before a script that uses `learn()` exits.
  Each `flush()` starts a new run id for later profile reports.

### Changed
- Profiles (field fill rates and types) are now built by the SDK and sent once per run (and hourly on long runs),
  instead of being computed from learned records. `alwaysRun` pages re-scraped while known are profiled too.
- **Breaking:** `FetchBrain.learn(request, data)` replaces `learn({ url, data })`, and the old call no longer works.
  The first argument is the request (`url`, optional `method`, `uniqueKey`, `userData`, …), so non-GET requests and
  explicit `uniqueKey`s get their own memory.
- Requests added with `context.addRequests()` and (async) iterables passed to `crawler.addRequests()` /
  `crawler.run(requests)` are pre-recalled at enqueue time, streamed slice by slice. Metering: each pre-recalled
  request counts as a recall lookup when it is enqueued (as the handler-time recall did), including requests Crawlee
  later drops as duplicates. The same request enqueued again in one run (for example from several handlers) is
  pre-recalled once.
- Data health (drift, empty-page run flags) goes quiet without profiles — `profiles: false`, `learning: false` without
  `profiles: true`, or an older SDK — once stored profiles age out (30 days).

### Fixed
- `context.pushData(data, datasetIdOrName)` now writes to the named dataset. Previously, with learning on (the
  default), the SDK's wrapper dropped the dataset argument, so the records landed in the default dataset and were
  learned. Records pushed to a named dataset are not learned unless it is listed in `datasets` with
  `captureDatasetPushes`.
- `FetchBrain.recall` honors its `memory` option.
- Requests added beyond `maxCrawlDepth` are no longer pre-recalled.

## [0.17.0] - 2026-12-21

### Added
- A paused learn is retried once at the start of each `run()`. When the account's learning limit was reached, learning
  stays paused for the rest of a run, but the next run sends one learn first: if the limit was raised (an upgrade or a
  top-up bought in the dashboard) learning resumes at once instead of waiting for the billing period to renew; if it is
  still reached, learning stays paused until the renewal date.

### Changed
- The learning-limit warning now says learning also resumes when you upgrade or buy a top-up in the dashboard.

## [0.16.0] - 2026-12-07

### Added
- Usage warnings at 80%: when the account has used 80% or more of a monthly limit (recalls, recall lookups,
  learns, Ask credits, pages Ask can read), the SDK logs `N% of this month's … used (resets YYYY-MM-DD)` once per
  limit per run, and the run summary lists it (`usage warnings: Ask credits 91%, recalls 85%`).
  `crawler.fetchBrain.onUsageWarning(listener)` is called once per limit per run, and
  `crawler.fetchBrain.usageWarnings()` returns this run's warnings (types `UsageLimit`, `UsageWarning`).
- Scraper budgets: when a scraper's monthly recall or learn budget (set in the dashboard) is reached, the SDK logs
  one warning per run, pauses recall (pages are fetched live) or learning (recall keeps working) for that scraper only,
  and the run summary says `(this scraper's recall budget reached)`. Account limits keep their messages.
- `quotaState()` can return `recall_budget` or `learn_budget`, and `onQuotaReached` listeners can receive them
  (types `QuotaState`, `QuotaCap`).
- A rejected `ask()` carries the API's reason in `code`, e.g. `ASK_CAP_EXCEEDED`.
- A recall the API refused (a limit, a budget or a rate limit) is marked `refused: true` next to `fallback`.
- `StatsResponse` types `aiAddon`, `limits.scraperCap`, `account.scrapers` and `account.scrapersOverPlan`.
- `LearnResponse.rejected`: entries of a learn batch the API refused, by position.

### Changed
- **A page's learned data is limited to 50 KB, measured in UTF-8 bytes (was 100 KB, in characters).** The API
  enforces each plan's limit (20 KB on the free plan). A page over it is not learned, is not counted in the run
  summary's `learned`, and is fetched again on later runs; the SDK warns once per run.
- When the account's learning limit is reached, learning pauses until the billing period renews (the date the API
  sends), not the 1st of the month (UTC); the warning names that date.
- `quotaState()` now returns `QuotaState`, `onQuotaReached` listeners receive `QuotaCap`, and `AskResponse.code`
  accepts any string. Code that switches exhaustively over the old `"recall" | "learn"` union, or annotates a listener
  with it, needs the new cases.
- During `crawler.run()`, learns are batched for up to 1 s (was 50 ms) so each request carries more entries; the end
  of a run still sends pending learns at once. Outside a run (e.g. `brain.learn()` without Crawlee) learns are still
  sent after 50 ms. Recall batching is unchanged.
- Learn refusals other than the learning limit are logged once per run per reason, not once per page. When the API
  rate-limits learning, queued learns wait for its `Retry-After` (at most 60 s) and then resume, instead of being
  dropped; recall keeps working.

### Fixed
- At the end of a run, learns still queued while the API is rate limiting learning are no longer sent (they are not
  learned and those pages are fetched again on later runs), so the run never waits on or bypasses the API's backoff.
- A request whose fetch was skipped at enqueue time is no longer failed when its recall is refused by a limit or a
  rate limit: it is retried with a live fetch (so it needs a request retry left; see the README).

## [0.15.0] - 2026-12-03

### Added
- The run report says how the run ended: `status` is `succeeded`, `failed`, `aborted` or `migrated`
  (also exported as the `RunStatus` type).

### Fixed
- A run aborted or migrated on Apify now sends its run report and pending learns when Crawlee announces
  the abort or migration. Before, the process was stopped before the end of `run()`, so nothing was sent.

## [0.14.0] - 2026-12-02

### Added

- `ask()` option `skipInvalid: true` leaves out sources whose page was found to be an error page, captcha, wall or empty record by the daily data health check (paid plans, when Ask is on for all of the account's API keys); the response adds `skippedInvalid`.

## [0.13.0] - 2026-12-02

### Added
- `ask()` option `answer: "auto"`: Ask writes an answer only when the question needs one.
  Lookups get the matching `sources` for 1 credit; other questions get an `answer`.
- `AskResponse.mode` (`"answer"` | `"sources"`): what an `answer: "auto"` ask returned.
- The mock answers `answer: "auto"` asks and reports `mode: "answer"`.

## [0.12.2] - 2026-12-01

### Changed
- Lower memory use while the FetchBrain API is unreachable: fewer pending reports are held
  until it recovers.

## [0.12.1] - 2026-12-01

### Added
- `ask()` options `memory`, `build` and `versions` (new `AskOptions` type):
  - `memory`: skip sources last learned before a depth; `"any"` = no limit, even over a
    scraper's stored Ask settings.
  - `build`: `"latest"` (each scraper's newest build), `"all"`, or an exact build id. An
    explicit value wins over the `refreshOnRebuild` platform build.
  - `versions: "all"` also reads past versions of pages that changed (keys with past
    versions turned on, paid plans; one more query, so an answer can use one more credit).
- Ask sources (new `AskSource` type) carry `version`, `learnedAt` and `pastVersion`; the
  response carries `skippedOld`.

### Fixed
- Request labels that start with `~` or spaces reach recall, learn, the run report and your
  callbacks exactly as given again. 0.12.0 stripped those leading characters.

## [0.12.0] - 2026-12-01

### Removed
- **Breaking:** the `telemetry` option (and `TelemetryConfig`, `TelemetryData`, `TelemetryRequest`,
  `TelemetryResponse`, `collectTelemetry`, `TelemetryBuffer`, `sendTelemetry`). The SDK no longer
  sends anything to `/v1/telemetry`.

### Added
- `recall` option (default `true`), independent of `learning`. With `recall: false` the SDK
  never recalls or skips: every page is fetched, handled and learned, so change detection,
  drift and run health work with zero risk to the crawl. Learns are sent with
  `observe: true` and your `memory` depth, and the run summary (and the run report's
  `lateRecalls`) shows how many fetches recall would have skipped. Requires the FetchBrain
  API with observe-mode learn support.

## [0.11.0] - 2026-11-30

### Added
- `AskResponse.credits`: the Ask credits an ask used.
- `AskResponse.fallback`: why `model` isn't the one you asked for — `"busy"` or
  `"unavailable"` (the default model answered, at its own credits), or
  `"provider_error"` when your linked model (`model: "byok"`) didn't answer.
- `AskResponse.code` with `fallback: "provider_error"`: `BYOK_KEY_INVALID`,
  `BYOK_PROVIDER_BUSY` or `BYOK_PROVIDER_FAILED`. The `sources` are still returned.

## [0.10.0] - 2026-11-29

### Added
- `askTimeout` option (default 60s) and a per-call `timeout` for `ask()`. The per-call
  value wins over the option.
- `logUrl` option: controls how a request appears in FetchBrain's log lines and error
  messages. Return replacement text, or `undefined` to leave the URL out. If it throws, the
  URL is omitted, never printed raw, and the crawl continues.
- `@fetchbrain.com/sdk/package.json` is now exported, so
  `require("@fetchbrain.com/sdk/package.json")` works.

### Changed
- The docs and the mock now name Gemma 4 26B (`"gemma-4-26b"`) as the default `ask()` answer
  model, matching the API. In answer mode without `model`, `MockFetchBrain` and the mock
  server now report `"gemma-4-26b"` instead of `"llama-3.3-70b"`. `"llama-3.3-70b"` is still
  included on every plan.
- The default `ask()` timeout is now 60s (was a fixed 10s), so answer mode, which can take
  tens of seconds, no longer comes back `unavailable` while the API is still answering.
- Per-request log lines (`Recalled`, `Used brain data`, and `Running handler … with recalled
  data available`) are now logged at debug level, like `Learning` and `Bypassing`. A large
  crawl no longer prints one INFO line per page; the end-of-run summary is unchanged.

### Fixed
- `ask()` has its own circuit breaker. Slow or failing asks no longer pause recall and
  learn for the rest of the crawl, and a paused recall no longer blocks `ask()`. A
  rejected API key still pauses `ask()` too.
- `timeout`, `askTimeout` and the per-call `ask()` `timeout` now accept 1 to 2147483647 ms.
  Any other value (0, negative, `NaN`, `Infinity`) uses the default instead of aborting
  every call after about 1ms.
- When the ask circuit breaker opens, its warning now says it is the Ask breaker and that
  recall and learn are unaffected.
- A crawl can no longer hang on a FetchBrain response whose body never arrives: the
  request timeout now also covers reading the body, and the request falls back.
- Pre-recall of large request lists waits up to 10 s per slice (was 3 s), and one slow
  slice counts as a single failure, so it no longer pauses recall for 30 s at crawl start.
- A learn batch that times out or hits a server error is retried once after a short,
  jittered wait (honoring `Retry-After`) before it counts as a failure.

## [0.9.0] - 2026-11-24

### Added
- The run report and the run summary now separate **requests skipped** (known pages served
  from memory without a fetch, because they were pre-recalled at enqueue) from **late
  recalls** (known pages recalled only after their fetch). The report also carries
  `bypassed` (`skipLabels` pages). New optional `RunReport` fields: `requestsSkipped`,
  `lateRecalls`, `bypassed`.
- When a run has late recalls, the summary prints a one-line tip to enqueue those pages with
  `context.crawler.addRequests([...])` so their fetch is skipped (not shown on
  `retryOnBlocked` crawlers or with `preRecall: false`).
- README: telemetry retention (raw entries deleted after about 30 days and on account
  deletion; per-domain aggregate counts kept, aggregated per domain, not per account).

### Changed
- The run-level `scraped` (and `recalled` for `alwaysRun` pages) now counts each request
  once, after its handler succeeds. It used to count every attempt, so retries inflated it
  and requests that finally failed were included. Per-label counts still count every attempt.

### Fixed
- The "🧠 Finished!" summary now shows this `run()`'s counts; a second `run()` used to print
  totals since the crawler was enhanced.
- A recalled request is counted once, after its data was pushed. A retry after a failed push
  no longer counts it again, and a request that finally fails is not counted.

## [0.8.0] - 2026-11-24

### Added
- Change detection (opt-in, `changeDetection.enabled`): `alwaysRun` pages on known URLs also
  learn, so FetchBrain can tell you which pages changed. `changeDetection.ignoreFields`
  excludes fields (timestamps, counters) from the comparison. Uses learn quota.
- The run summary shows changed / unchanged / first-seen counts and drift warnings (a field
  that stopped being filled, went missing, or changed type).
- End-of-run report: pages scraped, pages that pushed no data, and failed pages per label.
  Sent once per `run()` with a short timeout; a failure never affects your crawl.

### Fixed
- A non-string request label no longer fails the page.

## [0.7.1] - 2026-11-24

### Fixed
- Browser crawlers (PlaywrightCrawler, PuppeteerCrawler) are now enhanced. Crawlee calls
  their handler through `userProvidedRequestHandler`, which earlier versions did not wrap:
  FetchBrain never recalled or learned for them, and a URL already known (e.g. learned by an
  HTTP crawler) could have its navigation skipped while your handler still ran on a blank
  page. Upgrade if you use a browser crawler.
- `AdaptivePlaywrightCrawler` (experimental in Crawlee) is not supported yet: `enhance()` now
  logs a warning and leaves it unmodified instead of wrapping a handler it never calls.

## [0.7.0] - 2026-11-23

### Changed (breaking)
- For a page that pushed several records, `context.brain.data` and `RecalledEvent.data`
  (`onRecalled`) are now an **array** of those records; a single-record page is still a
  plain object. The type is `LearnedData` (object or array). Code that reads fields
  directly, e.g. `brain.data.price`, needs `Array.isArray(brain.data)` first. Older SDKs
  that recall a page a newer SDK learned see the array too.

### Fixed
- Pages that push several records (listings) are now learned as all of their records and
  recalled as all of them, in order. Previously only one record per request survived.
- `pushData` no longer waits for the learn round-trip; learns are sent in the background and
  `run()` still delivers every one before it resolves (no learns lost at shutdown).
- A request whose handler throws after pushing data is no longer learned.
- Default `timeout` raised from 500ms to 1500ms. Measured recall answers are 0.2-0.5s plus
  network, so under concurrency the old value timed out healthy calls and opened the breaker.
- Account-level 4xx answers (e.g. 403 hard cap) no longer open the circuit breaker, so
  learns the API would accept still reach it. 5xx and network errors still open it.
- Seed lists over 500 requests are pre-recalled slice by slice as the crawl runs, so the
  first request starts immediately and large lists (6000+) no longer evict pre-recalled
  answers into a second, double-billed recall.
  On Crawlee older than 3.13.9 (no lazy request lists) the SDK detects this and pre-recalls
  the first 5000 requests up front instead; the rest are recalled when they run.
- A page whose data is over the API's 100KB limit is refused on its own, instead of failing
  its whole batch. The limit covers the page's records together, so the SDK warns the first time
  a page is not learned, and the run summary's `learned` counts only records from learns the
  API accepted.
- Background learns are capped at 3 requests in flight and a 500-entry backlog. When the API
  falls behind, request handlers wait up to 5s for room, so the crawl slows to the API's pace
  instead of growing memory without limit.
- Pre-recalled pages waiting for their requests to run are capped at 256MB (measured as JSON
  length; in-memory size is larger) as well as 5000 pages. Lists of very large pages can still
  use several hundred MB, so size memory-limited actors accordingly. Pre-recall never waits for
  room before the crawl starts, so large lists of big pages no longer stall `run()`.
- A 401 (API key invalid or revoked) pauses FetchBrain calls for 60s at a time, with one
  warning, instead of every request paying a failing round-trip; the crawl continues.
- Plain Node scripts now exit when `crawler.run()` resolves: an internal flush timer kept
  the process alive (Apify actors were unaffected: `Actor.exit()` ends the process).
- Bulk recalls are sent 90 at a time (was 100), which also works on API versions that
  failed a recall with 97+ unknown items, so the SDK and API can deploy in either order.

## [0.6.0] - 2026-11-22

### Added
- `scraper` option (or the `FETCHBRAIN_SCRAPER_ID` env var) names a scraper so it gets
  its own memory; outside Apify, unnamed scrapers keep sharing the account's default
  memory. Names are lowercased; 1-64 of `a-z 0-9 . _ -`, starting with a letter or
  digit. A valid option wins; an empty or invalid option falls back to the env var.
  Invalid names are ignored with a warning, never thrown.

### Changed
- `FETCHBRAIN_SCRAPER_ID` is now validated, normalized and always sent first in the
  context header (0.3.0-0.5.1 forwarded it raw and could drop it when many other
  `*_ID` vars were set). Requires the matching API release.
- On Apify, a scraper name replaces the actor id as the memory scope, so that actor's
  existing memory goes cold.

## [0.5.1] - 2026-11-22

### Fixed
- Hitting the monthly learning limit (or any other learn rejection) no longer trips the
  circuit breaker, so recall keeps working for the rest of the crawl. The SDK pauses
  learning until the 1st (UTC) and logs one warning; learn 429s back off learns only.
  `MockFetchBrain` gains a `learnCap` option (and the mock server `FB_MOCK_LEARN_CAP`).

### Docs
- README telemetry disclosure corrected to match the code: telemetry is pseudonymous
  (sent with your API key), the hostname is sent in plain text, the URL hash is a
  truncated unsalted SHA-256, and every field, sub-flag and default is listed. Added a
  "What leaves your process" section listing every request header and what is forwarded
  with recall/learn (only `Authorization`, `Cookie` and `Set-Cookie` headers are stripped).
- README and docs now state memory scoping accurately: per actor on Apify, shared per API key elsewhere; dashboard Ask spans the whole account.

### Added
- `MockFetchBrain`: `initialMemory` option and `getMemorySize()`. `initialKnowledge` and
  `getKnowledgeSize()` keep working and are marked `@deprecated`.

## [0.3.1] - 2026-08-02

- `refreshOnRebuild` now scopes learn, recall, and ask symmetrically. Previously, a platform
  build id (e.g. on CI) could scope stored memory while recall (and ask) read build-agnostic
  memory, causing permanent unknowns. Default behavior: memory persists across rebuilds.
- If you set `refreshOnRebuild: true`, update to this version — v0.3.0 opt-in
  scoping does not round-trip against the current API.

## [0.3.0] - 2026-07-11

Breaking release: the public API is renamed to one consistent taxonomy.
Use the migration table below to update your code.

### Changed
- `memory` config replaces `intelligence` — depths `fresh`, `recent`,
  `standard`, `deep` (default `recent`).
- `recall()` / `recallBulk()` replace `query()` / `queryBulk()`.
- `context.brain.use()` replaces `context.ai.useAIData()`.
- `stats()` returns `known` and `recallRate`.
- Telemetry is **opt-in** and consistent across all client paths (a stray
  default-on in the direct client is fixed). Enable `telemetry: { enabled:
  true }` to join the anonymized access-intelligence network (proxy
  recommendations, block early-warning); off otherwise.
- Types renamed to match (`MemoryDepth`, `RecallResult`, `Recall*`);
  `confidence` and `AIMemoryDepth` removed.
- HTTP endpoints are now `/v1/recall` and `/v1/ask` (old paths remain as
  deprecated aliases for now). Invalid `memory` values return `400`.
- Legacy per-field `X-FB-*` request headers are replaced by a single
  `X-FB-Context` header — a JSON object containing only platform-identity
  env vars (names ending in `_ID`, plus `NODE_ENV`, `REGION`, `CI`);
  nothing else ever leaves your process. Update any proxy or firewall
  rules that matched the old headers.

### Added
- `client.ask(question, options?)` — ask a natural-language question over
  everything learned; returns scored `sources` and an optional `answer`.
  Also available on `MockFetchBrain`.

### Migration

| Before                                                | After                                    |
| ----------------------------------------------------- | ---------------------------------------- |
| `intelligence: "realtime" \| "high" \| "standard" \| "deep"` | `memory: "fresh" \| "recent" \| "standard" \| "deep"` |
| `client.query()` / `client.queryBulk()`               | `client.recall()` / `client.recallBulk()` |
| `context.ai` / `useAIData()`                          | `context.brain` / `use()`                |
| `AIResult`, `IntelligenceLevel`, `Query*` types       | `RecallResult`, `MemoryDepth`, `Recall*` |
| `result.confidence`, `AIMemoryDepth`                  | removed                                  |
| `stats().recognized` / `recognitionRate`              | `stats().known` / `recallRate`           |
| `userData.fetchBrainKnown`                            | `userData.fetchBrainRecalled`            |
| legacy `X-FB-*` headers                               | `X-FB-Context` (JSON)                    |

## [0.1.0] - 2024-12-03

### Added
- Initial release
- `FetchBrain.enhance()` for CheerioCrawler
- Circuit breaker for graceful degradation
- Request batching for high-concurrency scrapers
- Mock server for local development
- `MockFetchBrain` for unit testing
- TypeScript support with full type definitions
- Examples for basic usage

### Intelligence Levels
- `realtime` - Live AI inference
- `high` - High confidence
- `standard` - Balanced mode
- `deep` - Deep knowledge
