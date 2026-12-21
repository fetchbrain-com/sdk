/** FetchBrain class (manual API): recall honors `memory`, learn takes a RawRequest. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FetchBrain } from "../src/enhance";

interface Call {
  path: string;
  body: any;
}

function stubApi() {
  const calls: Call[] = [];
  vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (input: any, init?: RequestInit) => {
    const path = new URL(typeof input === "string" ? input : input.toString()).pathname;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ path, body });
    if (path === "/v1/recall") {
      return new Response(
        JSON.stringify({
          known: body.items.map((i: any) => ({ ref: i.ref, data: { u: i.request.url } })),
          unknown: [],
        }),
        { status: 200 },
      );
    }
    if (path === "/v1/learn") {
      return new Response(JSON.stringify({ learned: body.entries.length, status: "success" }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as any);
  return { calls, recalls: () => calls.filter((c) => c.path === "/v1/recall") };
}

beforeEach(() => vi.restoreAllMocks());
afterEach(() => vi.restoreAllMocks());

describe("FetchBrain.recall", () => {
  it("sends the per-call memory depth", async () => {
    const api = stubApi();
    const brain = new FetchBrain({ apiKey: "fb_test_key" });
    const res = await brain.recall({ url: "https://site/a", memory: "deep" });
    expect(res.known).toBe(true);
    expect(api.recalls()).toHaveLength(1);
    expect(api.recalls()[0].body.memory).toBe("deep");
  });

  it("passes method and uniqueKey through", async () => {
    const api = stubApi();
    const brain = new FetchBrain({ apiKey: "fb_test_key" });
    await brain.recall({ url: "https://site/gql", method: "POST", uniqueKey: "k1" });
    expect(api.recalls()[0].body.items[0].request).toEqual({ url: "https://site/gql", method: "POST", uniqueKey: "k1" });
    expect(api.recalls()[0].body.memory).toBe("recent");
  });

  it("two concurrent recalls with different depths go out as separate bodies", async () => {
    const api = stubApi();
    const brain = new FetchBrain({ apiKey: "fb_test_key" });
    await Promise.all([
      brain.recall({ url: "https://site/a", memory: "deep" }),
      brain.recall({ url: "https://site/b", memory: "fresh" }),
      brain.recall({ url: "https://site/c" }),
    ]);
    const bodies = api.recalls().map((c) => c.body);
    expect(bodies).toHaveLength(3);
    const byUrl = Object.fromEntries(bodies.map((b) => [b.items[0].request.url, b.memory]));
    expect(byUrl).toEqual({ "https://site/a": "deep", "https://site/b": "fresh", "https://site/c": "recent" });
    for (const b of bodies) expect(b.items).toHaveLength(1);
  });
});

describe("FetchBrain.learn", () => {
  it("takes a RawRequest and records, sending one entry", async () => {
    const api = stubApi();
    const brain = new FetchBrain({ apiKey: "fb_test_key" });
    await brain.learn({ url: "https://site/list", uniqueKey: "k", label: "detail" }, [{ a: 1 }, { a: 2 }]);
    const learns = api.calls.filter((c) => c.path === "/v1/learn");
    expect(learns).toHaveLength(1);
    expect(learns[0].body.entries).toHaveLength(1);
    expect(learns[0].body.entries[0].request).toMatchObject({ url: "https://site/list", uniqueKey: "k", label: "detail" });
    expect(learns[0].body.entries[0].data).toEqual([{ a: 1 }, { a: 2 }]);
  });
});
