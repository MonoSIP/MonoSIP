import { BlockList, isIP } from "node:net";

/** `::ffff:1.2.3.4` is the IPv4 address 1.2.3.4 seen through a dual-stack socket. */
function unmapped(ip: string): string {
  const v = ip.trim();
  const tail = v.toLowerCase().startsWith("::ffff:") ? v.slice(7) : "";
  return isIP(tail) === 4 ? tail : v;
}

/**
 * Whether `ip` is the address `rule` names or lies inside the CIDR it names
 * (IPv4 and IPv6). Anything that is not an address or CIDR matches nothing.
 */
export function ipInRange(ip: string, rule: string): boolean {
  const client = unmapped(ip);
  const clientFamily = isIP(client);
  const [addr, prefix, ...rest] = rule.trim().split("/");
  const base = unmapped(addr);
  const family = isIP(base);
  if (!clientFamily || !family || clientFamily !== family || rest.length) return false;
  const max = family === 4 ? 32 : 128;
  if (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) return false;
  const bits = prefix === undefined ? max : Number(prefix);
  if (bits > max) return false;
  const list = new BlockList();
  const type = family === 4 ? "ipv4" : "ipv6";
  list.addSubnet(base, bits, type);
  return list.check(client, type);
}

/** A CIDR with a zero-length prefix (0.0.0.0/0, ::/0) names every address of its family. */
export function isCatchAllRange(rule: string): boolean {
  const [addr, prefix] = rule.trim().split("/");
  return isIP(addr) !== 0 && prefix !== undefined && /^0+$/.test(prefix);
}
