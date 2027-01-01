import { describe, expect, it } from "vitest";
import { ipInRange, isCatchAllRange } from "./ip-match.js";

describe("ipInRange", () => {
  it("matches a single IPv4 address exactly", () => {
    expect(ipInRange("203.0.113.9", "203.0.113.9")).toBe(true);
    expect(ipInRange("203.0.113.10", "203.0.113.9")).toBe(false);
  });

  it("matches an IPv4 CIDR", () => {
    expect(ipInRange("203.0.113.200", "203.0.113.128/25")).toBe(true);
    expect(ipInRange("203.0.113.127", "203.0.113.128/25")).toBe(false);
    expect(ipInRange("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(ipInRange("8.8.8.8", "0.0.0.0/0")).toBe(true);
    expect(ipInRange("203.0.113.9", " 203.0.113.9/32 ")).toBe(true);
  });

  it("matches IPv6 addresses whatever their spelling, and IPv6 CIDRs", () => {
    expect(ipInRange("2001:db8::1", "2001:0db8:0:0:0:0:0:1")).toBe(true);
    expect(ipInRange("2001:db8::2", "2001:db8::1")).toBe(false);
    expect(ipInRange("2001:db8:1::abcd", "2001:db8:1::/48")).toBe(true);
    expect(ipInRange("2001:db8:2::abcd", "2001:db8:1::/48")).toBe(false);
  });

  it("sees an IPv4-mapped address as the IPv4 address it carries, on either side", () => {
    expect(ipInRange("::ffff:203.0.113.200", "203.0.113.128/25")).toBe(true);
    expect(ipInRange("::FFFF:203.0.113.9", "203.0.113.9")).toBe(true);
    expect(ipInRange("203.0.113.9", "::ffff:203.0.113.9")).toBe(true);
    expect(ipInRange("::ffff:203.0.113.9", "::ffff:203.0.113.9")).toBe(true);
  });

  it("never matches across address families", () => {
    expect(ipInRange("2001:db8::1", "0.0.0.0/0")).toBe(false);
    expect(ipInRange("203.0.113.9", "::/0")).toBe(false);
  });

  it("matches nothing for input that is not an address or CIDR", () => {
    expect(ipInRange("unknown", "203.0.113.9")).toBe(false);
    expect(ipInRange("203.0.113.9", "example.com")).toBe(false);
    expect(ipInRange("203.0.113.9", "")).toBe(false);
    expect(ipInRange("203.0.113.9", "203.0.113.0/33")).toBe(false);
    expect(ipInRange("2001:db8::1", "2001:db8::/129")).toBe(false);
    expect(ipInRange("203.0.113.9", "203.0.113.0/")).toBe(false);
    expect(ipInRange("203.0.113.9", "203.0.113.0/2x")).toBe(false);
    expect(ipInRange("203.0.113.9", "203.0.113.0/24/8")).toBe(false);
    expect(ipInRange("::ffff:zz", "203.0.113.9")).toBe(false);
  });
});

describe("isCatchAllRange", () => {
  it("is true only for a zero-length prefix", () => {
    expect(isCatchAllRange("0.0.0.0/0")).toBe(true);
    expect(isCatchAllRange("::/0")).toBe(true);
    expect(isCatchAllRange("10.0.0.0/00")).toBe(true);
    expect(isCatchAllRange(" 203.0.113.9/0 ")).toBe(true);
    expect(isCatchAllRange("0.0.0.0")).toBe(false);
    expect(isCatchAllRange("0.0.0.0/1")).toBe(false);
    expect(isCatchAllRange("10.0.0.0/8")).toBe(false);
    expect(isCatchAllRange("nonsense/0")).toBe(false);
  });
});
