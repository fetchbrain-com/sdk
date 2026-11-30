import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { CheerioCrawler, Configuration } from "crawlee";
import { FetchBrain } from "../src/enhance";
import { FetchBrainClient } from "../src/client";

function srcFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? srcFiles(p) : [p];
  });
}

afterEach(() => vi.restoreAllMocks());

describe("telemetry is gone (replaced by analytics)", () => {
  it("the client has no telemetry methods", () => {
    const client = new FetchBrainClient({ apiKey: "fb_test_1" }) as unknown as Record<string, unknown>;
    expect(client.sendTelemetry).toBeUndefined();
    expect(client.isTelemetryEnabled).toBeUndefined();
    expect(client.getTelemetryConfig).toBeUndefined();
  });

  it("a full crawl makes 0 requests to /v1/telemetry, even if a stale telemetry option is passed", async () => {
    const paths: string[] = [];
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const p = new URL(typeof input === "string" ? input : input.toString()).pathname;
      paths.push(p);
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      if (p === "/v1/recall") {
        return new Response(JSON.stringify({ known: [], unknown: body.items.map((i: any) => i.ref) }), { status: 200 });
      }
      if (p === "/v1/learn") {
        return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as any);

    const server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<html><body><h1>hi</h1></body></html>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    try {
      const crawler = new CheerioCrawler(
        {
          requestHandler: async ({ $, pushData }) => {
            await pushData({ title: $("h1").text() });
          },
        },
        new Configuration({ persistStorage: false, purgeOnStart: true }),
      );
      FetchBrain.enhance(crawler, { apiKey: "fb_test_key", telemetry: { enabled: true } } as any);
      await crawler.run([1, 2, 3].map((n) => `http://127.0.0.1:${port}/p/${n}`));
    } finally {
      await new Promise((r) => server.close(r));
    }
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => p.includes("telemetry"))).toEqual([]);
  }, 30_000);

  it('no file under src/ mentions "telemetry" (case-insensitive)', () => {
    const offenders = srcFiles(path.join(__dirname, "..", "src")).filter((f) =>
      /telemetry/i.test(fs.readFileSync(f, "utf8")) || /telemetry/i.test(path.basename(f)),
    );
    expect(offenders).toEqual([]);
  });
});
