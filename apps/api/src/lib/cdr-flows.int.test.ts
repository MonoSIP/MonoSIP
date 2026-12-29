import { afterAll, afterEach, describe, expect, it } from "vitest";
import { eq, inArray, like } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr, extensions } from "../db/schema.js";
import { encrypt } from "./crypto.js";
import { closeDb } from "../test/helpers.js";
import {
  __resetCdrWebhookDedupeForTests,
  __setCdrWebhookDedupeCapForTests,
  cdrAnswered,
  cdrEnd,
  cdrHealFromRecording,
  cdrIsOpen,
  cdrMetrics,
  cdrOpenCount,
  cdrStart,
  getCdrMetricsSnapshot,
} from "./cdr.js";

/**
 * CDR lifecycle against real rows: start / answer / end, rows opened by
 * another process (API restart), dialplan enrichment and recording heal.
 */

const PREFIX = `cdrf-${process.pid}-`;
let seq = 0;
const id = () => `${PREFIX}${++seq}`;
const extIds: string[] = [];

async function row(callId: string) {
  const [r] = await db.select().from(cdr).where(eq(cdr.callId, callId));
  return r;
}

afterEach(() => {
  __setCdrWebhookDedupeCapForTests();
});

afterAll(async () => {
  await db.delete(cdr).where(like(cdr.callId, `${PREFIX}%`));
  if (extIds.length) await db.delete(extensions).where(inArray(extensions.id, extIds));
  await closeDb();
});

describe("cdrStart", () => {
  it("opens a NOANSWER row, flags a DND callee and is idempotent in memory", async () => {
    const [e] = await db
      .insert(extensions)
      .values({ number: "9301", name: "dnd", sipSecretEnc: encrypt("x"), dnd: true })
      .returning();
    extIds.push(e.id);
    const c = id();
    const before = cdrMetrics.startExisting;
    await cdrStart({ callId: c, direction: "inbound", caller: "0532", callee: "9301", did: "212" });
    expect(cdrIsOpen(c)).toBe(true);
    expect(cdrOpenCount()).toBeGreaterThan(0);
    const r = await row(c);
    expect(r).toMatchObject({ disposition: "NOANSWER", dndFlag: true, did: "212", billsec: 0 });
    await cdrStart({ callId: c, direction: "inbound", caller: "0532", callee: "9301" });
    expect(cdrMetrics.startExisting).toBe(before + 1);
    await cdrEnd(c);
  });

  it("keeps an explicit DND flag and an empty callee without lookup", async () => {
    const c = id();
    await cdrStart({ callId: c, direction: "internal", caller: "101", callee: "", dndFlag: true });
    expect((await row(c)).dndFlag).toBe(true);
    await cdrEnd(c);
  });

  it("resumes a row another process left open, but not a finished one", async () => {
    const open = id();
    const done = id();
    await db.insert(cdr).values([
      { callId: open, direction: "outbound", caller: null, callee: null, startedAt: new Date() },
      { callId: done, direction: "outbound", caller: "1", callee: "2", startedAt: new Date(), endedAt: new Date() },
    ]);
    await cdrStart({ callId: open, direction: "outbound", caller: "101", callee: "0532", queueNumber: "600" });
    expect(cdrIsOpen(open)).toBe(true);
    await cdrStart({ callId: done, direction: "outbound", caller: "101", callee: "0532" });
    expect(cdrIsOpen(done)).toBe(false);
    await cdrEnd(open);
  });

  it("recovers when the insert fails (call id too long) without crashing the call", async () => {
    const c = `${PREFIX}${"x".repeat(80)}`;
    const errs = cdrMetrics.startErrors;
    await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "" });
    expect(cdrMetrics.startErrors).toBe(errs + 1);
    expect(cdrIsOpen(c)).toBe(false);
  });
});

