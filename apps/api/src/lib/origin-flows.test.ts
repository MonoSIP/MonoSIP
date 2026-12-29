import { afterEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  publicHost: "pbx.example.com",
  publicUrl: "https://pbx.example.com",
  sipDomain: "localhost",
}));
vi.mock("../config.js", () => ({ config }));

const { isAllowedCorsOrigin } = await import("./cors-origin.js");
const { originAllowed } = await import("./origin-allow.js");

afterEach(() => {
  config.publicHost = "pbx.example.com";
  config.publicUrl = "https://pbx.example.com";
  config.sipDomain = "localhost";
});

describe("isAllowedCorsOrigin", () => {
  it("allows the IPv6 loopback origin (URL keeps the brackets)", () => {
    expect(isAllowedCorsOrigin("http://[::1]:5173")).toBe(true);
    expect(isAllowedCorsOrigin("http://[2001:db8::1]")).toBe(false);
  });

  it("uses a bare-host PUBLIC_URL when it is not a URL", () => {
    config.publicHost = "";
    config.publicUrl = "voice.example.net";
    expect(isAllowedCorsOrigin("https://voice.example.net")).toBe(true);
    expect(isAllowedCorsOrigin("https://pbx.example.com")).toBe(false);
  });

  it("adds a real SIP domain but not the localhost placeholder", () => {
    config.sipDomain = "sip.example.org";
    expect(isAllowedCorsOrigin("https://sip.example.org")).toBe(true);
    expect(isAllowedCorsOrigin("https://SIP.Example.ORG")).toBe(true);
  });

  it("refuses look-alike, public and unparseable origins", () => {
    expect(isAllowedCorsOrigin("https://pbx.example.com.evil.io")).toBe(false);
    expect(isAllowedCorsOrigin("https://evilpbx.example.com")).toBe(false);
    expect(isAllowedCorsOrigin("http://8.8.8.8")).toBe(false);
    expect(isAllowedCorsOrigin("http://172.32.0.1")).toBe(false);
    expect(isAllowedCorsOrigin("http://172.15.0.1")).toBe(false);
    expect(isAllowedCorsOrigin("http://192.169.0.1")).toBe(false);
    expect(isAllowedCorsOrigin("null")).toBe(false);
    expect(isAllowedCorsOrigin("not a url")).toBe(false);
  });

  it("allows link-local and the private ranges at their edges", () => {
    expect(isAllowedCorsOrigin("http://169.254.10.10")).toBe(true);
    expect(isAllowedCorsOrigin("http://172.31.255.255")).toBe(true);
    expect(isAllowedCorsOrigin("http://169.253.1.1")).toBe(false);
  });
});

describe("originAllowed", () => {
  it("no Origin never matches; an empty or non-array list allows any origin", () => {
    expect(originAllowed(["a.example"], undefined)).toBe(false);
    expect(originAllowed([], "https://x.example")).toBe(true);
    expect(originAllowed(null, "https://x.example")).toBe(true);
    expect(originAllowed("a.example", "https://x.example")).toBe(true);
  });

  it("an Origin carrying a path, userinfo or query never matches", () => {
    const rules = ["shop.example.com"];
    expect(originAllowed(rules, "https://shop.example.com")).toBe(true);
    expect(originAllowed(rules, "https://shop.example.com/x")).toBe(false);
    expect(originAllowed(rules, "https://u:p@shop.example.com")).toBe(false);
    expect(originAllowed(rules, "https://shop.example.com?q=1")).toBe(false);
    expect(originAllowed(rules, "garbage")).toBe(false);
  });

  it("host rules match exactly, never by substring", () => {
    const rules = ["shop.example.com"];
    expect(originAllowed(rules, "https://shop.example.com.evil.io")).toBe(false);
    expect(originAllowed(rules, "https://evilshop.example.com")).toBe(false);
    expect(originAllowed(rules, "http://SHOP.example.com:8080")).toBe(true);
  });

  it("wildcards cover the base and its subdomains only", () => {
    const rules = ["*.example.com"];
    expect(originAllowed(rules, "https://example.com")).toBe(true);
    expect(originAllowed(rules, "https://a.b.example.com")).toBe(true);
    expect(originAllowed(rules, "https://badexample.com")).toBe(false);
    expect(originAllowed(["*."], "https://example.com")).toBe(false);
  });

  it("full-origin rules also pin scheme and port", () => {
    const rules = ["https://shop.example.com:8443"];
    expect(originAllowed(rules, "https://shop.example.com:8443")).toBe(true);
    expect(originAllowed(rules, "http://shop.example.com:8443")).toBe(false);
    expect(originAllowed(rules, "https://shop.example.com")).toBe(false);
  });

  it("broken rules (blank, path, userinfo, unparseable, non-string) match nothing", () => {
    const o = "https://shop.example.com";
    expect(originAllowed(["  "], o)).toBe(false);
    expect(originAllowed(["shop.example.com/path"], o)).toBe(false);
    expect(originAllowed(["https://u@shop.example.com"], o)).toBe(false);
    expect(originAllowed(["http://[bad"], o)).toBe(false);
    expect(originAllowed([42, { host: "shop.example.com" }], o)).toBe(false);
    expect(originAllowed([42, "shop.example.com"], o)).toBe(true);
  });
});
