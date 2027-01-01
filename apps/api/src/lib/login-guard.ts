/**
 * In-memory login flood guard (complements fail2ban).
 * Thresholds come from Settings when callers pass them.
 */

import { ipInRange } from "./ip-match.js";

type FailRow = { count: number; until: number };

const fails = new Map<string, FailRow>();

const DEFAULT_MAX = 8;
const DEFAULT_BAN_MS = 15 * 60_000;

export function isIpBanned(ip: string, maxRetry = DEFAULT_MAX): boolean {
  const row = fails.get(ip);
  if (!row) return false;
  if (Date.now() > row.until) {
    fails.delete(ip);
    return false;
  }
  return row.count >= maxRetry;
}

export function recordLoginFailure(
  ip: string,
  opts?: { maxRetry?: number; banMinutes?: number },
): { banned: boolean; count: number } {
  const maxRetry = opts?.maxRetry ?? DEFAULT_MAX;
  const banMs = (opts?.banMinutes ?? 15) * 60_000;
  const row = fails.get(ip) ?? { count: 0, until: 0 };
  row.count += 1;
  // Every failure refreshes the window. `until` is when this record expires,
  // and it also bounds how long a ban outlives the last failure.
  //
  // It has to be set on every failure, not only once the threshold is
  // reached: isIpBanned() runs before each login attempt and deletes a row
  // whose `until` has passed. With `until` left at 0 until the threshold, every
  // pre-threshold row looked expired, so the check wiped the count on each
  // attempt and no IP was ever banned — the counter reset on every request.
  row.until = Date.now() + (banMs || DEFAULT_BAN_MS);
  fails.set(ip, row);
  return { banned: row.count >= maxRetry, count: row.count };
}

/** Forget the failures of one address, or of every address inside a CIDR. */
export function clearLoginFailures(ipOrCidr: string) {
  fails.delete(ipOrCidr);
  for (const ip of fails.keys()) {
    if (ipInRange(ip, ipOrCidr)) fails.delete(ip);
  }
}

/** Snapshot of currently banned IPs (for panel). */
export function listMemoryBans(maxRetry = DEFAULT_MAX): Array<{
  ip: string;
  count: number;
  until: number;
}> {
  const now = Date.now();
  const out: Array<{ ip: string; count: number; until: number }> = [];
  for (const [ip, row] of fails) {
    if (row.count >= maxRetry && row.until > now) {
      out.push({ ip, count: row.count, until: row.until });
    }
  }
  return out;
}
