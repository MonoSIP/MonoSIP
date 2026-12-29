import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  turnSecret: "",
  turnsOn443: false,
  publicHost: "",
}));
vi.mock("../config.js", () => ({ config }));

const { buildIceServers, mintTurnCredentials } = await import("./turn-credentials.js");
const { DEFAULT_STUN_SERVERS } = await import("./stun-discover.js");

afterEach(() => {
  config.turnSecret = "";
  config.turnsOn443 = false;
  config.publicHost = "";
  vi.useRealTimers();
});

describe("mintTurnCredentials", () => {
  it("returns null without a shared secret", () => {
    expect(mintTurnCredentials()).toBeNull();
  });

  it("mints coturn REST credentials: expiry:user signed with HMAC-SHA1(secret)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    config.turnSecret = "s3cret";
    const c = mintTurnCredentials("ext-100", 600)!;
    const expiry = Math.floor(Date.parse("2026-01-01T00:00:00Z") / 1000) + 600;
    expect(c.username).toBe(`${expiry}:ext-100`);
    expect(c.ttl).toBe(600);
    expect(c.credential).toBe(createHmac("sha1", "s3cret").update(c.username).digest("base64"));
  });

  it("defaults to a 6 h lifetime and never goes below 60 s", () => {
    config.turnSecret = "k";
    expect(mintTurnCredentials()!.ttl).toBe(6 * 3600);
    expect(mintTurnCredentials()!.username.endsWith(":monosip")).toBe(true);
    expect(mintTurnCredentials("u", 5)!.ttl).toBe(60);
    expect(mintTurnCredentials("u", -100)!.ttl).toBe(60);
  });

  it("a credential minted with another secret does not match", () => {
    config.turnSecret = "one";
    const a = mintTurnCredentials("u", 600)!;
    config.turnSecret = "two";
    const expected = createHmac("sha1", "two").update(a.username).digest("base64");
    expect(a.credential).not.toBe(expected);
  });
});

describe("buildIceServers", () => {
  it("STUN only (default public list) when TURN is not configured", () => {
    const r = buildIceServers();
    expect(r.turnEnabled).toBe(false);
    expect(r.turnsOn443).toBe(false);
    expect(r.iceServers).toEqual(DEFAULT_STUN_SERVERS.map((s) => ({ urls: `stun:${s}` })));
  });

  it("normalizes stun:/stuns: prefixes from Settings", () => {
    const r = buildIceServers({ stunServers: ["stun:a.example:3478", "STUNS:b.example:5349", "c.example"] });
    expect(r.iceServers.map((s) => s.urls)).toEqual([
      "stun:a.example:3478",
      "stun:b.example:5349",
      "stun:c.example",
    ]);
  });

  it("adds direct TURN 3478 with the minted credentials, host without its port", () => {
    config.turnSecret = "k";
    const r = buildIceServers({ host: "pbx.example.com:8443", userId: "ext-7", stunServers: ["s:1"] });
    expect(r.turnEnabled).toBe(true);
    expect(r.turnsOn443).toBe(false);
    const turn = r.iceServers[1]!;
    expect(turn.urls).toEqual([
      "turn:pbx.example.com:3478?transport=udp",
      "turn:pbx.example.com:3478?transport=tcp",
    ]);
    expect(turn.username).toMatch(/^\d+:ext-7$/);
    expect(turn.credential).toBe(createHmac("sha1", "k").update(turn.username!).digest("base64"));
    expect(r.iceServers).toHaveLength(2);
  });

  it("puts TURNS on 443 first when the ALPN mux is on", () => {
    config.turnSecret = "k";
    config.turnsOn443 = true;
    config.publicHost = "voice.example.com";
    const r = buildIceServers({ stunServers: ["s:1"] });
    expect(r.turnsOn443).toBe(true);
    expect(r.iceServers[1]!.urls).toEqual([
      "turns:voice.example.com:443?transport=tcp",
      "turns:voice.example.com:443",
    ]);
    expect(r.iceServers[2]!.urls).toEqual([
      "turn:voice.example.com:3478?transport=udp",
      "turn:voice.example.com:3478?transport=tcp",
    ]);
    expect(r.iceServers[1]!.username).toMatch(/:monosip$/);
  });

  it("TURNS on 443 stays off without a TURN secret even when the flag is set", () => {
    config.turnsOn443 = true;
    expect(buildIceServers().turnsOn443).toBe(false);
  });

  it("falls back to localhost when neither a host nor PUBLIC_HOST is known", () => {
    config.turnSecret = "k";
    const r = buildIceServers({ stunServers: ["s:1"] });
    expect(r.iceServers[1]!.urls[0]).toBe("turn:localhost:3478?transport=udp");
  });
});
