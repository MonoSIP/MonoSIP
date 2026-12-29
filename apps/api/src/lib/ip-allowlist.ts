/** Match client IP against Settings adminIpAllowlist (exact or CIDR). Empty list = allow all. */
export function ipAllowed(clientIp: string, allowlist: string[]): boolean {
  if (!allowlist.length) return true;
  const ip = normalizeIp(clientIp);
  for (const entry of allowlist) {
    const rule = entry.trim();
    if (!rule) continue;
    if (rule.includes("/")) {
      if (matchCidr(ip, rule)) return true;
    } else if (normalizeIp(rule) === ip) {
      return true;
    }
  }
  return false;
}

function normalizeIp(ip: string): string {
  if (ip.startsWith("::ffff:")) return ip.slice(7);
  return ip;
}

function matchCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf("/");
  const base = cidr.slice(0, slash);
  const bitsStr = cidr.slice(slash + 1);
  // "10.0.0.1/" or "10.0.0.0/8.5" must not parse (Number("") is 0 → allow-all).
  if (!base || !/^\d{1,2}$/.test(bitsStr)) return false;
  const bits = Number(bitsStr);
  if (bits > 32) return false;
  const ipN = ipv4ToInt(normalizeIp(ip));
  const baseN = ipv4ToInt(normalizeIp(base));
  if (ipN === null || baseN === null) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (~0 << (32 - bits)) >>> 0;
  return (ipN & mask) === (baseN & mask);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    // Digits only: Number("") is 0, so "10..0.1" would otherwise read as 10.0.0.1.
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8) + v;
  }
  return n >>> 0;
}
