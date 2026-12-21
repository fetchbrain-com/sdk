import { describe, it, expect } from "vitest";
import { ProfileAggregator, type Contracts } from "../src/profile";

const mk = (contracts?: Contracts) => new ProfileAggregator({ maxFields: 100, maxDepth: 3, contracts });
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

  it("counts NaN and Infinity as empty, as JSON sends them (null)", () => {
    const a = mk();
    a.add("p", [{ price: 1 }, { price: NaN }, { price: Infinity }, { price: -Infinity }]);
    expect(fields(a, "p")!["price"]).toEqual({ filled: 1, type: "number" });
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

  it("counts array-child paths once per record", () => {
    const one = (rec: object) => {
      const a = mk();
      a.add("p", [rec as Record<string, unknown>]);
      return a.drain().profiles["p"];
    };
    let p = one({ images: [{ url: "x" }, { url: "y" }] });
    expect([p.total, p.fields["images[].url"].filled]).toEqual([1, 1]);
    p = one({ images: [{ url: "x" }, {}] });
    expect([p.total, p.fields["images[].url"].filled]).toEqual([1, 1]);
    const a = mk();
    a.add("p", [{ images: [{ url: "x" }] }, { images: [{}] }]);
    p = a.drain().profiles["p"];
    expect([p.total, p.fields["images[].url"].filled]).toEqual([2, 1]);
  });

  it("filled never exceeds total over a mixed batch", () => {
    const a = mk();
    a.add("p", [
      { images: [{ url: "x" }, { url: "y" }, { url: "" }], tags: [{ t: 1 }, { t: 2 }] },
      { images: [{}], tags: [] },
      { images: [{ url: "z", n: { q: 1 } }, { n: { q: 2 } }] },
    ]);
    const p = a.drain().profiles["p"];
    for (const f of Object.values(p.fields)) expect(f.filled).toBeLessThanOrEqual(p.total);
  });

  it("accepts number and boolean labels like the API", () => {
    const a = mk();
    a.add(5 as any, [{ a: 1 }]);
    a.add(true as any, [{ a: 1 }]);
    expect(Object.keys(a.drain().profiles).sort()).toEqual(["5", "true"]);
  });

  it("contract labels are exempt from the label cap; drops are logged", () => {
    const logs: string[] = [];
    const a = new ProfileAggregator({ maxFields: 100, maxDepth: 3, contracts: { vip: { required: ["a"] } }, logger: { debug: (m) => logs.push(m) } });
    for (let i = 0; i < 55; i++) a.add(`l${i}`, [{ a: 1 }]);
    a.add("vip", [{ a: 1 }]);
    const labels = Object.keys(a.drain().profiles);
    expect(labels).toContain("vip");
    expect(labels).toHaveLength(51);
    expect(logs.length).toBeGreaterThan(0);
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

  it("contract fill never exceeds 1 with array children", () => {
    // Counted per element, 19 items × 2 urls would read as 38/20 = 1.9 and never breach.
    const a = mk({ p: { minFill: { "images[].url": 1 } } });
    a.add("p", items(19, () => ({ images: [{ url: "a" }, { url: "b" }] })));
    a.add("p", [{ images: [] }]);
    expect(a.drain().breaches[0].fill).toBe(0.95);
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

describe("field names that look like data", () => {
  it("folds URL-, email-, UUID- and digit-keyed map keys into <key>, at every depth; normal names unchanged", () => {
    const a = mk();
    a.add("l", [
      {
        title: "t",
        "https://shop.example/p/1": 1,
        "example.com": 1,
        byEmail: { "jane.doe@example.com": { qty: 1 } },
        byId: { "3f2b8c1e-9a4d-4e2f-8b6a-1c2d3e4f5a6b": 1, "1234567": 2 },
        items: [{ "sku-9876543": 1, price: 2 }],
        ["x".repeat(65)]: 1,
      },
    ]);
    const f = fields(a, "l")!;
    const names = Object.keys(f);
    expect(names).toEqual(
      expect.arrayContaining(["title", "<key>", "byEmail", "byEmail.<key>", "byEmail.<key>.qty", "byId", "byId.<key>", "items[]", "items[].<key>", "items[].price"]),
    );
    const joined = names.join("|");
    for (const raw of ["https", "example.com", "jane", "3f2b8c1e", "1234567", "9876543", "xxxxx"]) {
      expect(joined).not.toContain(raw);
    }
    expect(f["<key>"].filled).toBe(1); // counted once per record however many keys fold into it
  });

  it("unlabeled records are still split by their raw key shape", () => {
    const a = mk();
    a.add(undefined, [{ "id-1234567": 1 }, { "id-7654321": 1 }]);
    const labels = Object.keys(a.drain().profiles);
    expect(labels).toHaveLength(2);
    expect(labels.every((l) => l.startsWith("_nolabel:"))).toBe(true);
  });
});

describe("URL-like keys", () => {
  it("keeps names that merely start with http; folds URLs and www hosts", async () => {
    const { fieldSegment } = await import("../src/profile");
    expect(fieldSegment("httpStatus")).toBe("httpStatus");
    expect(fieldSegment("https_only")).toBe("https_only");
    expect(fieldSegment("https://x.y/z")).toBe("<key>");
    expect(fieldSegment("www.a.com")).toBe("<key>");
    expect(fieldSegment("shop.example.com")).toBe("<key>");
    for (const k of ["my_site.com", "john_smith.io", "a$b.com", "foo_bar.example.com", "page.html", "index.php"]) {
      expect(fieldSegment(k)).toBe("<key>");
    }
    expect(fieldSegment("price_amount")).toBe("price_amount");
  });
});


describe("contract sanitizing at construction", () => {
  it("drops non-finite or out-of-[0,1] minFill values and non-string/empty required entries, with one warning, never throwing", () => {
    const warns: string[] = [];
    const contracts = {
      p: {
        required: ["sku", "", 42, null, "title"],
        minFill: { price: 0.9, pct: 90, neg: -0.1, nan: Number.NaN, inf: Number.POSITIVE_INFINITY, str: "0.5", ok0: 0, ok1: 1 },
      },
      q: { required: "sku", minFill: [0.5] },
      r: null,
    } as unknown as Contracts;
    let a!: ProfileAggregator;
    expect(() => {
      a = new ProfileAggregator({
        maxFields: 100, maxDepth: 3, contracts,
        logger: { debug: () => {}, warn: (m: string) => warns.push(m) },
      });
    }).not.toThrow();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/contract/i);
    // 20 items with nothing filled: only the kept rules breach.
    a.add("p", Array.from({ length: 20 }, () => ({ other: 1 })));
    const { breaches } = a.drain();
    expect(breaches.map((b) => `${b.kind}:${b.field}`).sort()).toEqual([
      "below_min_fill:ok1", "below_min_fill:price", "required_missing:sku", "required_missing:title",
    ]);
  });

  it("valid contracts log nothing", () => {
    const warns: string[] = [];
    new ProfileAggregator({
      maxFields: 100, maxDepth: 3, contracts: { p: { required: ["a"], minFill: { b: 0.5 } } },
      logger: { debug: () => {}, warn: (m: string) => warns.push(m) },
    });
    expect(warns).toEqual([]);
  });
});
