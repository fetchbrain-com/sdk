import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FetchBrainClient } from "../src/client";
import type { AskResponse } from "../src/types";

describe("ask data controls", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const sent = () => {
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/v1/ask"))!;
    return JSON.parse((call[1] as RequestInit).body as string);
  };

  beforeEach(() => {
    fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            sources: [
              { score: 0.9, data: { price: 12 }, version: 2, learnedAt: "2026-12-01T10:00:00.000Z" },
              { score: 0.8, data: { price: 10 }, version: 1, learnedAt: "2026-11-20T10:00:00.000Z", pastVersion: true },
            ],
            status: "ok",
            credits: 2,
            skippedOld: 1,
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("sends memory, build and versions only when given", async () => {
    const client = new FetchBrainClient({ apiKey: "fb_test_x" });
    await client.ask("what changed?", { memory: "recent", build: "latest", versions: "all" });
    expect(sent()).toMatchObject({ memory: "recent", build: "latest", versions: "all" });

    fetchMock.mockClear();
    await client.ask("what changed?");
    const plain = sent();
    expect(plain.memory).toBeUndefined();
    expect(plain.versions).toBeUndefined();
    expect(plain.build).toBeUndefined();
  });

  it("an explicit build wins over the refreshOnRebuild platform build", async () => {
    vi.stubEnv("CUSTOM_BUILD_ID", "b42");
    const client = new FetchBrainClient({ apiKey: "fb_test_x", refreshOnRebuild: true });
    await client.ask("q", { build: "all" });
    expect(sent().build).toBe("all");
  });

  it("returns each source's version, learn time and past-version flag, and skippedOld", async () => {
    const client = new FetchBrainClient({ apiKey: "fb_test_x" });
    const res: AskResponse = await client.ask("what changed?", { versions: "all" });
    expect(res.sources.map((s) => [s.version, s.pastVersion ?? false])).toEqual([[2, false], [1, true]]);
    expect(res.sources[1].learnedAt).toBe("2026-11-20T10:00:00.000Z");
    expect(res.skippedOld).toBe(1);
  });

  it("sends skipInvalid only when given and returns skippedInvalid", async () => {
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ sources: [], status: "ok", credits: 1, skippedInvalid: 2 }), { status: 200 }),
    );
    const client = new FetchBrainClient({ apiKey: "fb_test_x" });
    const res: AskResponse = await client.ask("blue widget", { skipInvalid: true });
    expect(sent().skipInvalid).toBe(true);
    expect(res.skippedInvalid).toBe(2);
    fetchMock.mockClear();
    await client.ask("blue widget");
    expect(sent().skipInvalid).toBeUndefined();
  });
});
