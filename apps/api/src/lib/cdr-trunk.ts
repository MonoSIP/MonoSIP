import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr, trunks } from "../db/schema.js";

/**
 * The trunk a call used, from anything that names its PJSIP endpoint: a channel
 * name (`PJSIP/trunk_1a2b3c4d-0000002a`) or the endpoint itself. Endpoints are
 * `trunk_` plus the first eight hex digits of the trunk id.
 */
export function trunkEndpointPrefix(source: string | null | undefined): string | null {
  return /trunk_([0-9a-f]{8})/i.exec(source ?? "")?.[1]?.toLowerCase() ?? null;
}

/**
 * Record which trunk carried a call, so the call history and per-trunk reports
 * can tell providers apart. Called again when a failover moves the call to
 * another trunk: the last one wins. Never throws — a missing trunk column must
 * not cost the call its record.
 */
export async function cdrSetTrunk(callId: string, source: string | null | undefined): Promise<boolean> {
  const prefix = trunkEndpointPrefix(source);
  if (!prefix) return false;
  try {
    const [trunk] = await db
      .select({ id: trunks.id })
      .from(trunks)
      .where(sql`${trunks.id}::text like ${`${prefix}%`}`)
      .limit(1);
    if (!trunk) return false;
    const updated = await db.update(cdr).set({ trunkId: trunk.id }).where(eq(cdr.callId, callId)).returning({ id: cdr.id });
    return updated.length > 0;
  } catch (e) {
    console.warn("[cdr] trunk not recorded", (e as Error).message);
    return false;
  }
}
