/**
 * Opt-in dataset capture (`captureDatasetPushes`): records written with the static
 * `Dataset.pushData`, `crawler.pushData` or a listed named dataset are learned like
 * `context.pushData` records — against REAL Crawlee 3 (devDependency) and a local
 * HTTP server. Only the SDK's own API traffic (global fetch) is stubbed.
 *
 * Static `Dataset.pushData` always uses Crawlee's GLOBAL configuration, so these
 * crawlers use it too (a crawler with its own Configuration has a different default
 * dataset than the static helpers). Storage stays in memory and is dropped per test.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration, Dataset, RequestQueue } from "crawlee";
import { FetchBrain, getCurrentContext, pushData as fbPushData } from "../src/enhance";
import { installDatasetCapture } from "../src/capture";
import type { FetchBrainConfig } from "../src/types";

interface RecordedCall {
  path: string;
  body: any;
}

/** URLs the fake API reports as known, with their remembered data. */
const knownUrls = new Map<string, Record<string, unknown>>();

function createFakeApi() {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ path, body });
    if (path === "/v1/recall") {
      const known: { ref: string; data: Record<string, unknown> }[] = [];
      const unknown: string[] = [];
      for (const item of body.items) {
        const data = knownUrls.get(item.request.url);
        if (data) known.push({ ref: item.ref, data });
        else unknown.push(item.ref);
      }
      return new Response(JSON.stringify({ known, unknown }), { status: 200 });
    }
    if (path === "/v1/learn") {
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  /** Every learned record, flattened across learn calls and entries. */
  const learnedItems = (): Record<string, unknown>[] =>
    calls
      .filter((c) => c.path === "/v1/learn")
      .flatMap((c) => c.body.entries)
      .flatMap((e: { data: unknown }) => (Array.isArray(e.data) ? e.data : [e.data]));
  return { calls, fetchImpl, learnedItems };
}

let server: http.Server;
let serverUrl: string;
let seq = 0;
/** A fresh URL per call: the global request queue must never dedupe across tests. */
const url = (path: string) => `${serverUrl}/${path}?n=${++seq}`;

