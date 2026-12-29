import type { Settings } from "@monosip/shared";
import { config } from "../config.js";

/**
 * Address / CIDR / host entries only. The output is pasted into a root shell
 * (ufw) or loaded by nft, so an entry carrying spaces, quotes or a newline
 * must not reach it as extra commands.
 */
const SAFE_ENTRY = /^[0-9a-z.:/_-]+$/i;

function lines(list: string[]): string[] {
  return list.map((s) => String(s).trim()).filter((s) => s && SAFE_ENTRY.test(s));
}

/** nftables matches IPv4 with `ip saddr` and IPv6 with `ip6 saddr`. */
function nftSaddr(cidr: string): string {
  return `${cidr.includes(":") ? "ip6" : "ip"} saddr ${cidr}`;
}

/** Generate nftables-oriented snippet for host harden-firewall.sh / ops. */
export function buildFirewallExport(opts: {
  settings: Settings;
  trunkHosts: string[];
}): { nftables: string; ufw: string; meta: Record<string, unknown> } {
  const localNets = [...config.localNets];
  const sipAllow = [
    ...new Set([
      ...lines(opts.settings.sipIpAllowlist ?? []),
      ...lines(opts.settings.adminIpAllowlist ?? []),
      ...lines(localNets),
      ...lines(opts.trunkHosts),
    ]),
  ];
  const sipDeny = lines(opts.settings.sipIpDenylist ?? []);
  const adminAllow = lines(opts.settings.adminIpAllowlist ?? []);

  const nftSip =
    sipAllow.length === 0
      ? "  # WARNING: sipIpAllowlist empty — SIP open to world (lab only)\n  tcp dport 5060 accept\n  udp dport 5060 accept\n  udp dport 10000-10100 accept\n"
      : sipAllow
          .map(
            (cidr) =>
              `  ${nftSaddr(cidr)} tcp dport 5060 accept\n  ${nftSaddr(cidr)} udp dport 5060 accept\n  ${nftSaddr(cidr)} udp dport 10000-10100 accept`,
          )
          .join("\n") + "\n";

  const nftDeny = sipDeny
    .map((cidr) => `  ${nftSaddr(cidr)} drop comment "monosip-sip-deny"`)
    .join("\n");

  const nftables = `# MonoSIP firewall export — review before apply
# Generated ${new Date().toISOString()}
table inet monosip_filter {
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    tcp dport 443 accept
    udp dport 3478 accept
    # TURN relay — adjust to your coturn range
    udp dport 49152-49200 accept
${nftDeny ? nftDeny + "\n" : ""}${nftSip}    # SSH — tighten to admin allowlist in production
    tcp dport 22 accept
  }
}
`;

  const ufwSip =
    sipAllow.length === 0
      ? "ufw allow 5060/udp\nufw allow 5060/tcp\nufw allow 10000:10100/udp\n"
      : sipAllow
          .map(
            (cidr) =>
              `ufw allow from ${cidr} to any port 5060 proto udp\nufw allow from ${cidr} to any port 5060 proto tcp\nufw allow from ${cidr} to any port 10000:10100 proto udp`,
          )
          .join("\n") + "\n";

  const ufw = `# MonoSIP ufw export — review before apply
ufw default deny incoming
ufw default allow outgoing
ufw allow 443/tcp
ufw allow 3478/udp
${sipDeny.map((c) => `ufw deny from ${c}`).join("\n")}${sipDeny.length ? "\n" : ""}${ufwSip}ufw allow 22/tcp
# ufw --force enable
`;

  return {
    nftables,
    ufw,
    meta: {
      sipAllow,
      sipDeny,
      adminAllow,
      localNets,
      trunkHosts: opts.trunkHosts,
      generatedAt: new Date().toISOString(),
    },
  };
}
