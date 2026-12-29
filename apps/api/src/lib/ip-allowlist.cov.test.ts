import { describe, expect, it } from "vitest";
import { ipAllowed } from "./ip-allowlist.js";

describe("ipAllowed edge cases", () => {
  it("ignores blank rules", () => {
    expect(ipAllowed("10.0.0.1", ["", "  "])).toBe(false);
    expect(ipAllowed("10.0.0.1", [" ", "10.0.0.1"])).toBe(true);
  });

  it("normalizes mapped IPv4 in rules too", () => {
    expect(ipAllowed("10.0.0.1", ["::ffff:10.0.0.1"])).toBe(true);
    expect(ipAllowed("10.0.0.1", ["::ffff:10.0.0.0/24"])).toBe(true);
  });

  it("/32 is an exact match", () => {
    expect(ipAllowed("10.0.0.1", ["10.0.0.1/32"])).toBe(true);
    expect(ipAllowed("10.0.0.2", ["10.0.0.1/32"])).toBe(false);
  });

  it("rejects malformed CIDR rules instead of allowing everyone", () => {
    // Number("") is 0: a trailing slash used to become /0 and allow every IP.
    expect(ipAllowed("8.8.8.8", ["10.0.0.1/"])).toBe(false);
    expect(ipAllowed("8.8.8.8", ["/0"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.0/33"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.0/-1"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.0/8.5"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.0/abc"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.0/8/9"])).toBe(false);
  });

  it("rejects malformed IPv4 on either side", () => {
    expect(ipAllowed("10.0.0.1", ["10.0.0/8"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.256/8"])).toBe(false);
    // Empty octet used to read as 0.
    expect(ipAllowed("10.0.0.1", ["10..0.1/8"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.0x1/8"])).toBe(false);
    expect(ipAllowed("2001:db8::1", ["2001:db8::/32"])).toBe(false);
    expect(ipAllowed("10.0.0.1", ["10.0.0.0/8"])).toBe(true);
  });
});
