import { afterAll, describe, expect, it } from "vitest";
import { eq, like } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { cdrEnd, cdrMetrics } from "./cdr.js";

/** cdrEnd against rows this process never opened (finished elsewhere, legacy NULL timings). */
const PREFIX = `cdrcov-${process.pid}-`;
let seq = 0;
const id = () => `${PREFIX}${++seq}`;

async function row(callId: string) {
  const [r] = await db.select().from(cdr).where(eq(cdr.callId, callId));
  return r;
}

afterAll(async () => {
  await db.delete(cdr).where(like(cdr.callId, `${PREFIX}%`));
  await closeDb();
});

describe("cdrEnd on an already finished row", () => {
  it("NULL billsec/duration with only a duration override is a no-op", async () => {
    const c = id();
    const startedAt = new Date(Date.now() - 30_000);
    const endedAt = new Date(Date.now() - 10_000);
    await db.insert(cdr).values({
      callId: c,
      direction: "inbound",
      startedAt,
      endedAt,
      disposition: "NOANSWER",
      billsec: null,
      duration: null,
    });
    const before = cdrMetrics.endNoopFinished;
    await cdrEnd(c, undefined, { duration: 25 });
    expect(cdrMetrics.endNoopFinished).toBe(before + 1);
    expect(await row(c)).toMatchObject({ billsec: null, duration: null, disposition: "NOANSWER" });
  });

  it("talk time with duration 0 and no override backfills duration from wall clock", async () => {
    const c = id();
    const startedAt = new Date(Date.now() - 60_000);
    const endedAt = new Date(startedAt.getTime() + 40_000);
    await db.insert(cdr).values({
      callId: c,
      direction: "outbound",
      startedAt,
      answeredAt: new Date(startedAt.getTime() + 5_000),
      endedAt,
      disposition: "ANSWERED",
      billsec: 12,
      duration: 0,
    });
    const before = cdrMetrics.endEnriched;
    await cdrEnd(c);
    expect(cdrMetrics.endEnriched).toBe(before + 1);
    expect(await row(c)).toMatchObject({ billsec: 12, duration: 40 });
  });
});
