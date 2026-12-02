import { describe, it, expect, vi, afterEach } from "vitest";
import { FetchBrainClient } from "../src/client";
import { MockFetchBrain } from "../src/mock";

describe('ask answer: "auto"', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends answer: "auto" and returns the served mode', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ sources: [{ score: 0.9, data: { price: 12 } }], status: "ok", credits: 1, mode: "sources" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await new FetchBrainClient({ apiKey: "fb_test_x" }).ask("price of the blue widget", { answer: "auto" });
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/v1/ask"))!;
    expect(JSON.parse((call[1] as RequestInit).body as string)).toMatchObject({ answer: "auto" });
    expect(res.mode).toBe("sources");
    expect(res.answer).toBeUndefined();
  });

  it("the mock answers an auto ask and reports mode answer", async () => {
    const mock = new MockFetchBrain();
    await mock.learn({ url: "https://w.test/1" }, { name: "blue widget", price: 12 });
    const res = await mock.ask("blue widget", { answer: "auto" });
    expect(res.mode).toBe("answer");
    expect(typeof res.answer).toBe("string");
  });
});
