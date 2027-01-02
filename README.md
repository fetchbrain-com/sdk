<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="logo/fetchbrain-logo-reversed.svg">
  <img src="logo/fetchbrain-logo-primary.svg" alt="FetchBrain" width="340">
</picture>

**Never pay twice for the same page.**

*Your scraper learns a page once; within your memory depth, later runs recall it — and known pages you add with `crawler.addRequests()` skip the fetch.*

[![CI](https://github.com/fetchbrain-com/sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/fetchbrain-com/sdk/actions/workflows/ci.yml) [![npm version](https://badge.fury.io/js/@fetchbrain.com%2Fsdk.svg)](https://www.npmjs.com/package/@fetchbrain.com/sdk) [![TypeScript](https://img.shields.io/badge/TypeScript-first-3178C6.svg)](https://www.typescriptlang.org/) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Docs](https://docs.fetchbrain.com) · [Examples](./examples) · [Changelog](./CHANGELOG.md)

</div>

---

Every scraping run re-fetches thousands of pages you already scraped last
time — paying for proxies, browsers, retries, and CAPTCHAs to learn things
you already know.

FetchBrain gives your scrapers a **memory**, private to your account. Before each request, a
crawler asks *"do I already know this request?"* — known requests come back
**from memory** (those you add with `crawler.addRequests()` skip the fetch entirely); unknown ones run
normally and are learned. Memory grows run after run, and `ask()` answers
plain-English questions from what you've learned — a data asset that
compounds instead of costs. **Learning is never billed.**

```text
$ node scraper.js                      # first run — the brain learns
INFO  FetchBrain: 🧠 Finished! recalled: 0/3 (0.0%), learned: 3, scraped: 3, duration: 6.4s

$ node scraper.js                      # every run after that
INFO  FetchBrain: 🧠 Finished! recalled: 3/3 (100.0%), learned: 0, scraped: 0, duration: 0.3s
```

### Try it

```ts
// scraper.mjs — run this twice and watch the second run skip the fetch
import { CheerioCrawler } from "crawlee";
import { FetchBrain } from "@fetchbrain.com/sdk";

const crawler = new CheerioCrawler({
  async requestHandler({ request, $, pushData }) {
    await pushData({ url: request.url, title: $("title").text() });
  },
});

FetchBrain.enhance(crawler, { apiKey: process.env.FETCHBRAIN_API_KEY });

await crawler.run(["https://example.com/"]);
// Run 1: your scraper fetches the page and teaches your brain
// Run 2: recalled from memory, no HTTP request to example.com
```

## One line to adopt

FetchBrain wraps your existing [Crawlee](https://crawlee.dev) crawler — no
rewrites, no new framework, no pipeline changes:

```diff
+ import { FetchBrain } from "@fetchbrain.com/sdk";
  import { CheerioCrawler } from "crawlee";

- const crawler = new CheerioCrawler({
+ const crawler = FetchBrain.enhance(new CheerioCrawler({
    requestHandler: async ({ $, pushData }) => {
      await pushData({ title: $("h1").text(), price: $(".price").text() });
    },
- });
+ }), { apiKey: process.env.FETCHBRAIN_API_KEY });

  await crawler.run(urls);
```

That's it. Your handler only runs when there's something new to learn.

## Why FetchBrain

|  | Without | With FetchBrain |
| --- | --- | --- |
| **Repeat requests** | Full fetch, every run | Recalled from memory |
| **Proxy & compute spend** | Pay per fetch, every run | Pay only for what it knows |
| **Blocks & CAPTCHAs** | Every run risks them | Pre-recalled known requests skip the fetch |
| **When the service is down** | — | Your crawl runs normally (circuit breaker, 1.5s timeout) |
| **Testing** | Mock it yourself | `MockFetchBrain` ships in the box |

- **Recall before you fetch** — known requests are answered from memory; when they're recalled at enqueue time, the page is never fetched ([caveats](#recall-at-enqueue-time-prerecall))
- **Any request, not just pages** — HTML, JSON APIs, POSTs with bodies; identity is derived from the full request
- **Auto-learning** — every successful scrape teaches the brain, free
- **Never breaks your crawl** — the circuit breaker degrades gracefully; an outage costs you optimization, not your crawl (one deliberate exception: [expired memory](#recall-at-enqueue-time-prerecall))
- **Built for scale** — request batching and deduping for high-concurrency crawlers
- **Crawlee-native** — CheerioCrawler, PlaywrightCrawler, and friends (browser crawlers — Playwright, Puppeteer — from 0.7.1; earlier versions did not apply FetchBrain to them. `AdaptivePlaywrightCrawler` is not supported yet)
- **Transparent** — see exactly [what leaves your process](#what-leaves-your-process).
- **TypeScript-first** — full types, ESM + CJS; an API key is the only required option

## Who is it for?

FetchBrain pays off wherever a scraper makes the **same expensive request more
than once** — across runs, scheduled jobs, or the users it serves. It won't
speed up a first-ever fetch of a brand-new URL, and it's not for
freshness-critical monitoring where you always need the live value.
Everywhere else, it compounds:

**Data-service teams & aggregators** — each scraper fetches an expensive
request once and recalls it on later runs within your memory depth, so per-run proxy and compute
cost falls as coverage grows — and `ask()` turns what they've collected into
memory you can ask questions of, with no warehouse to run.

**Product teams & AI agents** — apps and browsing agents that re-hit the same
requests get them back straight from memory: known pages you add with
`crawler.addRequests()` skip the fetch, so they cost no proxy traffic. The more often a scraper revisits the same requests, the more
its memory pays off.

**Recurring crawls of stable data** — catalogs, specs, listings, company and
reference data barely change between runs, so recall skips the fetch and each
scheduled run costs less. Keep volatile fields on `memory: "fresh"` so you
never trade accuracy for speed.

**Solo scraper developers** — start free: learning is never billed, and
the requests you've already made come back from memory instead of getting
blocked or throttled. One line to add, one brain that grows with everything
you scrape.

## Quick start

```bash
npm install @fetchbrain.com/sdk
```

```typescript
import { FetchBrain } from "@fetchbrain.com/sdk";
import { CheerioCrawler } from "crawlee";

const crawler = FetchBrain.enhance(
  new CheerioCrawler({
    requestHandler: async ({ $, pushData }) => {
      // Runs only when the brain needs to learn (new request)
      await pushData({
        title: $("h1").text(),
        price: $(".price").text(),
      });
    },
  }),
  {
    apiKey: process.env.FETCHBRAIN_API_KEY,
    memory: "recent", // how far back the brain recalls (see below)
  },
);

await crawler.run(urls);
```

## How it works

```
Your crawler ──▶ FetchBrain ──▶ knows this request? ──▶ YES ──▶ data from memory (pre-recalled requests skip the fetch)
                                      │
                                      └──▶ NO ──▶ your handler runs ──▶ brain learns, free
```

1. **Recall** — before each request (at enqueue time by default), the SDK asks if the brain knows it
2. **Known** — the remembered data is pushed for you and your handler is skipped; requests recalled at enqueue also skip the fetch
3. **Learning** — unknown requests run through your handler as normal, and the result teaches the brain for that scraper's future runs

Memory is always private to your account. Within it, scoping depends on
where the scraper runs ([details](#do-my-scrapers-share-memory)): on Apify
each actor has its own memory; everywhere else, scrapers share one default
memory unless you [name them](#name-your-scraper-scraper).

### Memory depth

How old is too old? You decide, per crawler:

| Depth | Window | Use for |
| --- | --- | --- |
| `fresh` | 1 hour | prices, stock, anything volatile |
| `recent` | 24 hours | **default** — daily crawl cycles |
| `standard` | 7 days | listings, catalogs |
| `deep` | 30 days | slow-changing reference data |

## Brain context in handler

With the default `alwaysRun: false`, known requests skip your handler
entirely. Set `alwaysRun` (see [below](#choosing-which-handlers-run)) and
`context.brain` puts the recall decision in your hands:

```typescript
import { FetchBrain, type FetchBrainContext } from "@fetchbrain.com/sdk";
import { CheerioCrawler } from "crawlee";

const crawler = FetchBrain.enhance(
  new CheerioCrawler({
    requestHandler: async (context) => {
      const { $, pushData } = context;
      // Crawlee's context types don't declare `brain`; FetchBrainContext describes it
      const brain = (context as { brain?: FetchBrainContext }).brain;
      if (brain?.known) {
        // Option 1: push the remembered data and skip scraping
        await brain.use();
        return;
      }
      await pushData({ title: $("h1").text() }); // scrape + learn
    },
  }),
  { apiKey: process.env.FETCHBRAIN_API_KEY, alwaysRun: true },
);
```

Or compare what the brain remembers with what the page says now:

```typescript
requestHandler: async (context) => {
  const { $, pushData } = context;
  const brain = (context as { brain?: FetchBrainContext }).brain;
  const scraped = { title: $("h1").text() };
  if (brain?.known) {
    console.log("Remembered:", brain.data, "Scraped:", scraped);
  }
  await pushData(scraped); // learned only if the request was unknown
},
```

### `context.brain` properties

| Property | Type | Description |
| --- | --- | --- |
| `known` | `boolean` | whether the brain knows this request |
| `data` | `object` | the remembered data (if known) |
| `use()` | `function` | push the remembered data and skip scraping |

## Configuration options

```typescript
interface FetchBrainConfig {
  // Required
  apiKey: string;

  // Optional
  scraper?: string; // Name this scraper so it gets its own memory (or set FETCHBRAIN_SCRAPER_ID)
  baseUrl?: string; // API URL (default: https://api.fetchbrain.com)
  memory?: MemoryDepth; // How far back the brain recalls (default: "recent")
  recall?: boolean; // Recall known pages and skip their fetches; false = fetch and learn everything (default: true)
  learning?: boolean; // Teach the brain from scraped data (default: true)
  alwaysRun?: boolean | string | string[]; // Handlers that still run when a request is known (default: false)
  skipLabels?: string[]; // Labels that bypass FetchBrain entirely (default: none)
  captureDatasetPushes?: boolean; // Learn records pushed by any path, e.g. static Dataset.pushData (default: false)
  datasets?: string[]; // Named datasets also learned with captureDatasetPushes (default: none)
  preRecall?: boolean; // Recall requests in bulk as they're enqueued (default: true)
  onRecalled?: (event: RecalledEvent) => void | Promise<void>; // Per-record hook when recalled data is delivered
  extractForLearning?: (data: unknown) => Record<string, unknown>; // Transform each record before it is learned
  refreshOnRebuild?: boolean; // Scope learn, recall and ask to the current build (*_BUILD_ID env var) (default: false)
  timeout?: number; // Handler-time recall and stats timeout in ms, 1-2147483647 (default: 1500)
  askTimeout?: number; // ask() timeout in ms, 1-2147483647 (default: 60000); a per-call `timeout` wins
  batch?: { maxSize?: number; maxWait?: number }; // Request batching (default: 50 items; waits 50ms for recalls, 1s for learns during crawler.run(), else 50ms)
  circuitBreaker?: {
    failureThreshold?: number; // Failures before the circuit opens (default: 3)
    resetTimeout?: number; // ms before a retry is allowed (default: 30000)
    successThreshold?: number; // Successes to close it again (default: 1)
  };
  changeDetection?: { enabled?: boolean; ignoreFields?: string[] }; // Relearn known alwaysRun pages and report changes (default: off)
  reportRuns?: boolean; // Send the end-of-run report: run id, timestamps, counts per label (default: true)
  profiles?: boolean; // Data health profiles, field names and counts only. Default: pages that are learned; true: every page incl. skipLabels and learning:false; false: none
  contracts?: Record<string, { required?: string[]; minFill?: Record<string, number> }>; // Fields each label must fill (default: none)
  profileOnly?: boolean; // Monitor data health without sending records: no recall, no learning (default: false)
  isError?: (record: Record<string, unknown>) => boolean; // Error records: never learned or profiled, counted per errorKey
  errorKey?: (record: Record<string, unknown>) => string; // Report key for an error record (default: "error")
  learnUrlField?: string; // Accepted but not currently applied
  debug?: boolean; // Enable debug logging (default: false)
  logUrl?: (request: LogUrlRequest) => string | undefined; // How a request appears in SDK log lines (default: its URL)
}
```

### Name your scraper (`scraper`)

Memory is private to your account. Outside Apify, every scraper on the
account shares one default memory unless you name it:

```typescript
FetchBrain.enhance(crawler, { apiKey, scraper: "shop-a" });
// or, with no code change: FETCHBRAIN_SCRAPER_ID=shop-a node crawl.js
```

- A named scraper learns and recalls only its own memory, so `shop-a` and
  `shop-b` never see each other's pages.
- Names use lowercase letters, digits, `.`, `_` and `-`, up to 64 characters,
  and must start with a letter or digit. Uppercase is lowercased. An invalid
  name is ignored with a warning: an invalid `scraper` option falls back to
  `FETCHBRAIN_SCRAPER_ID` if that is valid, otherwise the scraper keeps using
  the default memory.
- A new name starts empty. What you learned before naming stays in the default
  memory, which unnamed scrapers keep using.
- On Apify, memory is already per actor. Setting a name there replaces the
  actor id, so that actor's existing memory goes cold.
- A valid `scraper` option wins over the environment variable; an empty one
  doesn't hide it. SDK 0.3.0 and later
  also forward `FETCHBRAIN_SCRAPER_ID`, but before this release only on a
  best-effort basis: many other `*_ID` variables can push it out of the
  header. Upgrade to guarantee delivery.

### Recall at enqueue time (`preRecall`)

In `HttpCrawler`/`CheerioCrawler`, Crawlee performs the HTTP request *before*
your request handler runs — so a recall inside the handler is too late to
save the fetch. With `preRecall` (on by default), the SDK checks the brain
the moment requests enter the queue: each `crawler.addRequests()` array
becomes a single bulk recall, known requests are enqueued with Crawlee's
`skipNavigation` so they're skipped before they're fetched, and unknown requests carry
their recall result with them so the handler doesn't ask twice. Enqueue in
batches (one `addRequests` call per page of discovered items) to get the
most out of it. If the brain is unreachable, requests are enqueued unchanged
and your crawl proceeds at native speed — same graceful degradation as
everywhere else.

Things to know:

- **Scope** — pre-recall applies to arrays and (async) iterables passed to
  `crawler.addRequests()`, `crawler.run(requests)` and the context
  `addRequests()`. Crawlee's `enqueueLinks()` reaches the queue by another
  path and is not pre-recalled (it still gets handler-time recall, but the
  fetch has already happened). Inside a handler, enqueue follow-ups with
  `addRequests` to keep the benefit:

  ```typescript
  requestHandler: async ({ $, request, addRequests }) => {
    const urls = $("a.product")
      .map((_, a) => new URL($(a).attr("href") ?? "", request.url).href)
      .get();
    await addRequests(urls.map((url) => ({ url, label: "product" })));
  },
  ```
- **Metering** — known recalls are counted at enqueue time, so a known
  request that Crawlee later drops (a queue duplicate, `maxRequestsPerCrawl`)
  may still count as a recall. Requests added with `context.addRequests()`
  beyond `maxCrawlDepth` are not recalled.
- **Snapshot semantics** — the recall result is as of enqueue time. Anything
  learned between enqueue and execution isn't picked up; the request is
  simply scraped and re-learned.
- **Expired memory** — if a request skipped its fetch at enqueue but its
  remembered data genuinely expired before it executed (e.g. across a process
  restart), it fails once without retries and lands in your
  `failedRequestHandler`, so the missing record is visible to your error
  tooling. It will be re-scraped on a future run. (If the data merely couldn't
  be restored because the API was briefly unreachable, the request fails
  retryable and the next attempt restores it.)
- **`retryOnBlocked` crawlers** — Crawlee's blocked-request detection needs a
  fetched response, so on these crawlers known requests keep their fetch;
  recalled data still replaces the handler (no second recall, no re-scrape).

### Reacting to recalled records (`onRecalled`)

When the brain knows a request, your handler is skipped and the remembered
data is pushed for you — which also skips any per-record bookkeeping living
in that handler (metrics, counters, follow-up enqueues). `onRecalled`
runs once per recalled record with `{ url, label, userData, data }` — both
when the handler is auto-skipped and when your own handler calls
`context.brain.use()`:

```typescript
const recalledByLabel = new Map<string, number>();

FetchBrain.enhance(crawler, {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  onRecalled: ({ label = "default" }) => {
    recalledByLabel.set(label, (recalledByLabel.get(label) ?? 0) + 1);
  },
});
```

Hook errors are swallowed (logged at debug) — they never break the crawl.

### Logging and request URLs (`logUrl`)

Per-request lines (recalled, learning, bypassed, used brain data) are logged
at debug level only, so they print only with `debug: true`. At the default
level you see warnings and the end-of-run summary.

A log line that names a request shows its URL. If your URLs are private (an
internal or mobile API endpoint, a token in the query string) or your run log
is visible to others, pass `logUrl` to control what is printed:

```typescript
FetchBrain.enhance(crawler, {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  // receives { url, uniqueKey, label, userData }
  logUrl: ({ label, userData }) => `${label ?? "default"} #${userData.productId}`,
  // or hide it entirely: logUrl: () => undefined
});
```

- Return a string to print it in place of the URL, or `undefined` to print
  the line without one.
- If `logUrl` throws or returns anything other than a non-empty string, the
  URL is left out (never printed raw) and the crawl continues.
- It applies to FetchBrain's log lines and error messages only. Recall and
  learn still send the request to the API (see
  [What leaves your process](#what-leaves-your-process)).

### Choosing which handlers run

Fine-grained routing control with `alwaysRun` — run every handler, none, or
only specific labels when a request is known:

```typescript
FetchBrain.enhance(crawler, {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  alwaysRun: ["listing", "category"],
});
```

For dynamic requests that must always run live and aren't worth remembering
(search results, pagination), use `skipLabels` instead: where `alwaysRun`
still recalls (and can learn), `skipLabels` bypasses FetchBrain entirely —
no recall round-trip, no learn — so those requests run at
native speed:

```typescript
FetchBrain.enhance(crawler, {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  skipLabels: ["search", "pagination"],
});
```

## Ask your brain anything

`ask()` answers from what's been learned — one question, no exact URLs, no
warehouse. From the SDK it uses the same scope as recall (see
[Do my scrapers share memory?](#do-my-scrapers-share-memory)); Ask Your Brain
in the dashboard answers across your whole account:

```typescript
import { FetchBrainClient } from "@fetchbrain.com/sdk";

const client = new FetchBrainClient({ apiKey: process.env.FETCHBRAIN_API_KEY });
const res = await client.ask("blue widgets under $50", { answer: true });

console.log(res.answer);   // synthesized answer
console.log(res.sources);  // scored sources
```

Pick the model that writes the answer with `model` — the default is Gemma 4
26B (`"gemma-4-26b"`, 1 Ask credit, on every plan). Larger models use more
Ask credits per answer — `"llama-3.3-70b"` uses 3 on every plan; `"qwen3.8-27b"`
(3) and `"glm-5.3"` (7) need a paid plan — and `"byok"` answers with your own
linked provider model (configured in the dashboard, billed to your provider,
1 Ask credit). The dashboard's model picker shows each model's credits.

```typescript
const res = await client.ask("blue widgets under $50", {
  answer: true,
  model: "llama-3.3-70b", // or "glm-5.3" / "byok" on paid plans
});
console.log(res.model);    // slug actually used
console.log(res.credits);  // Ask credits this ask used
console.log(res.fallback); // "busy" | "unavailable" when the default answered instead
```

If the model you picked is busy or unavailable, the default model answers
instead and `fallback` says why; you're charged the default's credits.

With `answer: "auto"`, Ask writes an answer only when the question needs one.
A lookup ("price of the blue widget") gets the matching `sources` for 1 credit;
a question that needs a summary, comparison or explanation gets an `answer`.
`mode` says which you got (`"sources"` or `"answer"`). If Ask can't tell, it
answers. The credit limit check counts an auto ask as an answer, and a
`model` your plan doesn't include is refused even when the sources would
have been enough.

```ts
const res = await client.ask("price of the blue widget", { answer: "auto" });
console.log(res.mode);    // "sources" | "answer"
```

With `model: "byok"` (your own linked model), FetchBrain never answers with
its own models. If your provider fails, you get the `sources` without an
`answer`, `fallback: "provider_error"`, and a `code`: `BYOK_KEY_INVALID`
(update your key), `BYOK_PROVIDER_BUSY` (rate-limited) or
`BYOK_PROVIDER_FAILED`. The ask still costs 1 credit. Your question and the
matching sources are sent to your provider under your agreement with them.

### Choose what Ask reads

Each source says how old it is: `version` (1, then +1 each time the page
changed) and `learnedAt` (when it was last learned). Three options narrow
what an ask reads; leave them out to use the scraper's Ask settings from the
dashboard:

```typescript
const res = await client.ask("what changed on the blue widget?", {
  answer: true,
  memory: "recent",  // skip pages last learned over 24h ago ("any" = no limit)
  build: "latest",   // each scraper's newest build only ("all" = every build, or an exact build id)
  versions: "all",   // also read past versions of pages that changed
  skipInvalid: true, // leave out error pages, captchas, walls and empty records
});
console.log(res.skippedOld);     // sources left out by memory or build
console.log(res.skippedInvalid); // sources left out by skipInvalid
for (const s of res.sources) console.log(s.version, s.learnedAt, s.pastVersion ?? false);
```

Past versions are off by default. Turn them on for a key in the dashboard
(API keys, paid plans); from then on, when a page's content changes, its
earlier version is kept for 30 days. `versions: "all"` reads them with one
more query, so an answer can use one more Ask credit. On a key without past
versions, `versions: "all"` comes back `status: "rejected"`.

`skipInvalid` uses the daily data health check (paid plans, when Ask is on
for all of the account's API keys):
pages found to be error pages, captchas, login or cookie walls, or empty
records are left out. Pages not checked yet are kept.

An answer can take tens of seconds, so `ask()` waits up to 60s by default.
Change that for every call with the `askTimeout` option, or for one call
with `timeout` (ms), which wins over `askTimeout`. Both accept 1 to 2147483647 ms
(about 24.8 days); any other value (0, negative, `NaN`, `Infinity`) is ignored and
the default is used:

```typescript
const client = new FetchBrainClient({ apiKey, askTimeout: 30_000 });
const res = await client.ask("blue widgets under $50", { answer: true, timeout: 90_000 });
```

`ask()` has its own circuit breaker: slow or failing asks never pause recall
or learn for your crawl, and a paused recall doesn't stop `ask()`.

Every plan includes a monthly ask allowance (100 free → 60,000 on Scale);
asks never consume your recall quota.

If the API refuses a request — unknown model slug, a premium model without a
paid plan, `"byok"` with no linked provider — the response comes back with
`status: "rejected"` and an `error` explaining why. That's distinct from
`status: "unavailable"`, which means the API itself is degraded or
unreachable.

## What gets learned from a page

- Everything a request's handler pushes is learned **together, once the handler
  succeeds**. A listing page that pushes 20 products is remembered as those 20
  products and recalled as all 20, in order.
- A handler that throws (even after pushing) teaches nothing for that request,
  so a half-parsed page is never remembered; the retry learns it.
- Learning happens in the background: `pushData` never waits for it, and
  `crawler.run()` delivers every pending learn before it resolves. If the API
  falls behind, a handler waits briefly (at most 5s, counted toward Crawlee's
  `requestHandlerTimeoutSecs`) for learns to catch up;
  past that the page is not learned, and the crawl carries on.
- A page's data is learned whole or not at all, up to **50KB** on paid plans and
  **20KB** on the free plan (UTF-8 bytes of its JSON, after `extractForLearning`).
  A page over your plan's limit is not learned and is fetched again on later runs;
  the SDK warns once per run. A listing of many records can pass the limit even
  when each record is small — use `extractForLearning` to keep only the fields
  you need.
- If the API asks the SDK to slow down, queued learns wait (at most 60s) and then
  resume; recall keeps working.
- The run summary's `learned` counts only records from learns the API accepted.

## Learning with `Dataset.pushData`

> **Important:** by default the brain learns only from `context.pushData()` or
> the SDK's `pushData()` wrapper below. Data written with `Dataset.pushData()`
> directly is not learned, so those requests stay unknown on future runs — unless
> you turn on [`captureDatasetPushes`](#capture-any-push-capturedatasetpushes).

If you write with `Dataset.pushData()` instead of `context.pushData()`, use
the wrapper (or `captureDatasetPushes`) so the brain learns from it:

```typescript
import { FetchBrain, pushData } from "@fetchbrain.com/sdk";
import { CheerioCrawler, Dataset } from "crawlee";

const crawler = FetchBrain.enhance(
  new CheerioCrawler({
    requestHandler: async ({ $ }) => {
      const data = { title: $("h1").text() };

      // Learned: the SDK wrapper
      await pushData(data, Dataset);

      // Learned: the wrapper with a named dataset
      await pushData(data, Dataset, "products");

      // Not learned:
      // await Dataset.pushData(data);
    },
  }),
  { apiKey: process.env.FETCHBRAIN_API_KEY },
);
```

### Capture any push (`captureDatasetPushes`)

Large scrapers often write with `Dataset.pushData`, `Actor.pushData` or
`crawler.pushData` everywhere. Instead of changing every call, turn on
`captureDatasetPushes` and the brain learns whatever a request handler writes
to the crawler's dataset, by any path:

```typescript
const crawler = FetchBrain.enhance(new CheerioCrawler({ requestHandler }), {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  captureDatasetPushes: true,
  datasets: ["products"], // optional: named datasets that are learned too
});
```

Learned (inside a request handler, while `crawler.run()` is running):

- `context.pushData()`, the static `Dataset.pushData()`, `Actor.pushData()`
  (apify 3), `crawler.pushData()` and
  `(await Dataset.open()).pushData()` — all write to the crawler's default
  dataset. Each record is learned once, however it was pushed.
- Named datasets listed in `datasets` (matched by name or id when you push), e.g.
  `(await Dataset.open("products")).pushData()` or `context.pushData(data, "products")`.

Not learned (still written to your dataset as usual):

- Named datasets not listed in `datasets`. Without `captureDatasetPushes`,
  `context.pushData(data, "name")` to a named dataset is never learned either.
- Pushes from `failedRequestHandler` or `errorHandler` (a failed request is never
  learned), and pushes outside a request handler, such as after `run()` ends.
- Recalled data you pushed with `context.brain.use()`.
- Pushes from another crawler that did not turn the option on.
- Default-dataset pushes made through a different storage configuration than the
  crawler's (for example a crawler built with its own `Configuration` while you
  call the static `Dataset.pushData`, which uses the global one): the default
  dataset is matched by identity or id, and the two are different datasets.
  Listed `datasets` are matched by name or id, so they are learned whichever
  configuration opened them.

The same rules as `context.pushData` apply: a page's records are learned together
once its handler succeeds. The option never changes what is written to your
dataset, and a FetchBrain error never fails a push. It works by wrapping
Crawlee's `Dataset.prototype.pushData` while `crawler.run()` is running (removed
when the last enhanced run ends). Supported on Crawlee 3 and apify 3; Crawlee 4
is not supported yet. If two copies of `crawlee` are installed, the SDK warns
once at run start: deduplicate them (`npm ls crawlee`).

### Keep error records out (`isError`)

Scrapers often push error rows (a 404 marker, a "not found" record) into the dataset.
Tell FetchBrain which records those are and they are never learned; the run report
counts them per key instead:

```typescript
FetchBrain.enhance(crawler, {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  isError: (record) => record.status === "error",
  errorKey: (record) => String(record.reason), // default: "error"
});
```

A page whose records all match counts as failed in the run report. Keys are cut to 64
characters, and a run keeps up to 49 distinct keys, the rest counted as `"other"`. Your dataset
is never changed. If `isError` throws, the record is treated as not an error.
`errorKey` values are sent to FetchBrain in the run report, so return a category (`"not_found"`,
`"captcha"`), never a sensitive record value such as an email, a name or an id.

## Data health

Every run, the SDK profiles the records your handlers push on pages it learns from (and on known pages
re-scraped with `alwaysRun`): per request label, how
many records there were, and for each field (nested paths to depth 3, arrays as
`items[]`) how many records filled it and its type. **Field names and counts, never
values.** Error records (`isError`) are left out. The profile goes to FetchBrain at
the end of the run, every hour on long runs, and when Crawlee announces an abort or a
migration; FetchBrain merges it into the scraper's daily profile and warns you about
[drift](#change-detection--drift). Turn it off with `profiles: false`.

By default only pages whose records are already sent to FetchBrain are profiled: with
`learning: false`, or for labels in `skipLabels`, nothing is profiled. Set
`profiles: true` to profile those pages too (field names and counts only; skipLabels
pages still get no recall and no learning). `profileOnly` profiles every page it handles,
except `skipLabels` pages unless `profiles: true` is set.

**Contracts** say which fields a label must fill. They are checked on every profile
report once a label has 20 records; a breach is reported with the profile, alerts like
drift. When FetchBrain's reply to a profile report includes a contract finding, the SDK
prints it at that flush (at run end, or the hourly or abort-time report), such as
`⚠️ contract [DETAIL] price: filled 80% (min 95%)`:

```typescript
FetchBrain.enhance(crawler, {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  contracts: {
    DETAIL: {
      required: ["title", "url"], // filled in every record
      minFill: { price: 0.95, "images[]": 0.8 }, // filled in at least this share of records
    },
  },
});
```

**`profileOnly: true`** monitors data health without any record leaving your
infrastructure: no recall, no learning, every handler runs; only profiles, contract
breaches and the [run report](#run-report) are sent. Such a scraper has no learned or
changed counts, no Changes, and nothing to Ask about, since those need records.

```typescript
FetchBrain.enhance(crawler, { apiKey: process.env.FETCHBRAIN_API_KEY, profileOnly: true });
```

Unlabeled records are profiled per record shape. A label keeps up to 100 fields
(contract fields first); a run profiles up to 50 labels. If the account has more active
scrapers than its plan includes, the profile is not stored; the SDK says so once per run
and the crawl carries on.

FetchBrain's limits on profile reports: 20 new labels per scraper per day (each build
counts its labels separately), 60 reports an hour per scraper, and an hourly cap per
account that scales with the plan. Over a limit the report is accepted but not stored,
and the crawl carries on; drift compares fill rates, so a dropped report only thins the
day's sample.

## No Crawlee? No problem

```typescript
import { FetchBrain } from "@fetchbrain.com/sdk";

const brain = new FetchBrain({
  apiKey: process.env.FETCHBRAIN_API_KEY,
  memory: "recent",
});

// Check if the brain knows a URL
const result = await brain.recall({ url: "https://example.com/product/123" });
if (result.known) {
  console.log("Brain knows:", result.data);
} else {
  // Fetch and teach
  const data = await scrapeYourWay("https://example.com/product/123");
  await brain.learn({ url: "https://example.com/product/123", label: "DETAIL" }, data); // free
}

// Before the script exits: send queued learns and the Data health profile.
await brain.flush();
```

Records passed to `learn()` are also [profiled](#data-health); the profile is sent
every hour while the process runs and by `flush()`.

## It will never break your crawl

The circuit breaker is not an afterthought — it's the core design contract:

- **Healthy** → full optimization
- **Slow** → the call times out and your crawl continues without it
- **Down** → after 3 consecutive failures the circuit opens and your scraper runs standalone
- **Recovered** → after 30 seconds the SDK tries again; on success the circuit closes and optimization resumes

Timeouts per call type:

| Call | Timeout |
| --- | --- |
| Recall in the handler (batched) | `timeout` option, default 1.5s |
| Recall at enqueue (`preRecall`, bulk) | 3s per chunk of up to 100 requests |
| Learn (batched, sent in the background) | 5s |
| `ask()` | `askTimeout` option (default 60s), or `timeout` per call |
| `stats()` | `timeout` option, default 1.5s |

A FetchBrain outage costs you *optimization*, not your crawl: SDK calls
degrade gracefully instead of throwing into it. The one deliberate
exception is [expired memory](#recall-at-enqueue-time-prerecall): a request
that skipped its fetch at enqueue and whose remembered data is gone fails
into your `failedRequestHandler` rather than disappearing silently.

### Monthly limits and scraper budgets

Reaching a limit doesn't stop your crawl. When the account's monthly
recall limit is reached, recall pauses and pages are fetched normally; at the
learning limit, learns pause and recall keeps working.
Each new `run()` tries one learn first, so an upgrade or a top-up bought in the
dashboard resumes learning without waiting for the billing period to renew.

One case needs a retry: a request that skipped its fetch at enqueue time
([`preRecall`](#recall-at-enqueue-time-prerecall)) and whose recall is then
refused by a limit or a rate limit is retried with a live fetch. With
`maxRequestRetries: 0`, or on its last retry, there is no retry left, so that
request fails into your `failedRequestHandler`.

**Usage warnings.** When the account reaches 80% of a monthly limit, the SDK
logs one warning per limit per run, and the run summary lists it.
`crawler.fetchBrain.onUsageWarning(listener)` calls `listener` with
`{ limit, percent, resetsAt }` once per limit per run, and
`crawler.fetchBrain.usageWarnings()` returns this run's warnings.

**Scraper budgets.** You can give each named [scraper](#name-your-scraper-scraper)
its own monthly recall, learn and Ask budget in the dashboard. When a scraper
uses up its recall budget, recall pauses for that scraper only (its pages are
fetched live) until the budget resets or the next run, and the run summary says
`(this scraper's recall budget reached)`. A used-up learn budget pauses learns
while recall keeps working. A refused `ask()` returns `status: "rejected"` with
`code: "ASK_CAP_EXCEEDED"`. `crawler.fetchBrain.quotaState()` reports
`recall_budget` or `learn_budget` (`recall_cap` / `learn_cap` for the
account's limits). Other scrapers on the account are not affected.

## Change detection & drift

FetchBrain can tell you when the pages you scrape change, and when your own
scraper quietly stops extracting something.

**What is detected**

- **Changed pages**: a page you re-scrape whose data differs from what the
  brain last learned. Each run summary shows a `changed: N` count.
- **Drift**: a field that used to be filled on most pages of a label and now
  isn't (for example `price` going from 95% filled to 0%), a field that went
  missing, or a field whose type changed. Each finding prints a warning at the
  profile flush that reports it (run end, hourly on long runs, abort or migration), such as
  `drift [DETAIL] price: filled 95% → 0%`. The same warning (label, field and kind) is shown
  once per run; the email and dashboard still reflect it.
- **Unhealthy runs**: a large share of a label's pages pushed no data or
  failed, such as `40% of DETAIL pages pushed no data`.

**Turn on change detection**

Pages the brain already knows are normally recalled, not re-scraped. Change
detection applies to known pages you choose to re-scrape with
[`alwaysRun`](#choosing-which-handlers-run): with it on, their fresh data is
learned again and compared with the previous version.

```ts
FetchBrain.enhance(crawler, {
  apiKey: process.env.FETCHBRAIN_API_KEY,
  alwaysRun: ["DETAIL"],
  changeDetection: {
    enabled: true,
    ignoreFields: ["scrapedAt", "sessionId"], // fields that always differ; not compared
  },
});
```

| Option | Default | Meaning |
| --- | --- | --- |
| `changeDetection.enabled` | `false` | Relearn known `alwaysRun` pages so changes can be detected |
| `changeDetection.ignoreFields` | none | Field names to leave out of the comparison |

**Cost note:** relearning a known `alwaysRun` page counts toward your learn
usage, like any other learn. Pages recalled without running your handler are
never relearned.

**Run report**

<a id="run-report"></a>

When a run finishes, the SDK sends a small report containing exactly: the run
id, how the run ended, start and end timestamps, totals for scraped, learned and recalled pages,
requests skipped, late recalls and bypassed pages, per request label how many
pages were scraped, came back empty or failed, and your build id only when
`refreshOnRebuild` is on. It contains no URLs and no scraped data.

An account can store this many run reports per day (UTC): 200 on Free, 2,500 on
Pro, 10,000 on Business and 20,000 on Scale. Reports past that are not stored;
the crawl, recall and learning are not affected.

| Field | Meaning |
| --- | --- |
| `status` | how the run ended: `succeeded`, `failed` (`run()` threw), `aborted` or `migrated` (see below) |
| `scraped` | pages whose handler ran to completion (unknown pages, and known pages matched by `alwaysRun`) |
| `learned` | records the brain accepted from this run |
| `recalled` | known pages served from memory, whether or not their handler also ran |
| `requestsSkipped` | known pages served from memory **without a fetch**: pre-recalled when they were enqueued, so Crawlee never requested them |
| `lateRecalls` | known pages served from memory **after** they were fetched: the recall happened in your handler, so the request was already spent |
| `bypassed` | pages handled outside FetchBrain because of `skipLabels` |

Every count covers one `run()` call. A request is counted once, after it
succeeded (its handler finished, or its recalled data was pushed), so a retry
never counts it twice and a request that finally fails is not counted. The
per-label counts are the exception: they count every attempt, so failure and
empty rates see each retry. Each `run()` call gets its own run id: on a platform that sets
a run id, the first call uses it as-is and later calls in the same process
(another `run()`, or a second crawler) add `-2`, `-3` and so on.

On the Apify platform an aborted run, or one moved to another server
(a migration), is stopped before `run()` returns. When Crawlee announces it
(its `aborting` / `migrating` events), the SDK sends the report straight away
with status `aborted` or `migrated`, together with any pending learns. A run
killed without that notice, for example when it runs out of memory, sends no
report. Stopping a crawl from your code, or reaching a limit such as
`maxRequestsPerCrawl`, counts as `succeeded`.

Requests skipped is what saves you requests. Late recalls are pages that came
from the queue without a [pre-recall](#recall-at-enqueue-time-prerecall):
links from `enqueueLinks()`, and every known page
on a `retryOnBlocked` crawler, plus non-GET requests without an explicit
`uniqueKey` (pre-recall can't identify them at enqueue time; set one to let it).
Known requests you marked `skipNavigation` yourself count only as `recalled`,
never as late recalls: they were never fetched.
When a run has late recalls, the summary line is followed by a tip such as:

```
3 pages were recalled after they were fetched; enqueue them with context.addRequests([...]) to skip the fetch (non-GET requests also need an explicit uniqueKey).
```

The tip is not shown on `retryOnBlocked` crawlers (their blocked-check needs
the fetch, so those pages can't skip it) or when `preRecall` is `false`. A page counts as "pushed no data" when your handler pushed nothing
through `context.pushData` or the SDK's `pushData` export (pages written
straight to Crawlee's static `Dataset.pushData` are counted that way too, unless
`captureDatasetPushes` is on), and
retries count once per attempt. The report is sent with the same standard
headers as every other call (see [What leaves your process](#what-leaves-your-process)). It is what powers the unhealthy-run warnings above. It is on by
default; set `reportRuns: false` to
turn it off. It is bounded to a few seconds at the end of a run and can never
fail your crawl.

You can browse what changed in the FetchBrain dashboard, or fetch it from
`GET /v1/changes`.

## What leaves your process

Every API call (recall, learn, ask, stats, run report, profile report) sends these headers:

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <your API key>` |
| `X-FB-SDK` | `js` |
| `X-FB-Node` | your Node.js version (e.g. `v20.11.0`) |
| `X-FB-Platform` | your OS platform (e.g. `linux`) |
| `X-FB-Env` | the value of `NODE_ENV`, if set |
| `X-FB-Context` | JSON of environment variables named `*_ID`, plus `NODE_ENV`, `REGION` and `CI` (see below) |
| `X-FB-Crawler` | the crawler class name (e.g. `CheerioCrawler`), while a request is being handled |
| `X-FB-Label` | the request's Crawlee label, while a request is being handled |

`X-FB-Context` carries your platform identifiers; the API uses
`FETCHBRAIN_SCRAPER_ID` (your scraper name, sent first) and otherwise
`APIFY_ACTOR_ID` from it to scope memory per scraper (other `*_ID`
variables do not affect scoping) and `*BUILD_ID` for `refreshOnRebuild`. It includes
every environment variable whose name ends in `_ID`, plus `NODE_ENV`,
`REGION` and `CI`, except names containing `TOKEN`, `SECRET`, `PASSWORD`,
`CREDENTIAL`, `KEY`, `AUTH` or `COOKIE`, values that look like a JWT or a
URL with embedded `user:pass`, and values over 256 characters (2 KB total).
No other environment variables are sent. If you keep something private in
a variable ending in `_ID`, it will be sent.

Recall and learn also send the request itself: the full URL (including
query string), method, `uniqueKey`, label, string POST body, your
`userData` (minus the SDK's own keys), and the request headers **except**
`Authorization`, `Cookie` and `Set-Cookie`. Recall also sends your `memory`
depth; learn also sends the record you pushed (after `extractForLearning`) —
with `captureDatasetPushes` on, that includes records pushed with the static
`Dataset.pushData`, `Actor.pushData`, `crawler.pushData` and listed named datasets.

With `refreshOnRebuild`, recall, learn, the run report and `ask()` also send a build ID: the
value of the first environment variable whose name ends in `BUILD_ID`. This
value is sent as-is — it does **not** go through the name, credential or
length filters `X-FB-Context` uses.

Other headers (for example
`Proxy-Authorization` or `X-API-Key`), `userData` values and POST bodies are
forwarded as-is — keep secrets out of them on requests FetchBrain handles,
or route those requests through `skipLabels`, which sends nothing for them.

`ask()` sends your question and options. At the end of a run the SDK also sends a small
[run report](#run-report): run id, how the run ended, start/end timestamps, scraped/learned/recalled
counts, requests skipped, late recalls and bypassed counts, per-label page counts, with `isError` the count of error
records per `errorKey` (keys cut to 64 characters, at most 50), and a build id only with `refreshOnRebuild`
(`reportRuns: false` turns it off).

The [Data health](#data-health) profile (`POST /v1/profiles`, at run end, hourly on long
runs, and on abort or migration) carries the run id, the build id only with
`refreshOnRebuild`, and per label: the label, the record count, and for each field its
name (path), how many records filled it and its type, plus any contract breaches
(label, field, fill rate, minimum). **Field names and counts, never values.** Field
names can themselves be data when a record is a map keyed by ids, URLs or emails (for
example `{ "sku-1234567": … }`). At every depth, a key is sent as a field name only if it
is 1-64 characters of letters, digits, `_ $ @ . -` and does not look like a URL, an email,
a UUID or an id (6 or more digits in a row); any other key is sent as the placeholder
`<key>`. A nested object with more than 30 keys is not descended into. Keys that pass
this check (for example a short product code) are still sent as field names.
`profiles: false` turns it off.

A profile report that could not be delivered (outage, timeout) is kept and sent again with
the next one. A report the server stored but whose reply never reached the SDK may be
counted twice. Data left undelivered after a failed run-end report goes out only if the
same process runs again (under that later run's id); otherwise it is lost.

## Testing

`MockFetchBrain` ships with the SDK — seed it, run your tests, no network:

```typescript
import { MockFetchBrain } from "@fetchbrain.com/sdk/mock";

const mock = new MockFetchBrain({
  initialMemory: new Map([
    ["https://example.com/product", { title: "Known Product" }],
  ]),
});

// Use in tests
const result = await mock.recall({ url: "https://example.com/product" });
expect(result.known).toBe(true);

// Ask a natural-language question against seeded memory
const answer = await mock.ask("known product");
expect(answer.sources.length).toBeGreaterThan(0);
console.log(answer.sources);
```

`initialMemory` replaces the older `initialKnowledge` option (still
accepted, deprecated), and `getMemorySize()` replaces `getKnowledgeSize()`.
Pass `learnCap: N` to make the mock reject learns after N entries, to test
how your crawl behaves at the monthly learning limit.

If you clone this repository, there's also a local mock **server**
(`npm run mock-server`) for running real crawlers against
`http://localhost:3456` without an API key (set `FB_MOCK_LEARN_CAP=N` to
simulate the learning limit). It isn't included in the npm package.

## Examples

| Example | Shows |
| --- | --- |
| [`basic-cheerio`](./examples/basic-cheerio) | CheerioCrawler + FetchBrain in ~40 lines |
| [`manual-recall`](./examples/manual-recall) | recall/learn without Crawlee |
| [`with-mock`](./examples/with-mock) | unit testing with `MockFetchBrain` |

## FAQ

**Do my scrapers share memory?**
It depends on where they run. Memory is always private to your account.
- **On Apify**, each actor (`APIFY_ACTOR_ID`) has its own memory: recall and
  SDK `ask()` calls from inside an actor only see what that actor learned.
- **Everywhere else**, scrapers share one default memory, so scraper A can
  recall what scraper B learned, unless you name them with `scraper` /
  `FETCHBRAIN_SCRAPER_ID` (see [Name your scraper](#name-your-scraper-scraper)).
- **A named scraper** (anywhere, including Apify) only sees its own memory.
- **Ask Your Brain in the dashboard** (and `ask()` calls with no platform
  context) answers across every page Ask can read in your account.

**What leaves my process?**
Your requests (minus `Authorization`, `Cookie` and `Set-Cookie` headers),
the data you choose to learn, your API key, and a small set of `X-FB-*`
headers including platform identifiers (env vars ending in `_ID`, plus
`NODE_ENV`/`REGION`/`CI`). The full list is in
[What leaves your process](#what-leaves-your-process).

**What does learning cost?**
Nothing. Learning is never billed — you pay only for known recalls.

**What if the data changed since the brain learned it?**
That's what memory depth is for: pick `fresh` (1h) for volatile data, or
set `refreshOnRebuild` to re-learn whenever you ship a new scraper build.

**Can I call `enhance()` twice on the same crawler?**
Don't — each call wraps the crawler again, so recalls and learns run twice.
Enhance a crawler once, right after you create it.

## Contributing

Issues and PRs welcome — see [open issues](https://github.com/fetchbrain-com/sdk/issues).
If FetchBrain saves your crawler time or money, a GitHub star helps other
scraper developers find it.

## License

MIT © [FetchBrain](https://fetchbrain.com)

---

**Need help?** [Open an issue](https://github.com/fetchbrain-com/sdk/issues) · [Read the docs](https://docs.fetchbrain.com)
