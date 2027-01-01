import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr } from "../db/schema.js";

const open = new Map<
  string,
  {
    startedAt: Date;
    answeredAt?: Date;
    direction: string;
    caller: string;
    callee: string;
    did?: string;
    extensionNumber?: string;
    queueNumber?: string;
  }
>();

/** Process-local integrity counters (exposed via health / admin integrity). */
export const cdrMetrics = {
  startOk: 0,
  startExisting: 0,
  startRaceRecovered: 0,
  startErrors: 0,
  endFinalized: 0,
  endNoopFinished: 0,
  endEnriched: 0,
  endErrors: 0,
  answeredOk: 0,
  answeredNoop: 0,
  endedWebhookEmitted: 0,
  endedWebhookDeduped: 0,
};

const endedWebhookSent = new Set<string>();
let endedWebhookCap = 50_000;

function hydrateOpenFromRow(
  callId: string,
  row: {
    startedAt: Date;
    answeredAt: Date | null;
    direction: string;
    caller: string | null;
    callee: string | null;
    did: string | null;
    extensionNumber: string | null;
    queueNumber: string | null;
  },
  fallback: {
    caller: string;
    callee: string;
    did?: string;
    extensionNumber?: string;
    queueNumber?: string;
  },
): void {
  open.set(callId, {
    startedAt: row.startedAt,
    answeredAt: row.answeredAt ?? undefined,
    direction: row.direction,
    caller: row.caller ?? fallback.caller,
    callee: row.callee ?? fallback.callee,
    did: row.did ?? fallback.did,
    extensionNumber: row.extensionNumber ?? fallback.extensionNumber,
    queueNumber: row.queueNumber ?? fallback.queueNumber,
  });
}

async function emitCallEndedOnce(
  callId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (endedWebhookSent.has(callId)) {
    cdrMetrics.endedWebhookDeduped++;
    return;
  }
  endedWebhookSent.add(callId);
  if (endedWebhookSent.size > endedWebhookCap) {
    // Bound memory on long-lived processes; oldest semantics not required.
    endedWebhookSent.clear();
    endedWebhookSent.add(callId);
  }
  try {
    const { dispatchWebhooks } = await import("./webhooks.js");
    await dispatchWebhooks("call.ended", { callId, ...payload });
    cdrMetrics.endedWebhookEmitted++;
  } catch {
    /* ignore */
  }
}

/**
 * Open (or resume) a CDR keyed by Asterisk UNIQUEID / ARI channel id.
 * Idempotent: retries and concurrent starts never create a second row for the
 * same callId (advisory lock + UNIQUE(call_id)).
 *
 * Never throws into the call path. Resolves false when no row could be stored
 * for this call, so a caller that reports to someone (the dialplan hook) can
 * say the record was lost instead of answering success.
 */
export async function cdrStart(opts: {
  callId: string;
  direction: "inbound" | "outbound" | "internal";
  caller: string;
  callee: string;
  did?: string;
  extensionNumber?: string;
  queueNumber?: string;
  dndFlag?: boolean;
}): Promise<boolean> {
  if (open.has(opts.callId)) {
    cdrMetrics.startExisting++;
    return true;
  }

  let dndFlag = !!opts.dndFlag;
  if (!dndFlag && opts.callee) {
    try {
      const { extensions } = await import("../db/schema.js");
      const [ext] = await db
        .select()
        .from(extensions)
        .where(eq(extensions.number, opts.callee))
        .limit(1);
      if (ext?.dnd) dndFlag = true;
    } catch {
      /* ignore */
    }
  }

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${opts.callId}))`);

      const [existing] = await tx
        .select()
        .from(cdr)
        .where(eq(cdr.callId, opts.callId))
        .limit(1);

      if (existing) {
        cdrMetrics.startExisting++;
        if (!existing.endedAt) {
          hydrateOpenFromRow(opts.callId, existing, opts);
        }
        return;
      }

      const startedAt = new Date();
      await tx.insert(cdr).values({
        callId: opts.callId,
        startedAt,
        direction: opts.direction,
        caller: opts.caller,
        callee: opts.callee,
        did: opts.did ?? null,
        extensionNumber: opts.extensionNumber ?? null,
        queueNumber: opts.queueNumber ?? null,
        disposition: "NOANSWER",
        duration: 0,
        billsec: 0,
        dndFlag,
      });
      open.set(opts.callId, {
        startedAt,
        direction: opts.direction,
        caller: opts.caller,
        callee: opts.callee,
        did: opts.did,
        extensionNumber: opts.extensionNumber,
        queueNumber: opts.queueNumber,
      });
      cdrMetrics.startOk++;
    });
    return true;
  } catch (e) {
    cdrMetrics.startErrors++;
    console.warn("[cdr] start failed", (e as Error).message);
    try {
      const [row] = await db
        .select()
        .from(cdr)
        .where(eq(cdr.callId, opts.callId))
        .limit(1);
      if (row && !row.endedAt) {
        hydrateOpenFromRow(opts.callId, row, opts);
        cdrMetrics.startRaceRecovered++;
      }
      // A concurrent start won the race: the call has its row after all.
      return !!row;
    } catch {
      return false;
    }
  }
}

export async function cdrAnswered(callId: string): Promise<void> {
  const mem = open.get(callId);
  if (mem?.answeredAt) {
    cdrMetrics.answeredNoop++;
    return;
  }
  const answeredAt = new Date();
  if (mem) mem.answeredAt = answeredAt;

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${callId}))`);
      const [row] = await tx.select().from(cdr).where(eq(cdr.callId, callId)).limit(1);
      if (!row) return;
      if (row.answeredAt) {
        cdrMetrics.answeredNoop++;
        return;
      }
      // Update by primary key only — never paint multiple historical duplicates.
      await tx
        .update(cdr)
        .set({ answeredAt, disposition: "ANSWERED" })
        .where(eq(cdr.id, row.id));
      cdrMetrics.answeredOk++;
    });
  } catch {
    /* ignore */
  }

  try {
    const { dispatchWebhooks } = await import("./webhooks.js");
    void dispatchWebhooks("call.answered", {
      callId,
      caller: mem?.caller,
      callee: mem?.callee,
      did: mem?.did,
      extension: mem?.extensionNumber,
      queue: mem?.queueNumber,
    });
  } catch {
    /* ignore */
  }
}

