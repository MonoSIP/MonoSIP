import type { Settings } from "@monosip/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted(() => ({ localNets: [] as string[] }));
vi.mock("../config.js", () => ({ config: cfg }));

import { buildFirewallExport } from "./firewall-export.js";

const S = (s: Partial<Settings>) => s as Settings;

beforeEach(() => {
  cfg.localNets = [];
});

describe("buildFirewallExport", () => {
  it("opens SIP to the world (with a warning) when there is nothing to allow", () => {
    const out = buildFirewallExport({ settings: S({}), trunkHosts: [] });
    expect(out.nftables).toContain("WARNING: sipIpAllowlist empty");
    expect(out.nftables).toContain("  tcp dport 5060 accept\n");
    expect(out.nftables).not.toContain("monosip-sip-deny");
    expect(out.ufw).toContain("ufw allow 5060/udp\nufw allow 5060/tcp\nufw allow 10000:10100/udp\nufw allow 22/tcp");
    expect(out.ufw).not.toContain("ufw deny");
    expect(out.meta).toMatchObject({ sipAllow: [], sipDeny: [], adminAllow: [], localNets: [], trunkHosts: [] });
  });

  it("merges allow sources, de-duplicates, uses ip6 for IPv6 and emits deny rules", () => {
    cfg.localNets = ["172.16.0.0/12"];
    const out = buildFirewallExport({
      settings: S({
        sipIpAllowlist: ["10.0.0.0/8", " 2001:db8::/32 "],
        adminIpAllowlist: ["10.0.0.0/8", "198.51.100.7"],
        sipIpDenylist: ["203.0.113.0/24", "2001:db8:bad::/48"],
      }),
      trunkHosts: ["sip.example.net"],
    });
    expect(out.meta.sipAllow).toEqual(["10.0.0.0/8", "2001:db8::/32", "198.51.100.7", "172.16.0.0/12", "sip.example.net"]);
    expect(out.meta.adminAllow).toEqual(["10.0.0.0/8", "198.51.100.7"]);
    expect(out.nftables).toContain("  ip saddr 10.0.0.0/8 udp dport 5060 accept");
    expect(out.nftables).toContain("  ip6 saddr 2001:db8::/32 tcp dport 5060 accept");
    expect(out.nftables).toContain('  ip saddr 203.0.113.0/24 drop comment "monosip-sip-deny"\n');
    expect(out.nftables).toContain('  ip6 saddr 2001:db8:bad::/48 drop comment "monosip-sip-deny"');
    expect(out.nftables).not.toContain("WARNING");
    expect(out.ufw).toContain("ufw deny from 203.0.113.0/24\nufw deny from 2001:db8:bad::/48\nufw allow from 10.0.0.0/8");
    expect(out.ufw).toContain("ufw allow from sip.example.net to any port 10000:10100 proto udp\nufw allow 22/tcp");
  });

  it("drops entries that could inject shell or nft syntax", () => {
    const out = buildFirewallExport({
      settings: S({
        sipIpAllowlist: ["10.0.0.1; rm -rf /", "1.2.3.4\nufw disable", "", "5.6.7.8"],
        sipIpDenylist: ['"x"'],
      }),
      trunkHosts: ["bad host"],
    });
    expect(out.meta.sipAllow).toEqual(["5.6.7.8"]);
    expect(out.meta.sipDeny).toEqual([]);
    expect(out.ufw).not.toContain("rm -rf");
    expect(out.nftables).not.toContain("ufw disable");
  });
});