beforeAll(async () => {
  Configuration.getGlobalConfig().set("persistStorage", false);
  server = http.createServer((req, res) => {
    if (req.url?.startsWith("/fail")) {
      res.statusCode = 500;
      res.end("nope");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<html><body><h1>live</h1></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

let api: ReturnType<typeof createFakeApi>;

beforeEach(() => {
  vi.restoreAllMocks();
  api = createFakeApi();
  vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
});

afterEach(async () => {
  vi.restoreAllMocks();
  knownUrls.clear();
  // Fresh default dataset/queue and named datasets for the next test.
  for (const name of [undefined, "other", "products", "never-pushed"]) {
    await (await Dataset.open(name)).drop();
  }
  for (const name of [undefined, "second"]) await (await RequestQueue.open(name)).drop();
});

function enhanced(
  requestHandler: (ctx: any) => Promise<void>,
  config: Partial<FetchBrainConfig> = {},
  extra: Record<string, unknown> = {},
) {
  return FetchBrain.enhance(
    new CheerioCrawler({ requestHandler, maxRequestRetries: 0, ...extra }),
    { apiKey: "fb_test_key", preRecall: false, ...config },
  );
}

async function datasetItems(name?: string) {
  return (await (await Dataset.open(name)).getData()).items;
}

describe("captureDatasetPushes", () => {
  it("learns a static Dataset.pushData record", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async () => {
      await Dataset.pushData({ via: "static" });
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([{ via: "static" }]);
    expect(await datasetItems()).toEqual([{ via: "static" }]);
  });

  it("learns crawler.pushData to the default dataset", { timeout: 30_000 }, async () => {
    const crawler: any = enhanced(async () => {
      await crawler.pushData({ via: "crawler" });
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([{ via: "crawler" }]);
  });

  it("learns a context.pushData record once, not twice", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async ({ pushData }) => {
      await pushData({ via: "context" });
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([{ via: "context" }]);
    expect(await datasetItems()).toEqual([{ via: "context" }]);
  });

  it("learns the SDK pushData() export once, not twice", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async () => {
      await fbPushData({ via: "export" }, Dataset);
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([{ via: "export" }]);
  });

  it("concurrent context and static pushes in one handler are each learned once", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async ({ pushData }) => {
      await Promise.all([pushData({ via: "context" }), Dataset.pushData({ via: "static" })]);
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toHaveLength(2);
    expect(api.learnedItems()).toEqual(expect.arrayContaining([{ via: "context" }, { via: "static" }]));
  });

  it("records every pushed record in the request context (learned or not)", { timeout: 30_000 }, async () => {
    let pushed: unknown[] = [];
    const crawler = enhanced(async ({ pushData }) => {
      await pushData({ via: "context" });
      await Dataset.pushData({ via: "static" });
      await fbPushData({ via: "export" }, Dataset);
      await (await Dataset.open("other")).pushData({ via: "named" });
      pushed = [...getCurrentContext()!.pushed];
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(pushed).toEqual([{ via: "context" }, { via: "static" }, { via: "export" }]);
  });

  it("does not collect recalled data used via brain.use(), nor later pushes", { timeout: 30_000 }, async () => {
    const u = url("known");
    knownUrls.set(u, { via: "memory" });
    let pushed: unknown[] = ["unset"];
    const crawler = enhanced(async ({ brain }) => {
      await brain.use();
      await Dataset.pushData({ via: "static" });
      pushed = [...getCurrentContext()!.pushed];
    }, { captureDatasetPushes: true, alwaysRun: true, changeDetection: { enabled: true } });
    await crawler.run([u]);
    expect(pushed).toEqual([]);
    expect(api.learnedItems()).toEqual([]);
    expect(await datasetItems()).toEqual([{ via: "memory" }, { via: "static" }]);
  });

  it("only captures pushes from the enhanced crawler that opted in", { timeout: 30_000 }, async () => {
    // Both crawlers run at once and write to the same default dataset; only the
    // opted-in crawler's handler pushes are learned.
    const off = enhanced(
      async () => {
        await Dataset.pushData({ via: "off-crawler" });
      },
      {},
      { requestQueue: await RequestQueue.open("second") },
    );
    const on = enhanced(async () => {
      await Dataset.pushData({ via: "on-crawler" });
    }, { captureDatasetPushes: true });
    await Promise.all([on.run([url("a"), url("a")]), off.run([url("b"), url("b")])]);
    expect(api.learnedItems()).toEqual([{ via: "on-crawler" }, { via: "on-crawler" }]);
    expect(await datasetItems()).toHaveLength(4);
  });

  it("does not learn a named dataset not listed in datasets, but stores it", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async () => {
      await (await Dataset.open("other")).pushData({ via: "named" });
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([]);
    expect(await datasetItems("other")).toEqual([{ via: "named" }]);
  });

  it("learns a named dataset listed in datasets", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async () => {
      await (await Dataset.open("products")).pushData({ via: "products" });
      await (await Dataset.open("other")).pushData({ via: "other" });
    }, { captureDatasetPushes: true, datasets: ["products"] });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([{ via: "products" }]);
  });

  it("does not learn pushes from failedRequestHandler", { timeout: 30_000 }, async () => {
    const crawler = enhanced(
      async () => {},
      { captureDatasetPushes: true },
      {
        failedRequestHandler: async () => {
          await Dataset.pushData({ via: "failed" });
        },
      },
    );
    await crawler.run([url("fail")]);
    expect(api.learnedItems()).toEqual([]);
    expect(await datasetItems()).toEqual([{ via: "failed" }]);
  });

  it("does not learn pushes after run() (no request context)", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async () => {}, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    await Dataset.pushData({ via: "after" });
    await crawler.fetchBrain.flushLearnBatch();
    expect(api.learnedItems()).toEqual([]);
    expect(await datasetItems()).toEqual([{ via: "after" }]);
  });

  it("does not learn a static push when the option is off (default)", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async () => {
      await Dataset.pushData({ via: "static" });
    });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([]);
    expect(await datasetItems()).toEqual([{ via: "static" }]);
  });

  it("stores context.pushData(x, name) in that dataset and does not learn it (option off)", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async ({ pushData }) => {
      await pushData({ via: "named-ctx" }, "other");
    });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([]);
    expect(await datasetItems("other")).toEqual([{ via: "named-ctx" }]);
    expect(await datasetItems()).toEqual([]);
  });

  it("stores context.pushData(x, unlisted) in that dataset and does not learn it (option on)", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async ({ pushData }) => {
      await pushData({ via: "named-ctx" }, "other");
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([]);
    expect(await datasetItems("other")).toEqual([{ via: "named-ctx" }]);
    expect(await datasetItems()).toEqual([]);
  });

  it("learns context.pushData(x, listed) once", { timeout: 30_000 }, async () => {
    const crawler = enhanced(async ({ pushData }) => {
      await pushData({ via: "products-ctx" }, "products");
    }, { captureDatasetPushes: true, datasets: ["products"] });
    await crawler.run([url("a")]);
    expect(api.learnedItems()).toEqual([{ via: "products-ctx" }]);
    expect(await datasetItems("products")).toEqual([{ via: "products-ctx" }]);
  });

  it("never opens a listed dataset that is never pushed to", { timeout: 30_000 }, async () => {
    const opened: unknown[] = [];
    const realOpen = Dataset.open.bind(Dataset);
    vi.spyOn(Dataset, "open").mockImplementation(async (idOrName?: any, opts?: any) => {
      opened.push(idOrName);
      return realOpen(idOrName, opts);
    });
    const crawler = enhanced(async () => {
      await Dataset.pushData({ via: "static" });
    }, { captureDatasetPushes: true, datasets: ["never-pushed"] });
    await crawler.run([url("a")]);
    expect(opened).not.toContain("never-pushed");
    expect(api.learnedItems()).toEqual([{ via: "static" }]);
  });

  it("does not learn SDK pushData() export records after brain.use()", { timeout: 30_000 }, async () => {
    const u = url("known");
    knownUrls.set(u, { via: "memory" });
    let collected: unknown[] = ["unset"];
    const crawler = enhanced(async ({ brain }) => {
      await brain.use();
      await fbPushData({ via: "export" }, Dataset);
      collected = [...getCurrentContext()!.items];
    }, { captureDatasetPushes: true, alwaysRun: true, changeDetection: { enabled: true } });
    await crawler.run([u]);
    expect(collected).toEqual([]);
    expect(api.learnedItems()).toEqual([]);
  });

  it("removes the patch when run() throws", { timeout: 30_000 }, async () => {
    const original = Dataset.prototype.pushData;
    const base: any = new CheerioCrawler({ requestHandler: async () => {} });
    let during: unknown;
    // The crawler's own run fails (enhance wraps whatever run() it finds).
    base.run = async () => {
      during = Dataset.prototype.pushData;
      throw new Error("run failed");
    };
    const crawler: any = FetchBrain.enhance(base, { apiKey: "fb_test_key", captureDatasetPushes: true });
    await expect(crawler.run([url("a")])).rejects.toThrow("run failed");
    expect(during).not.toBe(original);
    expect(Dataset.prototype.pushData).toBe(original);
  });

  it("keeps capturing for a second opted-in crawler after the first finishes", { timeout: 30_000 }, async () => {
    const original = Dataset.prototype.pushData;
    let releaseSecond!: () => void;
    const gate = new Promise<void>((r) => (releaseSecond = r));
    const first = enhanced(async () => {
      await Dataset.pushData({ via: "first" });
    }, { captureDatasetPushes: true });
    const second = enhanced(
      async () => {
        await gate; // runs after the first crawler's run() has ended
        await Dataset.pushData({ via: "second" });
      },
      { captureDatasetPushes: true },
      { requestQueue: await RequestQueue.open("second") },
    );
    const secondRun = second.run([url("b")]);
    await first.run([url("a")]);
    expect(Dataset.prototype.pushData).not.toBe(original);
    releaseSecond();
    await secondRun;
    expect(Dataset.prototype.pushData).toBe(original);
    expect(api.learnedItems()).toEqual(expect.arrayContaining([{ via: "first" }, { via: "second" }]));
    expect(api.learnedItems()).toHaveLength(2);
  });

  it("removes the patch once run() ends", { timeout: 30_000 }, async () => {
    const original = Dataset.prototype.pushData;
    let during: unknown;
    const crawler = enhanced(async () => {
      during = Dataset.prototype.pushData;
    }, { captureDatasetPushes: true });
    await crawler.run([url("a")]);
    expect(during).toBeDefined();
    expect(during).not.toBe(original);
    expect(Dataset.prototype.pushData).toBe(original);
  });

  it("leaves the dataset contents identical with the option on and off", { timeout: 60_000 }, async () => {
    const handler = async ({ pushData, request }: any) => {
      await pushData({ via: "context", u: request.url.length });
      await pushData({ via: "context-named" }, "other");
      await Dataset.pushData([{ via: "static-1" }, { via: "static-2" }]);
      await (await Dataset.open("other")).pushData({ via: "named" });
    };
    const runWith = async (on: boolean) => {
      const crawler = enhanced(handler, { captureDatasetPushes: on });
      await crawler.run([url("same")]);
      const out = { main: await datasetItems(), other: await datasetItems("other") };
      for (const name of [undefined, "other"]) await (await Dataset.open(name)).drop();
      return out;
    };
    const off = await runWith(false);
    const on = await runWith(true);
    expect(on).toEqual(off);
    expect(off.main).toHaveLength(3);
    expect(off.other).toEqual([{ via: "context-named" }, { via: "named" }]);
  });
});

describe("installDatasetCapture", () => {
  it("never changes the push and never throws into it when capture logic fails", async () => {
    const calls: unknown[][] = [];
    const self = { id: "x" };
    const proto = {
      pushData(this: unknown, ...args: unknown[]) {
        calls.push([this, ...args]);
        return Promise.resolve("ok");
      },
    };
    const original = proto.pushData;
    const uninstall = installDatasetCapture(proto, () => {
      throw new Error("boom");
    });
    expect(proto.pushData).not.toBe(original);
    const res = await proto.pushData.call(self, { a: 1 }, "extra");
    expect(res).toBe("ok");
    expect(calls).toEqual([[self, { a: 1 }, "extra"]]);
    uninstall();
    expect(proto.pushData).toBe(original);
  });

  it("is reference counted: one patch for two installs, removed by the last uninstall", () => {
    const proto = { pushData: () => Promise.resolve() };
    const original = proto.pushData;
    const u1 = installDatasetCapture(proto, () => false);
    const patched = proto.pushData;
    expect(patched).not.toBe(original);
    const u2 = installDatasetCapture(proto, () => false);
    expect(proto.pushData).toBe(patched);
    u1();
    u1(); // idempotent
    expect(proto.pushData).toBe(patched);
    u2();
    expect(proto.pushData).toBe(original);
  });
});
