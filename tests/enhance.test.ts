import { describe, it, expect, vi, beforeEach } from "vitest";
import { FetchBrain, pushData, getCurrentContext } from "../src/enhance";
import type { FetchBrainConfig, RecallResult, LearnResponse } from "../src/types";

// Mock the client module
vi.mock("../src/client", () => {
  const mockQuery = vi.fn();
  const mockLearn = vi.fn();
  const mockStats = vi.fn();

  return {
    FetchBrainClient: vi.fn().mockImplementation(() => ({
      recall: mockQuery,
      learn: mockLearn,
      waitForLearnRoom: vi.fn().mockResolvedValue(true),
      stats: mockStats,
      getConfig: () => ({}),
    })),
    setScrapeContext: vi.fn(),
    clearScrapeContext: vi.fn(),
    // Export mocks for test access
    __mockQuery: mockQuery,
    __mockLearn: mockLearn,
    __mockStats: mockStats,
  };
});

// Get mock functions for assertions
import { __mockQuery, __mockLearn, __mockStats } from "../src/client";

// Create a mock Crawlee crawler
function createMockCrawler() {
  const handler = vi.fn();
  return {
    requestHandler: handler,
    run: vi.fn().mockResolvedValue({ requestsFinished: 1 }),
    constructor: { name: "MockCrawler" },
    _handler: handler, // For test access
  };
}

const testConfig: FetchBrainConfig = {
  apiKey: "test-api-key",
  debug: false,
  learning: true,
};

describe("FetchBrain", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("constructor", () => {
    it("should create FetchBrain instance", () => {
      const fb = new FetchBrain(testConfig);
      expect(fb).toBeInstanceOf(FetchBrain);
    });
  });

  describe("recall", () => {
    it("should recall AI knowledge for a URL", async () => {
      const mockResult: RecallResult = {
        known: true,
        data: { title: "Test" },
      };
      (__mockQuery as any).mockResolvedValueOnce(mockResult);

      const fb = new FetchBrain(testConfig);
      const result = await fb.recall({ url: "https://example.com/test" });

      expect(result.known).toBe(true);
      expect(result.data).toEqual({ title: "Test" });
      expect(result).not.toHaveProperty("confidence");
    });

    it("should return unknown for new URLs", async () => {
      (__mockQuery as any).mockResolvedValueOnce({ known: false });

      const fb = new FetchBrain(testConfig);
      const result = await fb.recall({ url: "https://example.com/new" });

      expect(result.known).toBe(false);
      expect(result.data).toBeUndefined();
    });
  });

  describe("learn", () => {
    it("should teach AI new data", async () => {
      const mockResponse: LearnResponse = { learned: 1, status: "success" };
      (__mockLearn as any).mockResolvedValueOnce(mockResponse);

      const fb = new FetchBrain(testConfig);
      const result = await fb.learn({
        url: "https://example.com/new",
        data: { title: "New Product" },
      });

      expect(result.status).toBe("success");
      expect(result.learned).toBe(1);
    });
  });

  describe("stats", () => {
    it("should return usage statistics", async () => {
      (__mockStats as any).mockResolvedValueOnce({
        queries: 100,
        known: 80,
        recallRate: 0.8,
        learned: 20,
        period: "day",
      });

      const fb = new FetchBrain(testConfig);
      const stats = await fb.stats();

      expect(stats?.queries).toBe(100);
      expect(stats?.recallRate).toBe(0.8);
    });
  });
});

