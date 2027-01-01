import { afterAll, describe, expect, it, vi } from "vitest";
import { eq, like } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { cdrAnswered, cdrEnd, cdrStart } from "./cdr.js";

/**
 * The dialplan hang-up hook opens, answers and closes its row in one go, with
 * only the measured duration/billsec to say when the call really happened.
 */

const PREFIX = `cdrt-${process.pid}-`;
let seq = 0;
const id = () => `${PREFIX}${++seq}`;

async function row(callId: string) {
  const [r] = await db.select().from(cdr).where(eq(cdr.callId, callId));
  return r;
}

const secs = (later: Date | null, earlier: Date | null) =>
  Math.round((later!.getTime() - earlier!.getTime()) / 1000);

afterAll(async () => {
  await db.delete(cdr).where(like(cdr.callId, `${PREFIX}%`));
  await closeDb();
});

describe("call times of a row written at hang-up", () => {
  it("an answered call starts duration seconds, and is answered billsec seconds, before its end", async () => {
    const c = id();
    expect(await cdrStart({ callId: c, direction: "internal", caller: "7201", callee: "7202" })).toBe(true);
    await cdrAnswered(c);
    await cdrEnd(c, "ANSWERED", { billsec: 50, duration: 60 });
    const r = await row(c);
    expect(r).toMatchObject({ billsec: 50, duration: 60, disposition: "ANSWERED" });
    expect(secs(r.endedAt, r.startedAt)).toBe(60);
    expect(secs(r.endedAt, r.answeredAt)).toBe(50);
  });

  it("an unanswered call starts duration seconds before its end and has no answer time", async () => {
    const c = id();
    await cdrStart({ callId: c, direction: "internal", caller: "7201", callee: "7202" });
    await cdrEnd(c, "NOANSWER", { billsec: 0, duration: 25 });
    const r = await row(c);
    expect(secs(r.endedAt, r.startedAt)).toBe(25);
    expect(r.answeredAt).toBeNull();
  });

  it("only talk time reported: the start is at least that far back", async () => {
    const c = id();
    await cdrStart({ callId: c, direction: "internal", caller: "7201", callee: "7202" });
    await cdrEnd(c, "ANSWERED", { billsec: 12 });
    const r = await row(c);
    expect(secs(r.endedAt, r.startedAt)).toBe(12);
    expect(secs(r.endedAt, r.answeredAt)).toBe(12);
  });

  it("times recorded while the call was live are kept", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = new Date("2026-05-01T10:00:00.000Z");
      vi.setSystemTime(t0);
      const c = id();
      await cdrStart({ callId: c, direction: "inbound", caller: "0532", callee: "101" });
      vi.setSystemTime(new Date(t0.getTime() + 10_000));
      await cdrAnswered(c);
      vi.setSystemTime(new Date(t0.getTime() + 40_200));
      await cdrEnd(c, "ANSWERED", { billsec: 30, duration: 40 });
      const r = await row(c);
      expect(r.startedAt.toISOString()).toBe("2026-05-01T10:00:00.000Z");
      expect(r.answeredAt!.toISOString()).toBe("2026-05-01T10:00:10.000Z");
      expect(r.endedAt!.toISOString()).toBe("2026-05-01T10:00:40.200Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a finished row enriched later gets its answer and start from the row's own end", async () => {
    const c = id();
    await cdrStart({ callId: c, direction: "inbound", caller: "0532", callee: "101" });
    await cdrEnd(c);
    const closed = await row(c);
    expect(closed.billsec).toBe(0);
    await cdrEnd(c, "ANSWERED", { billsec: 8, duration: 20 });
    const r = await row(c);
    expect(r).toMatchObject({ billsec: 8, duration: 20 });
    expect(r.endedAt!.getTime()).toBe(closed.endedAt!.getTime());
    expect(secs(r.endedAt, r.startedAt)).toBe(20);
    expect(secs(r.endedAt, r.answeredAt)).toBe(8);
  });

  it("a duration backfill moves the start back with it", async () => {
    const c = id();
    const ended = new Date();
    await db.insert(cdr).values({
      callId: c,
      startedAt: ended,
      answeredAt: ended,
      endedAt: ended,
      direction: "internal",
      caller: "7201",
      callee: "7202",
      disposition: "ANSWERED",
      billsec: 9,
      duration: 0,
    });
    await cdrEnd(c, "ANSWERED", { billsec: 9, duration: 15 });
    const r = await row(c);
    expect(r.duration).toBe(15);
    expect(secs(r.endedAt, r.startedAt)).toBe(15);
  });
});

describe("cdrStart result", () => {
  it("reports false when the row cannot be stored, and stores nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const c = id();
    // extension_number is varchar(16): Postgres rejects the insert.
    const stored = await cdrStart({
      callId: c,
      direction: "inbound",
      caller: "0532",
      callee: "101",
      extensionNumber: "+90 555 111 22 33 44",
    });
    expect(stored).toBe(false);
    expect(await row(c)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[cdr] start failed", expect.any(String));
    warn.mockRestore();
  });

  it("reports true for a call that already has its row", async () => {
    const c = id();
    expect(await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "101" })).toBe(true);
    expect(await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "101" })).toBe(true);
    await cdrEnd(c);
    expect(await cdrStart({ callId: c, direction: "inbound", caller: "1", callee: "101" })).toBe(true);
  });
});