/**
 * A call that ran for `secs` seconds cannot have begun later than `secs` before
 * it ended. The dialplan hook creates and answers its row at hang-up, so those
 * stamps are the hang-up time; pull them back to where the measured duration
 * puts them. Half a second of slack keeps a genuine stamp (rounded seconds).
 */
function notLaterThan(at: Date | null | undefined, ended: Date, secs: number): Date {
  const latest = ended.getTime() - secs * 1000;
  return !at || at.getTime() > latest + 500 ? new Date(latest) : at;
}

/** Dialplan often posts duration=0 when CDR(duration) is empty; treat 0 as absent. */
function positiveSec(n: number | undefined | null): number | undefined {
  return n != null && n > 0 ? n : undefined;
}

export async function cdrEnd(
  callId: string,
  disposition?: string,
  overrides?: { billsec?: number; duration?: number },
): Promise<void> {
  const mem = open.get(callId);
  open.delete(callId);

  const endedAt = new Date();
  const timing = (startedAt: Date, answeredAt: Date | undefined) => {
    const wallClock = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000));
    const bill =
      positiveSec(overrides?.billsec) ??
      (answeredAt
        ? Math.max(0, Math.round((endedAt.getTime() - answeredAt.getTime()) / 1000))
        : 0);
    // Never let a zero dialplan duration clobber wall-clock / talk time.
    return { bill, dur: Math.max(positiveSec(overrides?.duration) ?? wallClock, bill) };
  };
  let answeredAt = mem?.answeredAt;
  let { bill: billsec, dur: duration } = timing(mem?.startedAt ?? endedAt, answeredAt);
  let caller = mem?.caller;
  let callee = mem?.callee;
  let direction = mem?.direction;

  let finalized = false;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${callId}))`);
      const [row] = await tx.select().from(cdr).where(eq(cdr.callId, callId)).limit(1);
      if (!row) return;

      const existingBill = row.billsec ?? 0;
      const existingDur = row.duration ?? 0;

      // Finished with talk time: allow a one-shot duration backfill when duration
      // stayed 0 (dialplan posted duration=0 while billsec was enriched).
      if (row.endedAt && existingBill > 0) {
        if (existingDur === 0) {
          // started_at is NOT NULL and this branch has endedAt.
          const rowWall = Math.max(
            0,
            Math.round((row.endedAt.getTime() - row.startedAt.getTime()) / 1000),
          );
          const fixedDur = Math.max(
            positiveSec(overrides?.duration) ?? 0,
            existingBill,
            rowWall,
          );
          if (fixedDur > 0) {
            await tx
              .update(cdr)
              .set({
                duration: fixedDur,
                startedAt: notLaterThan(row.startedAt, row.endedAt, fixedDur),
              })
              .where(and(eq(cdr.id, row.id), eq(cdr.callId, callId)));
            cdrMetrics.endEnriched++;
            return;
          }
        }
        cdrMetrics.endNoopFinished++;
        return;
      }

      // Finished with billsec=0: allow dialplan finalize enrichment once.
      if (row.endedAt && existingBill === 0 && overrides && (overrides.billsec ?? 0) > 0) {
        const enrichBill = overrides.billsec!;
        const rowWall = Math.max(
          0,
          Math.round((row.endedAt.getTime() - row.startedAt.getTime()) / 1000),
        );
        const enrichDur = Math.max(
          positiveSec(overrides.duration) ?? 0,
          positiveSec(row.duration) ?? 0,
          enrichBill,
          rowWall,
        );
        await tx
          .update(cdr)
          .set({
            billsec: enrichBill,
            duration: enrichDur,
            disposition: disposition ?? row.disposition ?? "ANSWERED",
            startedAt: notLaterThan(row.startedAt, row.endedAt, enrichDur),
            answeredAt: notLaterThan(row.answeredAt, row.endedAt, enrichBill),
          })
          .where(and(eq(cdr.id, row.id), eq(cdr.callId, callId)));
        cdrMetrics.endEnriched++;
        return;
      }

      if (row.endedAt) {
        cdrMetrics.endNoopFinished++;
        return;
      }

      if (!mem) {
        // Not opened by this process (API restart, or another call path opened it):
        // the row holds the real start/answer times. Using "now" for both wrote an
        // answered call as NOANSWER with zero duration.
        answeredAt = row.answeredAt ?? undefined;
        ({ bill: billsec, dur: duration } = timing(row.startedAt, answeredAt));
        caller = row.caller ?? undefined;
        callee = row.callee ?? undefined;
        direction = row.direction;
      }

      // Durations measured by the dialplan are the only timing the hang-up
      // hook has: without this every such call is filed at its end time.
      const measured = positiveSec(overrides?.duration) ?? positiveSec(overrides?.billsec);
      const talked = positiveSec(overrides?.billsec);
      await tx
        .update(cdr)
        .set({
          endedAt,
          duration,
          billsec,
          ...(measured ? { startedAt: notLaterThan(row.startedAt, endedAt, duration) } : {}),
          ...(talked ? { answeredAt: notLaterThan(answeredAt, endedAt, talked) } : {}),
          disposition:
            disposition ?? (answeredAt || billsec > 0 ? "ANSWERED" : "NOANSWER"),
        })
        .where(and(eq(cdr.id, row.id), isNull(cdr.endedAt)));
      finalized = true;
      cdrMetrics.endFinalized++;
    });
  } catch (e) {
    cdrMetrics.endErrors++;
    console.warn("[cdr] end failed", (e as Error).message);
  }

  if (finalized) {
    await emitCallEndedOnce(callId, {
      disposition: disposition ?? (answeredAt || billsec > 0 ? "ANSWERED" : "NOANSWER"),
      billsec,
      duration,
      caller,
      callee,
      direction,
    });
  }

  // Unanswered / zero talk: drop empty wavs after first finalize or enrich-noop paths
  if (billsec < 1) {
    try {
      const { discardEmptyRecordingsForCall } = await import("./recording-files.js");
      await discardEmptyRecordingsForCall(callId);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Heal a CDR when a keepable recording (or talk time) proves the stored
 * duration/billsec is wrong — e.g. dialplan posted duration=0, or ChannelDestroyed
 * finalized NOANSWER before the hangup CDR curl.
 */
export async function cdrHealFromRecording(
  callId: string,
  durationSec: number,
): Promise<boolean> {
  if (durationSec < 2) return false;
  try {
    let healed = false;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${callId}))`);
      const [row] = await tx.select().from(cdr).where(eq(cdr.callId, callId)).limit(1);
      if (!row) return;
      const bill = row.billsec ?? 0;
      const dur = row.duration ?? 0;
      const disp = (row.disposition ?? "").toUpperCase();
      const unanswered =
        !disp || disp === "NOANSWER" || disp === "FAILED" || disp === "BUSY";
      // Already has talk time and a positive duration — nothing to fix.
      if (bill > 0 && dur > 0 && !unanswered) return;
      const answeredAt = row.answeredAt ?? row.startedAt ?? new Date();
      const newBill = bill > 0 ? bill : durationSec;
      const rowWall =
        row.startedAt && row.endedAt
          ? Math.max(0, Math.round((row.endedAt.getTime() - row.startedAt.getTime()) / 1000))
          : 0;
      const newDur = Math.max(dur, durationSec, newBill, rowWall);
      if (newBill === bill && newDur === dur && !unanswered) return;
      await tx
        .update(cdr)
        .set({
          disposition: "ANSWERED",
          billsec: newBill,
          duration: newDur,
          answeredAt,
          ...(row.endedAt ? {} : { endedAt: new Date() }),
        })
        .where(eq(cdr.id, row.id));
      healed = true;
      cdrMetrics.endEnriched++;
    });
    return healed;
  } catch {
    return false;
  }
}

/** True if a CDR row is still open in memory (redirected calls awaiting hangup). */
export function cdrIsOpen(callId: string): boolean {
  return open.has(callId);
}

/** Open in-memory CDR count (long-lived open channels). */
export function cdrOpenCount(): number {
  return open.size;
}

/** Reset process-local webhook dedupe (tests only). */
export function __resetCdrWebhookDedupeForTests(): void {
  endedWebhookSent.clear();
}

/** Lower the dedupe memory bound (tests only); pass nothing to restore it. */
export function __setCdrWebhookDedupeCapForTests(cap = 50_000): void {
  endedWebhookCap = cap;
}

/** Snapshot for health / admin integrity. */
export function getCdrMetricsSnapshot(): typeof cdrMetrics & { openCount: number } {
  return { ...cdrMetrics, openCount: open.size };
}
