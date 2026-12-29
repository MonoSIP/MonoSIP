import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalIpResult } from "./external-ip.js";

const resolveMock = vi.hoisted(() => vi.fn());
vi.mock("./external-ip.js", () => ({ resolveExternalIpDetailed: resolveMock }));

import { config } from "../config.js";
import { formatMediaDeployBanner, getMediaReadiness, type MediaReadiness } from "./media-readiness.js";

const ENV_KEYS = [
  "ASTERISK_ARI_URL",
  "MONOSIP_RTP_PUBLISHED",
  "DSIP_RTP_PUBLISHED",
  "MONOSIP_TRUNK_SIP_PUBLISHED",
  "DSIP_TRUNK_SIP_PUBLISHED",
] as const;

const savedEnv: Record<string, string | undefined> = {};
const savedHost = config.publicHost;

function ip(ip: string, source: ExternalIpResult["source"] = "stun"): ExternalIpResult {
  return { ip, source, stunServers: [], stunEnabled: true };
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  resolveMock.mockReset();
  resolveMock.mockResolvedValue(ip("203.0.113.9"));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  config.publicHost = savedHost;
});

const codes = (m: MediaReadiness) => m.warnings.map((w) => w.code);

describe("getMediaReadiness", () => {
  it("embedded public all-in-one without opt-in warns about RTP and trunk SIP ports", async () => {
    config.publicHost = "pbx.example.com";
    const m = await getMediaReadiness();
    expect(m.signalingOk).toBe(true);
    expect(m.rtpPortsPublished).toBe(false);
    expect(m.trunkSipPublished).toBe(false);
    expect(m.externalIp).toBe("203.0.113.9");
    expect(m.externalIpSource).toBe("stun");
    expect(m.rtpUdpRange).toBe("10000-10100");
    expect(m.trunkSipPort).toBe(5070);
    expect(codes(m)).toEqual(["rtp_udp_ports", "trunk_sip_port"]);
  });

  it("gives every warning a Turkish text that differs from the English one", async () => {
    config.publicHost = "pbx.example.com";
    resolveMock.mockResolvedValue(ip("", "none"));
    const m = await getMediaReadiness();
    expect(codes(m)).toEqual(["rtp_udp_ports", "trunk_sip_port", "external_ip"]);
    for (const w of m.warnings) {
      expect(w.tr).not.toBe(w.en);
      expect(w.tr.length).toBeGreaterThan(10);
    }
  });

  it("treats ARI on loopback as embedded and honours the MONOSIP_* opt-ins", async () => {
    process.env.ASTERISK_ARI_URL = "http://127.0.0.1:8088";
    process.env.MONOSIP_RTP_PUBLISHED = "1";
    process.env.MONOSIP_TRUNK_SIP_PUBLISHED = "true";
    config.publicHost = " pbx.example.com ";
    const m = await getMediaReadiness();
    expect(m.rtpPortsPublished).toBe(true);
    expect(m.trunkSipPublished).toBe(true);
    expect(m.warnings).toEqual([]);
  });

  it("honours the legacy DSIP_* opt-ins with ARI on localhost", async () => {
    process.env.ASTERISK_ARI_URL = "http://localhost:8088";
    process.env.DSIP_RTP_PUBLISHED = "true";
    process.env.DSIP_TRUNK_SIP_PUBLISHED = "1";
    config.publicHost = "pbx.example.com";
    const m = await getMediaReadiness();
    expect(m.rtpPortsPublished).toBe(true);
    expect(m.trunkSipPublished).toBe(true);
    expect(m.warnings).toEqual([]);
  });

  it("a remote Asterisk counts as published (not embedded)", async () => {
    process.env.ASTERISK_ARI_URL = "http://asterisk.internal:8088";
    process.env.MONOSIP_RTP_PUBLISHED = "0";
    config.publicHost = "pbx.example.com";
    const m = await getMediaReadiness();
    expect(m.rtpPortsPublished).toBe(true);
    expect(m.trunkSipPublished).toBe(true);
    expect(m.warnings).toEqual([]);
  });

  it.each(["localhost", "127.0.0.1", "", "   "])("local lab host %j needs no ports and no public IP", async (host) => {
    config.publicHost = host;
    resolveMock.mockResolvedValue(ip("", "none"));
    const m = await getMediaReadiness();
    expect(m.rtpPortsPublished).toBe(true);
    expect(m.trunkSipPublished).toBe(true);
    expect(m.externalIp).toBeNull();
    expect(m.externalIpSource).toBe("none");
    expect(m.warnings).toEqual([]);
  });

  it("warns external_ip when a public host only resolves to a private address", async () => {
    process.env.ASTERISK_ARI_URL = "http://asterisk.internal:8088";
    config.publicHost = "pbx.example.com";
    resolveMock.mockResolvedValue(ip("192.168.1.10", "env-private"));
    const m = await getMediaReadiness();
    expect(codes(m)).toEqual(["external_ip"]);
    expect(m.externalIp).toBe("192.168.1.10");
  });

  it("treats a null publicHost as local lab", async () => {
    (config as { publicHost: string | null }).publicHost = null;
    const m = await getMediaReadiness();
    expect(m.warnings).toEqual([]);
  });
});

describe("formatMediaDeployBanner", () => {
  const base: MediaReadiness = {
    signalingOk: true,
    rtpPortsPublished: true,
    trunkSipPublished: true,
    externalIp: "203.0.113.9",
    rtpUdpRange: "10000-10100",
    trunkSipPort: 5070,
    warnings: [],
  };

  it("prints a one-line OK when there is nothing to fix", () => {
    expect(formatMediaDeployBanner(base)).toBe(
      "[MonoSIP] Softphone media: OK (RTP + trunk SIP ports marked published or local lab).",
    );
  });

  it("prints the box, each warning and the effective IP", () => {
    const out = formatMediaDeployBanner({
      ...base,
      warnings: [
        { code: "rtp_udp_ports", en: "need rtp", tr: "rtp lazım" },
        { code: "trunk_sip_port", en: "need sip", tr: "sip lazım" },
      ],
    });
    const lines = out.split("\n");
    expect(lines[0]).toBe("");
    expect(lines.at(-1)).toBe("");
    expect(out).toContain("║  Publish UDP 5070  (SIP provider");
    expect(out).toContain("[MonoSIP] WARN rtp_udp_ports: need rtp");
    expect(out).toContain("[MonoSIP] WARN trunk_sip_port: need sip");
    expect(out).toContain("[MonoSIP] EXTERNAL_IP effective: 203.0.113.9");
    // header + 5 body lines + 3 borders
    const box = lines.filter((l) => /^[║╔╠╚]/.test(l));
    expect(box).toHaveLength(9);
  });

  it("omits the effective IP line when none is known", () => {
    const out = formatMediaDeployBanner({
      ...base,
      externalIp: null,
      warnings: [{ code: "external_ip", en: "no ip", tr: "ip yok" }],
    });
    expect(out).toContain("[MonoSIP] WARN external_ip: no ip");
    expect(out).not.toContain("EXTERNAL_IP effective");
  });
});
