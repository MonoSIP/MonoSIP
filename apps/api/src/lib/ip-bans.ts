import { and, desc, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "../db/client.js";
import { ipBans } from "../db/schema.js";
import { ipInRange } from "./ip-match.js";

export type BanSource = "login" | "fail2ban" | "manual" | "sip-guard";

/** True when an unexpired ban names this address or a range containing it. */
export async function isIpActivelyBanned(ip: string): Promise<boolean> {
  const rows = await db
    .select({ ip: ipBans.ip })
    .from(ipBans)
    .where(
      and(
        eq(ipBans.active, true),
        or(isNull(ipBans.expiresAt), gt(ipBans.expiresAt, new Date())),
      ),
    );
  // Matched here, not in SQL: a ban may be a CIDR, and the same IPv6 address
  // has several spellings.
  return rows.some((r) => ipInRange(ip, r.ip));
}

export async function upsertIpBan(opts: {
  ip: string;
  source: BanSource;
  reason?: string;
  expiresAt?: Date | null;
}): Promise<{ id: string }> {
  const existing = await db
    .select()
    .from(ipBans)
    .where(and(eq(ipBans.ip, opts.ip), eq(ipBans.active, true)))
    .limit(1);
  if (existing[0]) {
    await db
      .update(ipBans)
      .set({
        source: opts.source,
        reason: opts.reason ?? existing[0].reason,
        expiresAt: opts.expiresAt === undefined ? existing[0].expiresAt : opts.expiresAt,
        active: true,
      })
      .where(eq(ipBans.id, existing[0].id));
    return { id: existing[0].id };
  }
  const [row] = await db
    .insert(ipBans)
    .values({
      ip: opts.ip,
      source: opts.source,
      reason: opts.reason ?? null,
      expiresAt: opts.expiresAt ?? null,
      active: true,
    })
    .returning();
  return { id: row.id };
}

/** Lift a ban. Resolves the address or CIDR it named, or null for an unknown id. */
export async function deactivateIpBan(id: string): Promise<{ ip: string } | null> {
  const [row] = await db
    .update(ipBans)
    .set({ active: false })
    .where(eq(ipBans.id, id))
    .returning();
  return row ? { ip: row.ip } : null;
}

export async function listActiveIpBans(limit = 200) {
  const now = new Date();
  const rows = await db
    .select()
    .from(ipBans)
    .where(
      and(
        eq(ipBans.active, true),
        or(isNull(ipBans.expiresAt), gt(ipBans.expiresAt, now)),
      ),
    )
    .orderBy(desc(ipBans.createdAt))
    .limit(limit);
  return rows;
}
