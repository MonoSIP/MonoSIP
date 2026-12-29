import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LOCAL_NETS, ipv4InCidr, normalizeLocalNets, parseLocalNetsEnv } from "./local-nets.js";

afterEach(() => vi.restoreAllMocks());

describe("ipv4InCidr edge cases", () => {
  it("rejects non-IPv4 addresses on either side", () => {
    expect(ipv4InCidr("not-an-ip", "10.0.0.0/8")).toBe(false);
    expect(ipv4InCidr("10.0.0.1", "garbage/8")).toBe(false);
    expect(ipv4InCidr("10.0.0.1", "")).toBe(false);
    expect(ipv4InCidr("256.0.0.1", "0.0.0.0/0")).toBe(false);
  });

  it("treats a bare address or trailing slash as /32", () => {
    expect(ipv4InCidr("10.0.0.1", "10.0.0.1")).toBe(true);
    expect(ipv4InCidr("10.0.0.2", "10.0.0.1")).toBe(false);
    expect(ipv4InCidr("10.0.0.1", "10.0.0.1/")).toBe(true);
    expect(ipv4InCidr("10.0.0.1", "10.0.0.1/32")).toBe(true);
    expect(ipv4InCidr("10.0.0.2", "10.0.0.1/32")).toBe(false);
  });

  it("rejects invalid prefix lengths", () => {
    expect(ipv4InCidr("10.0.0.1", "10.0.0.0/33")).toBe(false);
    expect(ipv4InCidr("10.0.0.1", "10.0.0.0/-1")).toBe(false);
    expect(ipv4InCidr("10.0.0.1", "10.0.0.0/8.5")).toBe(false);
    expect(ipv4InCidr("10.0.0.1", "10.0.0.0/x")).toBe(false);
    // An extra segment is not silently ignored.
    expect(ipv4InCidr("10.0.0.1", "10.0.0.0/8/9")).toBe(false);
  });

  it("/0 matches every address", () => {
    expect(ipv4InCidr("203.0.113.9", "0.0.0.0/0")).toBe(true);
  });
});

describe("normalizeLocalNets edge cases", () => {
  it("skips blank entries and de-duplicates", () => {
    expect(normalizeLocalNets(["", "  ", "10.0.0.0/8", " 10.0.0.0/8 ", "127.0.0.1/32", "127.0.0.0/8"])).toEqual([
      "10.0.0.0/8",
      "127.0.0.0/8",
    ]);
  });

  it("warns when nets are dropped and falls back to defaults if none remain", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(normalizeLocalNets(["10.0.0.0/8"], "10.1.2.3")).toEqual([...DEFAULT_LOCAL_NETS]);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toContain("10.0.0.0/8");
  });

  it("never strips loopback even when EXTERNAL_IP is inside it", () => {
    expect(normalizeLocalNets(["127.0.0.0/8"], "127.0.0.5")).toEqual(["127.0.0.0/8"]);
  });
});

describe("parseLocalNetsEnv", () => {
  it("splits, trims and drops blanks", () => {
    expect(parseLocalNetsEnv(" 10.0.0.0/8 ,, 192.168.0.0/16 ,")).toEqual(["10.0.0.0/8", "192.168.0.0/16"]);
  });
});

describe("usableExternalIp", () => {
  it("returns empty for an unset value", async () => {
    const { usableExternalIp } = await import("./local-nets.js");
    expect(usableExternalIp(undefined)).toBe("");
  });
});
