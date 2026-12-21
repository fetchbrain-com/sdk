import { describe, it, expect } from "vitest";
import { ProfileAggregator } from "../src/profile";

const mk = (contracts?: any) => new ProfileAggregator({ maxFields: 100, maxDepth: 3, contracts });
const fields = (a: ProfileAggregator, label: string) => a.drain().profiles[label]?.fields;

describe("ProfileAggregator", () => {
  it("flattens nested objects", () => {
    const a = mk();
    a.add("p", [{ price: { amount: 1 } }]);
    const f = fields(a, "p")!;
    expect(Object.keys(f).sort()).toEqual(["price", "price.amount"]);
    expect(f["price"]).toEqual({ filled: 1, type: "object" });
    expect(f["price.amount"]).toEqual({ filled: 1, type: "number" });
  });

  it("stops at depth 3", () => {
    const a = mk();
    a.add("p", [{ a: { b: { c: { d: 1 } } } }]);
    expect(Object.keys(fields(a, "p")!).sort()).toEqual(["a", "a.b", "a.b.c"]);
  });

  it("profiles arrays and their object elements", () => {
    const a = mk();
    a.add("p", [{ images: [{ url: "x" }, {}] }]);
    const p = a.drain().profiles["p"];
    expect(p.total).toBe(1);
    expect(p.fields["images[]"]).toEqual({ filled: 1, type: "array" });
    expect(p.fields["images[].url"]).toEqual({ filled: 1, type: "string" });
  });

  it("counts url fill per element", () => {
    const a = mk();
    a.add("p", [{ images: [{ url: "x" }, {}] }]);
    // the empty element has no url key: 1 filled of 2 elements
    const f = fields(a, "p")!;
    expect(f["images[].url"].filled).toBe(1);
  });

  it("isFilled matches the API: {} filled, empty array/blank string/null not", () => {
    const a = mk();
    a.add("p", [{ o: {}, arr: [], s: "  ", n: null, u: undefined, z: 0, f: false }]);
    const f = fields(a, "p")!;
    expect(f["o"].filled).toBe(1);
    expect(f["arr[]"].filled).toBe(0);
    expect(f["s"].filled).toBe(0);
    expect(f["n"]).toEqual({ filled: 0, type: null });
    expect(f["z"].filled).toBe(1);
    expect(f["f"]).toEqual({ filled: 1, type: "boolean" });
  });

  it("never stores values", () => {
    const a = mk();
    a.add("p", [{ secret: "SENSITIVE-VALUE" }]);
    expect(JSON.stringify(a.drain())).not.toContain("SENSITIVE-VALUE");
  });

  it("does not descend into objects with more than 30 keys", () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < 31; i++) big[`k${i}`] = i;
    const a = mk();
    a.add("p", [{ m: big, ok: { x: 1 } }]);
    const f = fields(a, "p")!;
    expect(f["m"]).toEqual({ filled: 1, type: "object" });
    expect(Object.keys(f).some((k) => k.startsWith("m."))).toBe(false);
    expect(f["ok.x"]).toBeDefined();
  });

  it("majority type, tie goes to the alphabetically smaller", () => {
    const a = mk();
    a.add("p", [{ v: 1 }, { v: "x" }, { v: 2 }]);
    expect(fields(a, "p")!["v"].type).toBe("number");
    const b = mk();
    b.add("p", [{ v: 1 }, { v: "x" }]);
    expect(fields(b, "p")!["v"].type).toBe("number");
  });

  it("keys unlabeled records like the API", () => {
    // API: _nolabel: + sha256("a,b").slice(0, 8)
    const a = mk();
    a.add(undefined, [{ b: 1, a: 2 }]);
    a.add("  ", [{ a: 1, b: 1 }]);
    const r = a.drain().profiles;
    expect(Object.keys(r)).toEqual(["_nolabel:1eb7c54d"]);
    expect(r["_nolabel:1eb7c54d"].total).toBe(2);
  });

  it("normalizes labels: trim and 64-char cap", () => {
    const a = mk();
    a.add("  shop ", [{ a: 1 }]);
    a.add("x".repeat(80), [{ a: 1 }]);
    expect(Object.keys(a.drain().profiles).sort()).toEqual(["shop", "x".repeat(64)]);
  });

  it("skips non-object records", () => {
    const a = mk();
    a.add("p", [null as any, 5 as any, [] as any, { a: 1 }]);
    expect(a.drain().profiles["p"].total).toBe(1);
  });

  it("drain resets state", () => {
    const a = mk();
    expect(a.isEmpty()).toBe(true);
    a.add("p", [{ a: 1 }]);
    expect(a.isEmpty()).toBe(false);
    a.drain();
    expect(a.isEmpty()).toBe(true);
    expect(a.drain()).toEqual({ profiles: {}, breaches: [] });
  });

  it("caps fields, keeping contract fields first", () => {
    const a = new ProfileAggregator({ maxFields: 3, maxDepth: 3, contracts: { p: { required: ["zzz"] } } });
    a.add("p", [{ a: 1, b: 1, c: 1, d: 1, zzz: 1 }]);
    expect(Object.keys(fields(a, "p")!).sort()).toEqual(["a", "b", "zzz"]);
  });
});

describe("contracts", () => {
  const rec = (i: number, extra: object = {}) => ({ title: `t${i}`, ...extra });
  const items = (n: number, f: (i: number) => object) => Array.from({ length: n }, (_, i) => f(i));

  it("required breach when fill < 1", () => {
    const a = mk({ p: { required: ["price"] } });
    a.add("p", items(20, (i) => rec(i, i === 0 ? {} : { price: 1 })));
    expect(a.drain().breaches).toEqual([
      { label: "p", field: "price", kind: "required_missing", fill: 0.95, min: 1 },
    ]);
  });

  it("required field entirely absent has fill 0", () => {
    const a = mk({ p: { required: ["price"] } });
    a.add("p", items(20, rec));
    expect(a.drain().breaches[0]).toMatchObject({ field: "price", fill: 0, kind: "required_missing" });
  });

  it("minFill breach", () => {
    const a = mk({ p: { minFill: { price: 0.9 } } });
    a.add("p", items(20, (i) => rec(i, i < 10 ? { price: 1 } : {})));
    expect(a.drain().breaches).toEqual([
      { label: "p", field: "price", kind: "below_min_fill", fill: 0.5, min: 0.9 },
    ]);
  });

  it("no breach at or above min fill", () => {
    const a = mk({ p: { minFill: { price: 0.5 }, required: ["title"] } });
    a.add("p", items(20, (i) => rec(i, i < 10 ? { price: 1 } : {})));
    expect(a.drain().breaches).toEqual([]);
  });

  it("labels under 20 items produce no breaches; window spans add() calls", () => {
    const a = mk({ p: { required: ["price"] } });
    a.add("p", items(19, rec));
    expect(a.drain().breaches).toEqual([]);
    a.add("p", items(10, rec));
    a.add("p", items(10, rec));
    expect(a.drain().breaches).toHaveLength(1);
  });

  it("only labels with a contract are judged", () => {
    const a = mk({ p: { required: ["price"] } });
    a.add("other", items(25, rec));
    expect(a.drain().breaches).toEqual([]);
  });
});