describe("cdrAnswered", () => {
  it("marks answered once and ignores repeats in memory and in the DB", async () => {
    const c = id();
    await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "" });
    await cdrAnswered(c);
    expect((await row(c)).disposition).toBe("ANSWERED");
    const noop = cdrMetrics.answeredNoop;
    await cdrAnswered(c);
    expect(cdrMetrics.answeredNoop).toBe(noop + 1);
    await cdrEnd(c);
  });

  it("does nothing for an unknown call and skips an already-answered row not in memory", async () => {
    await cdrAnswered(id());
    const c = id();
    await db.insert(cdr).values({ startedAt: new Date(), callId: c, direction: "inbound", answeredAt: new Date() });
    const noop = cdrMetrics.answeredNoop;
    await cdrAnswered(c);
    expect(cdrMetrics.answeredNoop).toBe(noop + 1);
  });
});

describe("cdrEnd", () => {
  it("finalizes talk time from the in-memory answer time", async () => {
    const c = id();
    await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "" });
    await cdrAnswered(c);
    await cdrEnd(c);
    const r = await row(c);
    expect(r.endedAt).not.toBeNull();
    expect(r.disposition).toBe("ANSWERED");
  });

  it("uses the row's start/answer times for a call this process did not open", async () => {
    // Regression: after an API restart the in-memory map is empty; cdrEnd used
    // "now" for both and wrote an answered 60 s call as NOANSWER, 0 s.
    const c = id();
    const now = Date.now();
    await db.insert(cdr).values({
      callId: c,
      direction: "inbound",
      caller: "05321112233",
      callee: "101",
      startedAt: new Date(now - 60_000),
      answeredAt: new Date(now - 30_000),
    });
    await cdrEnd(c);
    const r = await row(c);
    expect(r.disposition).toBe("ANSWERED");
    expect(r.billsec).toBeGreaterThanOrEqual(29);
    expect(r.billsec).toBeLessThanOrEqual(32);
    expect(r.duration).toBeGreaterThanOrEqual(59);
  });

  it("a never-answered call not in memory keeps its ring time as duration", async () => {
    const c = id();
    await db.insert(cdr).values({ callId: c, direction: "inbound", startedAt: new Date(Date.now() - 20_000) });
    await cdrEnd(c, "BUSY");
    const r = await row(c);
    expect(r).toMatchObject({ disposition: "BUSY", billsec: 0 });
    expect(r.duration).toBeGreaterThanOrEqual(19);
  });

  it("does nothing for an unknown call id", async () => {
    await expect(cdrEnd(id())).resolves.toBeUndefined();
  });

  it("backfills a zero duration on a finished call from the dialplan duration", async () => {
    const c = id();
    const start = new Date(Date.now() - 5000);
    await db.insert(cdr).values({
      callId: c,
      direction: "internal",
      startedAt: start,
      endedAt: start,
      billsec: 12,
      duration: 0,
      disposition: "ANSWERED",
    });
    await cdrEnd(c, "ANSWER", { duration: 40 });
    expect((await row(c)).duration).toBe(40);
  });

  it("enriches a finished billsec=0 row once with dialplan talk time", async () => {
    const c = id();
    await db.insert(cdr).values({
      startedAt: new Date(),
      callId: c,
      direction: "internal",
      endedAt: new Date(),
      billsec: 0,
      duration: 3,
      disposition: "NOANSWER",
    });
    await cdrEnd(c, undefined, { billsec: 20 });
    const r = await row(c);
    expect(r).toMatchObject({ billsec: 20, duration: 20, disposition: "NOANSWER" });
    expect(r.answeredAt).not.toBeNull();

    const c2 = id();
    await db.insert(cdr).values({ startedAt: new Date(), callId: c2, direction: "internal", endedAt: new Date(), billsec: 0, disposition: null });
    await cdrEnd(c2, undefined, { billsec: 9, duration: 15 });
    expect(await row(c2)).toMatchObject({ billsec: 9, duration: 15, disposition: "ANSWERED" });
  });

  it("a finished row without talk time ignores a plain retry", async () => {
    const c = id();
    await db.insert(cdr).values({ startedAt: new Date(), callId: c, direction: "internal", endedAt: new Date(), billsec: 0 });
    const noop = cdrMetrics.endNoopFinished;
    await cdrEnd(c, "NOANSWER");
    expect(cdrMetrics.endNoopFinished).toBe(noop + 1);
  });

  it("emits call.ended once per call, and the dedupe set stays bounded", async () => {
    __resetCdrWebhookDedupeForTests();
    __setCdrWebhookDedupeCapForTests(1);
    const emitted = cdrMetrics.endedWebhookEmitted;
    for (let i = 0; i < 3; i++) {
      const c = id();
      await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "" });
      await cdrEnd(c, "NOANSWER");
    }
    expect(cdrMetrics.endedWebhookEmitted).toBe(emitted + 3);
    expect(getCdrMetricsSnapshot().openCount).toBe(cdrOpenCount());
  });
});