describe("FetchBrain.enhance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("enhancement", () => {
    it("should return enhanced crawler with fetchBrain property", () => {
      const crawler = createMockCrawler();
      const enhanced = FetchBrain.enhance(crawler, testConfig);

      expect(enhanced).toBe(crawler);
      expect(enhanced.fetchBrain).toBeDefined();
    });

    it("should preserve original crawler properties", () => {
      const crawler = createMockCrawler();
      crawler.customProp = "test";

      const enhanced = FetchBrain.enhance(crawler, testConfig);

      expect((enhanced as any).customProp).toBe("test");
    });

    it("should handle crawler without request handler gracefully", () => {
      const crawler = { run: vi.fn() };
      const enhanced = FetchBrain.enhance(crawler, testConfig);

      expect(enhanced.fetchBrain).toBeDefined();
    });
  });

  describe("AI query before request", () => {
    it("should query AI before running handler", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });

      const crawler = createMockCrawler();
      const enhanced = FetchBrain.enhance(crawler, testConfig);

      const context = {
        request: { url: "https://example.com/test" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      expect((__mockQuery as any).mock.calls[0][0]).toMatchObject({ url: "https://example.com/test" });
    });

    it("should use uniqueKey for query when provided", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });

      const crawler = createMockCrawler();
      const enhanced = FetchBrain.enhance(crawler, testConfig);

      const context = {
        request: {
          url: "https://api.example.com/graphql",
          uniqueKey: "search:nike:page:1",
        },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      expect((__mockQuery as any).mock.calls[0][0]).toMatchObject({ url: "https://api.example.com/graphql", uniqueKey: "search:nike:page:1" });
    });

    it("bypasses FetchBrain for skipLabels — no recall, no learn, no brain context, data still flows", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });
      const mockDataset = { pushData: vi.fn() };
      // Handler exercises BOTH learn paths: the context.pushData interception and the
      // standalone AsyncLocalStorage-based pushData export — neither may learn.
      const handlerFn = vi.fn(async (ctx) => {
        expect(ctx.brain).toBeUndefined();
        await ctx.pushData({ title: "Search Results" });
        await pushData({ title: "Standalone" }, mockDataset);
      });
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };
      const enhanced = FetchBrain.enhance(crawler, { ...testConfig, skipLabels: ["SEARCH"] });

      const contextPushData = vi.fn();
      await (enhanced as any).requestHandler({
        request: { url: "https://api.example.com/search", label: "SEARCH" },
        pushData: contextPushData,
      });

      expect(handlerFn).toHaveBeenCalledTimes(1);
      expect(__mockQuery).not.toHaveBeenCalled();
      expect(__mockLearn).not.toHaveBeenCalled();
      // Handler ran untouched — data reached both destinations
      expect(contextPushData).toHaveBeenCalledWith({ title: "Search Results" });
      expect(mockDataset.pushData).toHaveBeenCalledWith({ title: "Standalone" });
    });

    it("bypasses unlabeled requests when skipLabels includes 'default'", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });
      const crawler = createMockCrawler();
      const enhanced = FetchBrain.enhance(crawler, { ...testConfig, skipLabels: ["default"] });

      await (enhanced as any).requestHandler({
        request: { url: "https://api.example.com/unlabeled" },
        pushData: vi.fn(),
      });

      expect(crawler._handler).toHaveBeenCalledTimes(1);
      expect(__mockQuery).not.toHaveBeenCalled();
    });

    it("skipLabels wins when a label is also in alwaysRun", async () => {
      (__mockQuery as any).mockResolvedValue({ known: true, data: { title: "Known" } });
      const crawler = createMockCrawler();
      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: ["SEARCH"],
        skipLabels: ["SEARCH"],
      });

      await (enhanced as any).requestHandler({
        request: { url: "https://api.example.com/search", label: "SEARCH" },
        pushData: vi.fn(),
      });

      // Bypassed, not recalled-then-run
      expect(crawler._handler).toHaveBeenCalledTimes(1);
      expect(__mockQuery).not.toHaveBeenCalled();
    });

    it("still recalls for labels not in skipLabels", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });
      const enhanced = FetchBrain.enhance(createMockCrawler(), { ...testConfig, skipLabels: ["SEARCH"] });

      await (enhanced as any).requestHandler({
        request: { url: "https://api.example.com/product/1", label: "PRODUCT" },
        pushData: vi.fn(),
      });

      expect(__mockQuery).toHaveBeenCalledTimes(1);
    });

    it("should skip handler when AI knows and alwaysRun is false", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "Known Product" },
        confidence: 0.95,
      });

      const handlerFn = vi.fn();
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: false,
      });

      const pushData = vi.fn();
      const context = {
        request: { url: "https://example.com/known" },
        pushData,
      };

      await enhanced.requestHandler(context);

      // Handler should NOT be called
      expect(handlerFn).not.toHaveBeenCalled();
      // AI data should be pushed
      expect(pushData).toHaveBeenCalledWith({ title: "Known Product" });
    });

    it("should run handler when AI knows but alwaysRun is true", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "Known Product" },
        confidence: 0.95,
      });

      const handlerFn = vi.fn();
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: true,
      });

      const context = {
        request: { url: "https://example.com/known" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      // Handler should be called even though AI knows
      expect(handlerFn).toHaveBeenCalled();
    });
  });

  describe("alwaysRun with labels", () => {
    it("should run handler when label matches alwaysRun string", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "Known" },
        confidence: 0.9,
      });

      const handlerFn = vi.fn();
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: "listing",
      });

      const context = {
        request: { url: "https://example.com/page", label: "listing" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      expect(handlerFn).toHaveBeenCalled();
    });

    it("should skip handler when label does not match alwaysRun string", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "Known" },
        confidence: 0.9,
      });

      const handlerFn = vi.fn();
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: "listing",
      });

      const context = {
        request: { url: "https://example.com/page", label: "detail" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      expect(handlerFn).not.toHaveBeenCalled();
    });

    it("should handle alwaysRun as array of labels", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "Known" },
        confidence: 0.9,
      });

      const handlerFn = vi.fn();
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: ["listing", "category"],
      });

      const context1 = {
        request: { url: "https://example.com/1", label: "listing" },
        pushData: vi.fn(),
      };
      const context2 = {
        request: { url: "https://example.com/2", label: "category" },
        pushData: vi.fn(),
      };
      const context3 = {
        request: { url: "https://example.com/3", label: "detail" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context1);
      await enhanced.requestHandler(context2);
      await enhanced.requestHandler(context3);

      // First two should run, third should skip
      expect(handlerFn).toHaveBeenCalledTimes(2);
    });
  });

  describe("context.brain", () => {
    it("should provide brain context in handler", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "AI Data" },
      });

      let capturedContext: any;
      const handlerFn = vi.fn((ctx) => {
        capturedContext = ctx;
      });
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: true,
      });

      const context = {
        request: { url: "https://example.com/test" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      const handlerContext = capturedContext;
      expect(handlerContext.brain).toBeDefined();
      expect(handlerContext.brain.known).toBe(true);
      expect(handlerContext.brain).not.toHaveProperty("confidence");
      expect(handlerContext.brain.data).toEqual({ title: "AI Data" });
      await handlerContext.brain.use();
      // The old context.ai surface is gone; only analytics capture() lives there now.
      expect(Object.keys(handlerContext.ai)).toEqual(["capture"]);
    });

    it("should allow use() to push brain data", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "AI Data" },
      });

      const pushData = vi.fn();
      const handlerFn = vi.fn(async (ctx) => {
        await ctx.brain.use();
      });

      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: true,
      });

      const context = {
        request: { url: "https://example.com/test" },
        pushData,
      };

      await enhanced.requestHandler(context);

      expect(pushData).toHaveBeenCalledWith({ title: "AI Data" });
    });
  });

  describe("learning", () => {
    it("should learn from pushData when AI does not know", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });
      (__mockLearn as any).mockResolvedValue({
        learned: 1,
        status: "success",
      });

      const handlerFn = vi.fn(async (ctx) => {
        await ctx.pushData({ title: "New Data" });
      });

      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, testConfig);

      const context = {
        request: { url: "https://example.com/new" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      expect(__mockLearn).toHaveBeenCalledWith(expect.objectContaining({ url: "https://example.com/new" }), { title: "New Data" });
    });

    it("should NOT learn when AI already knows", async () => {
      (__mockQuery as any).mockResolvedValue({
        known: true,
        data: { title: "Existing" },
        confidence: 0.9,
      });

      const handlerFn = vi.fn(async (ctx) => {
        await ctx.pushData({ title: "Updated Data" });
      });

      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        alwaysRun: true,
      });

      const context = {
        request: { url: "https://example.com/known" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      expect(__mockLearn).not.toHaveBeenCalled();
    });

    it("should NOT learn when learning is disabled", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });

      const handlerFn = vi.fn(async (ctx) => {
        await ctx.pushData({ title: "New Data" });
      });

      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, {
        ...testConfig,
        learning: false,
      });

      const context = {
        request: { url: "https://example.com/new" },
        pushData: vi.fn(),
      };

      await enhanced.requestHandler(context);

      expect(__mockLearn).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("should propagate handler errors", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });

      const handlerFn = vi.fn().mockRejectedValue(new Error("Handler error"));
      const crawler = {
        requestHandler: handlerFn,
        run: vi.fn(),
        constructor: { name: "MockCrawler" },
      };

      const enhanced = FetchBrain.enhance(crawler, testConfig);

      const context = {
        request: { url: "https://example.com/error" },
        pushData: vi.fn(),
      };

      await expect(enhanced.requestHandler(context)).rejects.toThrow(
        "Handler error"
      );
    });
  });

  describe("RawRequest snapshot", () => {
    it("sends a RawRequest snapshot (auth headers + SDK userData stripped) on query", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });
      const crawler = createMockCrawler();
      const enhanced = FetchBrain.enhance(crawler, testConfig);
      await enhanced.requestHandler({
        request: { url: "https://api/gql", method: "POST", uniqueKey: "op:1", payload: '{"q":1}',
          headers: { "Authorization": "Bearer secret", "X-Lang": "en" }, userData: { page: 2, fetchBrainRecalled: true } },
        pushData: vi.fn(),
      });
      const sent = (__mockQuery as any).mock.calls[0][0]; // first arg = RawRequest
      expect(sent).toMatchObject({ url: "https://api/gql", method: "POST", uniqueKey: "op:1", body: '{"q":1}' });
      expect(sent.headers).toEqual({ "X-Lang": "en" });      // Authorization stripped
      expect(sent.userData).toEqual({ page: 2 });            // SDK key excluded
    });

    it("warns once when a non-GET request has a default (url-equal/absent) uniqueKey", async () => {
      (__mockQuery as any).mockResolvedValue({ known: false });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const crawler = createMockCrawler();
      const enhanced = FetchBrain.enhance(crawler, testConfig);
      // default uniqueKey === url (the Crawlee default) on a POST → should warn
      const ctx = { request: { url: "https://api/gql", method: "POST", uniqueKey: "https://api/gql" }, pushData: vi.fn() };
      await enhanced.requestHandler(ctx);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("default uniqueKey"));
      // warn-once: a second handler run for the same url must not warn again
      await enhanced.requestHandler({ request: { url: "https://api/gql", method: "POST", uniqueKey: "https://api/gql" }, pushData: vi.fn() });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      warnSpy.mockRestore();
    });
  });
});

describe("pushData wrapper", () => {
  it("should work with mock dataset", async () => {
    const mockDataset = {
      pushData: vi.fn(),
    };

    await pushData({ title: "Test" }, mockDataset);

    expect(mockDataset.pushData).toHaveBeenCalledWith({ title: "Test" });
  });

  it("should work with named dataset", async () => {
    const namedDataset = { pushData: vi.fn() };
    const mockDataset = {
      pushData: vi.fn(),
      open: vi.fn().mockResolvedValue(namedDataset),
    };

    await pushData({ title: "Test" }, mockDataset, "products");

    expect(mockDataset.open).toHaveBeenCalledWith("products");
    expect(namedDataset.pushData).toHaveBeenCalledWith({ title: "Test" });
  });
});
