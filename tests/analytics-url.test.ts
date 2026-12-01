/**
 * URL patterns keep the route shape but never carry personal data from path segments.
 */
import { describe, it, expect } from "vitest";
import { generalizeUrlPath } from "../src/analytics/url";

const p = (path: string) => generalizeUrlPath(`https://shop.example${path}`);

describe("generalizeUrlPath", () => {
  it("keeps route words and generalizes ids", () => {
    expect(p("/product/12345/details")).toBe("/product/*/details");
    expect(p("/list/2")).toBe("/list/*");
    expect(p("/a/3f2b1c9e-1d2a-4b5c-9d8e-7f6a5b4c3d2e")).toBe("/a/*");
    expect(p("/t/AbCdEfGhIjKlMnOpQrStUv")).toBe("/t/*");
    expect(p("/about-us/sign-in")).toBe("/about-us/sign-in");
    expect(p("/catalog/index.html")).toBe("/catalog/index.html");
    expect(p("/")).toBe("/");
    expect(p("/shop/")).toBe("/shop/");
  });

  it("never keeps emails, IPs, search terms, slugs or mixed tokens", () => {
    expect(p("/u/jane.doe@x.com")).toBe("/u/*");
    expect(p("/u/jane.doe%40x.com")).toBe("/u/*");
    expect(p("/search/my+query")).toBe("/search/*");
    expect(p("/search/my%20secret%20query")).toBe("/search/*");
    expect(p("/products/blue-widget-xl")).toBe("/products/*");
    expect(p("/host/10.0.0.12")).toBe("/host/*");
    expect(p("/ref/abc123def")).toBe("/ref/*");
    expect(p("/p/%E2%82%AC%E2%82%AC")).toBe("/p/*");
  });

  it("an unparsable URL is a wildcard", () => {
    expect(generalizeUrlPath("not a url")).toBe("/*");
  });
});
