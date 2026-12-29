import { afterAll, afterEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { extensions, lastDialAttempts, missedCalls } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { findReturnTarget } from "./flow-runtime.js";

/** Return-to-caller target selection against real Postgres ordering and filtering. */

const CALLER = "05559990001";
const EXT_A = "7781";
const EXT_B = "7782";
const DID = "7790"; // short DID: digits-only, looks like an extension but is not one

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

async function seedExtensions() {
  await db.insert(extensions).values(
    [EXT_A, EXT_B].map((number) => ({ number, name: `Return ${number}`, sipSecretEnc: "x" })),
  );
}

afterEach(async () => {
  await db.delete(missedCalls).where(eq(missedCalls.number, CALLER));
  await db.delete(lastDialAttempts).where(eq(lastDialAttempts.number, CALLER));
  await db.delete(extensions).where(inArray(extensions.number, [EXT_A, EXT_B]));
});

afterAll(closeDb);

describe("findReturnTarget", () => {
  it("picks the latest outbound dial, not an arbitrary older one", async () => {
    await seedExtensions();
    await db.insert(lastDialAttempts).values([
      { extensionNumber: EXT_A, number: CALLER, at: hoursAgo(5) },
      { extensionNumber: EXT_B, number: CALLER, at: hoursAgo(1) },
      { extensionNumber: EXT_A, number: CALLER, at: hoursAgo(3) },
    ]);
    await expect(findReturnTarget(CALLER)).resolves.toBe(EXT_B);
  });

  it("never returns a DID stored as a missed call's target", async () => {
    await seedExtensions();
    await db.insert(missedCalls).values({ number: CALLER, target: DID, status: "pending" });
    await expect(findReturnTarget(CALLER)).resolves.toBeNull();
  });

  it("skips a DID row and uses the extension behind it", async () => {
    await seedExtensions();
    await db.insert(missedCalls).values([
      { number: CALLER, target: EXT_A, status: "pending", at: hoursAgo(2) },
      { number: CALLER, target: DID, status: "pending", at: hoursAgo(1) },
    ]);
    await expect(findReturnTarget(CALLER)).resolves.toBe(EXT_A);
  });

  it("prefers the newest pending missed extension over older ones and over dials", async () => {
    await seedExtensions();
    await db.insert(missedCalls).values([
      { number: CALLER, target: EXT_A, status: "pending", at: hoursAgo(4) },
      { number: CALLER, target: EXT_B, status: "pending", at: hoursAgo(1) },
    ]);
    await db.insert(lastDialAttempts).values({ extensionNumber: EXT_A, number: CALLER, at: hoursAgo(0.5) });
    await expect(findReturnTarget(CALLER)).resolves.toBe(EXT_B);
  });

  it("ignores entries older than 12h, returned rows, qcb placeholders and 'unknown' dialers", async () => {
    await seedExtensions();
    await db.insert(missedCalls).values([
      { number: CALLER, target: EXT_A, status: "pending", at: hoursAgo(13) },
      { number: CALLER, target: EXT_B, status: "returned" },
      { number: CALLER, target: `qcb:${EXT_A}`, status: "pending" },
    ]);
    await db.insert(lastDialAttempts).values([
      { extensionNumber: EXT_B, number: CALLER, at: hoursAgo(13) },
      { extensionNumber: "unknown", number: CALLER },
    ]);
    await expect(findReturnTarget(CALLER)).resolves.toBeNull();
  });

  it("falls back to the last dial when the missed target is not an extension", async () => {
    await seedExtensions();
    await db.insert(missedCalls).values({ number: CALLER, target: DID, status: "pending" });
    await db.insert(lastDialAttempts).values({ extensionNumber: EXT_A, number: CALLER });
    await expect(findReturnTarget(CALLER)).resolves.toBe(EXT_A);
  });

  it("returns null for an empty caller", async () => {
    await expect(findReturnTarget("")).resolves.toBeNull();
  });
});
