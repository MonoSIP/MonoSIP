import { describe, expect, it } from "vitest";
import { createTrustProxy } from "./trust-proxy.js";

describe("createTrustProxy IPv6 peers", () => {
  it("checks an IPv6 socket peer against IPv6 rules", () => {
    const trust = createTrustProxy(["::1", "fd00::/8"]);
    expect(trust("::1", 0)).toBe(true);
    expect(trust("fd12::5", 0)).toBe(true);
    expect(trust("2001:db8::1", 0)).toBe(false);
    expect(trust("::1", 1)).toBe(false);
  });
});
