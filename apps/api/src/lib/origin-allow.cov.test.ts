import { describe, expect, it } from "vitest";
import { originAllowed } from "./origin-allow.js";

describe("originAllowed rule normalisation", () => {
  it("blank rules match nothing; rules are trimmed and case-folded", () => {
    expect(originAllowed(["   "], "https://shop.example.com")).toBe(false);
    expect(originAllowed(["  HTTPS://Shop.Example.com  "], "https://shop.example.com")).toBe(true);
    expect(originAllowed(["https://shop.example.com"], "http://shop.example.com")).toBe(false);
  });

  it("a missing Origin is never allowed, even with an empty list", () => {
    expect(originAllowed([], undefined)).toBe(false);
    expect(originAllowed([], "")).toBe(false);
  });
});
