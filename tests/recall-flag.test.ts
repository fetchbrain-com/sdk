/**
 * `recall: false` — never recall or skip: every page is fetched, handled and
 * learned (with `observe: true`), independent of `learning`. Real Crawlee, only
 * the SDK's own API traffic is stubbed.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain } from "../src/enhance";

interface RecordedCall {
  path: string;
  body: any;
}

function createFakeApi(opts: { known?: number } = {}) {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ path, body });
    if (path === "/v1/recall") {
      return new Response(
        JSON.stringify({ known: [], unknown: (body.items ?? []).map((i: any) => i.ref) }),
        { status: 200 },
      );
    }
    if (path === "/v1/learn") {
      return new Response(
        JSON.stringify({
          learned: body.entries.length,
          status: "success",
          ...(opts.known !== undefined ? { known: opts.known } : {}),
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  };
  return {
    calls,
    fetchImpl,
    recallCalls: () => calls.filter((c) => c.path === "/v1/recall"),
    learnCalls: () => calls.filter((c) => c.path === "/v1/learn"),
  };
}

function makeCrawler(options: ConstructorParameters<typeof CheerioCrawler>[0]) {
  const config = new Configuration({ persistStorage: false, purgeOnStart: true });
  return new CheerioCrawler(options, config);
}

let server: http.Server;
let serverUrl: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<html><body><h1 id="t">live-${req.url}</h1></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());

const urls = () => [1, 2, 3].map((i) => `${serverUrl}/p/${i}`);

async function runWith(config: Record<string, unknown>, api: ReturnType<typeof createFakeApi>) {
  vi.spyOn(globalThis, "fetch" as any).mockImplementation(api.fetchImpl as any);
  const handler = vi.fn(async ({ pushData, $ }: any) => {
    await pushData({ title: $("#t").text() });
  });
  const crawler = makeCrawler({ requestHandler: handler });
  FetchBrain.enhance(crawler, { apiKey: "fb_test_key", ...config });
  await crawler.run(urls().map((url) => ({ url })));
  return { handler };
}

describe("recall flag", () => {
  it("recall:false makes no recall calls, runs every handler, learns with observe + memory", {
    timeout: 30_000,
  }, async () => {
    const api = createFakeApi();
    const { handler } = await runWith({ recall: false }, api);
    expect(api.recallCalls()).toHaveLength(0);
    expect(handler).toHaveBeenCalledTimes(3);
    const learns = api.learnCalls();
    expect(learns.length).toBeGreaterThan(0);
    for (const l of learns) {
      expect(l.body.observe).toBe(true);
      expect(l.body.memory).toBe("recent");
    }
  });

  it("recall:false + learning:false makes no recall and no learn calls", {
    timeout: 30_000,
  }, async () => {
    const api = createFakeApi();
    const { handler } = await runWith({ recall: false, learning: false }, api);
    expect(api.recallCalls()).toHaveLength(0);
    expect(api.learnCalls()).toHaveLength(0);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("default config still recalls and learns without observe", { timeout: 30_000 }, async () => {
    const api = createFakeApi();
    await runWith({}, api);
    expect(api.recallCalls().length).toBeGreaterThan(0);
    for (const l of api.learnCalls()) {
      expect(l.body.observe).toBeUndefined();
      expect(l.body.memory).toBeUndefined();
    }
  });

  it("recall:false run summary reports known pages from the learn response", {
    timeout: 30_000,
  }, async () => {
    const api = createFakeApi({ known: 3 });
    const lines: string[] = [];
    for (const m of ["log", "info"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
    }
    await runWith({ recall: false }, api);
    expect(lines.join("\n")).toMatch(/3 pages were already known/);
  });
});
