import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, like } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr, extensions } from "../db/schema.js";
import { config } from "../config.js";
import { buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";

const m = vi.hoisted(() => ({ failStart: false }));
vi.mock("../lib/cdr.js", async (orig) => {
  const real = await orig<typeof import("../lib/cdr.js")>();
  return {
    ...real,
    cdrStart: (opts: Parameters<typeof real.cdrStart>[0]) => (m.failStart ? Promise.resolve(false) : real.cdrStart(opts)),
  };
});

/** The dialplan's end-of-call hook must never lose a call record silently. */

let app: FastifyInstance;
let fx: Fixtures;
const tag = `cdring${Date.now().toString(36)}`;
let n = 0;
const callId = () => `${tag}-${n++}`;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await db.delete(cdr).where(like(cdr.callId, `${tag}%`));
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
  m.failStart = false;
});

afterEach(async () => {
  await cleanupActors(fx);
});

const hook = (payload: unknown) =>
  app.inject({
    method: "POST",
    url: "/api/v1/internal/cdr",
    headers: { "x-monosip-internal": config.internalApiSecret },
    payload,
  });
const stored = async (id: string) => (await db.select().from(cdr).where(eq(cdr.callId, id)))[0];

describe("POST /api/v1/internal/cdr", () => {
  it("stores a call whose caller id is longer than an extension number", async () => {
    const id = callId();
    const res = await hook({ callId: id, caller: "+90 555 111 22 33 44", callee: "7201", direction: "inbound", disposition: "ANSWER", billsec: 5, duration: 7 });
    expect(res.statusCode).toBe(200);
    const row = await stored(id);
    expect(row).toMatchObject({ caller: "+90 555 111 22 33 44", callee: "7201", disposition: "ANSWERED", extensionNumber: null });
  });

  it("files the call under the caller only when the caller is an extension", async () => {
    const [ext] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    const own = callId();
    await hook({ callId: own, caller: ext.number, callee: "05321112233", direction: "outbound", disposition: "ANSWER", billsec: 3 });
    expect((await stored(own)).extensionNumber).toBe(ext.number);
    const foreign = callId();
    await hook({ callId: foreign, caller: "4441", callee: ext.number, direction: "inbound", disposition: "NOANSWER" });
    expect((await stored(foreign)).extensionNumber).toBeNull();
  });

  it("keeps values that would not fit their column from breaking the record", async () => {
    const id = callId();
    const res = await hook({
      callId: id,
      caller: `"${"A".repeat(90)}" <05321112233>`,
      callee: "9".repeat(80),
      extension: "PJSIP/123456789012345678901234",
      disposition: "BUSY",
    });
    expect(res.statusCode).toBe(200);
    const row = await stored(id);
    expect(row.caller).toHaveLength(64);
    expect(row.callee).toHaveLength(64);
    expect(row.extensionNumber).toBeNull();
    // The same goes for the update of a call that already has its record.
    const again = await hook({ callId: id, extension: "PJSIP/123456789012345678901234", disposition: "BUSY" });
    expect(again.json()).toEqual({ ok: true, updated: true });
    expect((await stored(id)).extensionNumber).toBeNull();
    expect((await hook({ callId: "x".repeat(65) })).statusCode).toBe(400);
    expect((await hook({ callId: callId(), queueNumber: "1".repeat(17) })).statusCode).toBe(400);
  });

  it("reports failure when the record could not be stored", async () => {
    m.failStart = true;
    const id = callId();
    const res = await hook({ callId: id, caller: "101", callee: "102", disposition: "ANSWER", billsec: 4 });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/not.*stored/i);
    expect(await stored(id)).toBeUndefined();
  });

  it("records the trunk the dialplan says carried the call, also when it updates an open record", async () => {
    const { trunks } = await import("../db/schema.js");
    const [first] = await db.insert(trunks).values({ name: `${tag}-a`, host: "192.0.2.21" }).returning();
    const [second] = await db.insert(trunks).values({ name: `${tag}-b`, host: "192.0.2.22" }).returning();
    try {
      const id = callId();
      const body = { callId: id, caller: "101", callee: "05321112233", direction: "outbound", disposition: "ANSWERED", billsec: 4 };
      expect((await hook({ ...body, trunk: `trunk_${first!.id.slice(0, 8)}` })).statusCode).toBe(200);
      expect((await stored(id))?.trunkId).toBe(first!.id);
      // A second report for the same call (hangup path) names the trunk used after the failover.
      expect((await hook({ ...body, trunk: `trunk_${second!.id.slice(0, 8)}` })).statusCode).toBe(200);
      expect((await stored(id))?.trunkId).toBe(second!.id);
      // No trunk named (internal call): the field is left as it was.
      expect((await hook({ ...body, trunk: "" })).statusCode).toBe(200);
      expect((await stored(id))?.trunkId).toBe(second!.id);
    } finally {
      await db.delete(trunks).where(like(trunks.name, `${tag}-%`));
    }
  });
});