describe("call.ended dedupe", () => {
  it("does not emit call.ended twice for the same call id", async () => {
    __resetCdrWebhookDedupeForTests();
    const c = id();
    await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "" });
    await cdrEnd(c);
    // A second lifecycle on the same id (row replaced) finalizes again but must not re-notify.
    await db.delete(cdr).where(eq(cdr.callId, c));
    await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "" });
    const deduped = cdrMetrics.endedWebhookDeduped;
    await cdrEnd(c);
    expect(cdrMetrics.endedWebhookDeduped).toBe(deduped + 1);
  });
});

describe("cdrHealFromRecording", () => {
  it("ignores very short recordings and unknown calls", async () => {
    expect(await cdrHealFromRecording(id(), 1)).toBe(false);
    expect(await cdrHealFromRecording(id(), 30)).toBe(false);
  });

  it("turns a NOANSWER row with a real recording into an answered call", async () => {
    const c = id();
    const start = new Date(Date.now() - 50_000);
    await db.insert(cdr).values({
      callId: c,
      direction: "inbound",
      startedAt: start,
      disposition: "NOANSWER",
    });
    expect(await cdrHealFromRecording(c, 30)).toBe(true);
    const r = await row(c);
    expect(r).toMatchObject({ disposition: "ANSWERED", billsec: 30 });
    expect(r.answeredAt?.getTime()).toBe(start.getTime());
    expect(r.endedAt).not.toBeNull();
  });

  it("fixes a zero duration but leaves a healthy answered row alone", async () => {
    const c = id();
    const end = new Date();
    await db.insert(cdr).values({
      callId: c,
      direction: "inbound",
      startedAt: new Date(end.getTime() - 10_000),
      endedAt: end,
      answeredAt: end,
      billsec: 8,
      duration: 0,
      disposition: "ANSWERED",
    });
    expect(await cdrHealFromRecording(c, 5)).toBe(true);
    expect((await row(c)).duration).toBe(10);
    expect(await cdrHealFromRecording(c, 5)).toBe(false);
  });

  it("does not rewrite an answered row whose numbers already cover the recording", async () => {
    const c = id();
    await db.insert(cdr).values({
      startedAt: new Date(),
      callId: c,
      direction: "inbound",
      billsec: 0,
      duration: 50,
      disposition: "ANSWERED",
    });
    expect(await cdrHealFromRecording(c, 50)).toBe(true);
    expect(await row(c)).toMatchObject({ billsec: 50, duration: 50 });
  });

  it("heals a row with no disposition at all", async () => {
    const c = id();
    await db.insert(cdr).values({ startedAt: new Date(), callId: c, direction: "inbound", disposition: null, billsec: 0, duration: 0 });
    expect(await cdrHealFromRecording(c, 7)).toBe(true);
    expect(await row(c)).toMatchObject({ disposition: "ANSWERED", billsec: 7, duration: 7 });
  });
});
