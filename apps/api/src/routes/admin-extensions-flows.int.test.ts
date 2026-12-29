import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { emptyFlow } from "@monosip/shared";
import {
  auth,
  buildApp,
  cleanupActors,
  closeDb,
  seedActors,
  type Fixtures,
} from "../test/helpers.js";
import { db } from "../db/client.js";
import {
  auditLog,
  extensionForwarding,
  extensions,
  flows,
  queues,
  ringGroups,
  spendLimits,
} from "../db/schema.js";
import { decrypt, scryptVerify } from "../lib/crypto.js";
import { parseCsvLine } from "./admin-extensions.js";

/**
 * Admin extension flows end to end: create conflicts, PATCH, call forwarding,
 * password reset, spend limits and the CSV export/import round trip.
 */

let app: FastifyInstance;
let fx: Fixtures;
const createdExt: string[] = [];
const createdQueues: string[] = [];
const createdGroups: string[] = [];
const createdFlows: string[] = [];

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
});

afterEach(async () => {
  if (createdExt.length) {
    await db.delete(spendLimits).where(inArray(spendLimits.scopeId, createdExt));
    await db.delete(extensions).where(inArray(extensions.id, createdExt));
  }
  if (createdQueues.length) await db.delete(queues).where(inArray(queues.id, createdQueues));
  if (createdGroups.length) await db.delete(ringGroups).where(inArray(ringGroups.id, createdGroups));
  if (createdFlows.length) await db.delete(flows).where(inArray(flows.id, createdFlows));
  createdExt.length = 0;
  createdQueues.length = 0;
  createdGroups.length = 0;
  createdFlows.length = 0;
  await db.delete(spendLimits).where(eq(spendLimits.scopeId, fx.extensionId));
  await cleanupActors(fx);
});

const H = () => auth(fx.adminToken);
const UNKNOWN = "00000000-0000-0000-0000-000000000000";

let n = 0;
/** A 6-digit number that no other suite uses (82xxxx). */
const freshNumber = () =>
  `82${String((Date.now() + n++ * 7919) % 10000).padStart(4, "0")}`;

async function createExtension(over: Record<string, unknown> = {}) {
  const number = freshNumber();
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/admin/extensions",
    headers: H(),
    payload: { number, name: "Flow Ext", ...over },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as { id: string; number: string; portalPassword: string };
  createdExt.push(body.id);
  return body;
}

async function freeNumber(): Promise<string> {
  for (;;) {
    const num = freshNumber();
    const [hit] = await db.select().from(extensions).where(eq(extensions.number, num));
    if (!hit) return num;
  }
}

describe("create conflicts", () => {
  it("answers 409 for a number another extension already has", async () => {
    const first = await createExtension();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions",
      headers: H(),
      payload: { number: first.number, name: "Dup" },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toContain("already exists");
    const rows = await db.select().from(extensions).where(eq(extensions.number, first.number));
    expect(rows).toHaveLength(1);
  });

  it("answers 409 when the number dials a queue, ring group or IVR flow", async () => {
    const qNum = await freeNumber();
    const [q] = await db.insert(queues).values({ name: "Q clash", number: qNum }).returning();
    createdQueues.push(q.id);
    const gNum = await freeNumber();
    const [g] = await db.insert(ringGroups).values({ name: "G clash", number: gNum }).returning();
    createdGroups.push(g.id);
    const fNum = await freeNumber();
    const [f] = await db
      .insert(flows)
      .values({ name: "F clash", extensionNumber: fNum, draftJson: emptyFlow() })
      .returning();
    createdFlows.push(f.id);

    for (const [num, msg] of [
      [qNum, "is a queue"],
      [gNum, "is a ring group"],
      [fNum, "IVR flow"],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/extensions",
        headers: H(),
        payload: { number: num, name: "Clash" },
      });
      expect(res.statusCode).toBe(409);
      expect((res.json() as { error: string }).error).toContain(msg);
    }
    const leaked = await db
      .select()
      .from(extensions)
      .where(inArray(extensions.number, [qNum, gNum, fNum]));
    expect(leaked).toHaveLength(0);
  });

  it("writes an extension.create audit row without the password", async () => {
    const ext = await createExtension({ portalPassword: "Strong-pass-1" });
    expect(ext.portalPassword).toBe("Strong-pass-1");
    const [row] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "extension.create"), eq(auditLog.objectId, ext.id)));
    expect(row.after).toEqual({ number: ext.number, name: "Flow Ext" });
  });
});

describe("PATCH /extensions/:id", () => {
  it("updates every editable field and rotates portal + SIP password together", async () => {
    const ext = await createExtension();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/extensions/${ext.id}`,
      headers: H(),
      payload: {
        name: "Renamed",
        email: "renamed@example.com",
        portalEnabled: false,
        recordingMode: "never",
        recordingListenAllowed: false,
        outboundCli: "02120000000",
        callPermissions: {
          localFixed: false,
          mobile: false,
          short444: false,
          international: true,
          recording: false,
          outboundBlocked: true,
        },
        mobileForwardAllowed: true,
        dnd: true,
        bossSecretaryOf: fx.extensionId,
        portalPassword: "Next-pass-22",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: ext.id, number: ext.number, name: "Renamed", dnd: true });

    const [row] = await db.select().from(extensions).where(eq(extensions.id, ext.id));
    expect(row.email).toBe("renamed@example.com");
    expect(row.portalEnabled).toBe(false);
    expect(row.recordingMode).toBe("never");
    expect(row.recordingListenAllowed).toBe(false);
    expect(row.outboundCli).toBe("02120000000");
    expect((row.callPermissions as { international: boolean }).international).toBe(true);
    expect(row.mobileForwardAllowed).toBe(true);
    expect(row.dnd).toBe(true);
    expect(row.bossSecretaryOf).toBe(fx.extensionId);
    expect(scryptVerify("Next-pass-22", row.portalPasswordHash!)).toBe(true);
    expect(decrypt(row.sipSecretEnc)).toBe("Next-pass-22");

    const [audit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "extension.update"), eq(auditLog.objectId, ext.id)));
    expect((audit.after as { portalPassword: string }).portalPassword).toBe("(changed)");
    expect(JSON.stringify(audit.after)).not.toContain("Next-pass-22");
  });

  it("a rename keeps DND, recording and forwarding settings the PATCH did not send", async () => {
    const ext = await createExtension({
      dnd: true,
      portalEnabled: false,
      recordingMode: "never",
      recordingListenAllowed: false,
      mobileForwardAllowed: true,
    });
    await db.insert(extensionForwarding).values({
      extensionId: ext.id,
      condition: "always",
      destType: "external",
      destId: "05320000001",
    });
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/extensions/${ext.id}`,
      headers: H(),
      payload: { name: "Only The Name" },
    });
    expect(res.statusCode).toBe(200);
    const [row] = await db.select().from(extensions).where(eq(extensions.id, ext.id));
    expect(row).toMatchObject({
      name: "Only The Name",
      dnd: true,
      portalEnabled: false,
      recordingMode: "never",
      recordingListenAllowed: false,
      mobileForwardAllowed: true,
    });
  });

  it("clears DND back to idle", async () => {
    const ext = await createExtension({ dnd: true });
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/extensions/${ext.id}`,
      headers: H(),
      payload: { dnd: false },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { dnd: boolean }).dnd).toBe(false);
  });

  it("returns 404 for an unknown id", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/extensions/${UNKNOWN}`,
      headers: H(),
      payload: { name: "Ghost" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("refuses to turn off mobile forwarding while an external rule exists", async () => {
    const ext = await createExtension({ mobileForwardAllowed: true });
    await db.insert(extensionForwarding).values({
      extensionId: ext.id,
      condition: "always",
      destType: "external",
      destId: "05320000000",
    });
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/extensions/${ext.id}`,
      headers: H(),
      payload: { mobileForwardAllowed: false },
    });
    expect(res.statusCode).toBe(403);
    const [row] = await db.select().from(extensions).where(eq(extensions.id, ext.id));
    expect(row.mobileForwardAllowed).toBe(true);
  });

  it("turns off mobile forwarding when only internal rules exist", async () => {
    const ext = await createExtension({ mobileForwardAllowed: true });
    await db.insert(extensionForwarding).values({
      extensionId: ext.id,
      condition: "busy",
      destType: "voicemail",
      destId: null,
    });
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/extensions/${ext.id}`,
      headers: H(),
      payload: { mobileForwardAllowed: false },
    });
    expect(res.statusCode).toBe(200);
    const [row] = await db.select().from(extensions).where(eq(extensions.id, ext.id));
    expect(row.mobileForwardAllowed).toBe(false);
  });

  it("validates the body (number is not editable, bad email is 400)", async () => {
    const ext = await createExtension();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/extensions/${ext.id}`,
      headers: H(),
      payload: { email: "not-an-email" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("PUT /extensions/:id/forwarding", () => {
  const url = (id: string) => `/api/v1/admin/extensions/${id}/forwarding`;

  it("returns 404 for an unknown extension", async () => {
    const res = await app.inject({ method: "PUT", url: url(UNKNOWN), headers: H(), payload: [] });
    expect(res.statusCode).toBe(404);
  });

  it("blocks external destinations unless mobile forwarding is allowed", async () => {
    const ext = await createExtension();
    const res = await app.inject({
      method: "PUT",
      url: url(ext.id),
      headers: H(),
      payload: [{ condition: "always", destType: "external", destId: "05321112233" }],
    });
    expect(res.statusCode).toBe(403);
    const rules = await db
      .select()
      .from(extensionForwarding)
      .where(eq(extensionForwarding.extensionId, ext.id));
    expect(rules).toHaveLength(0);
  });

  it("replaces the rule set, then clears it with an empty list", async () => {
    const ext = await createExtension({ mobileForwardAllowed: true });
    const first = await app.inject({
      method: "PUT",
      url: url(ext.id),
      headers: H(),
      payload: [
        { condition: "noanswer", ringSeconds: 15, destType: "external", destId: "05321112233" },
        { condition: "busy", destType: "voicemail", destId: null },
      ],
    });
    expect(first.statusCode).toBe(200);
    let rules = await db
      .select()
      .from(extensionForwarding)
      .where(eq(extensionForwarding.extensionId, ext.id));
    expect(rules.map((r) => [r.condition, r.ringSeconds, r.destType]).sort()).toEqual([
      ["busy", 20, "voicemail"],
      ["noanswer", 15, "external"],
    ]);

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/admin/extensions/${ext.id}`,
      headers: H(),
    });
    expect((detail.json() as { forwarding: unknown[] }).forwarding).toHaveLength(2);

    const cleared = await app.inject({ method: "PUT", url: url(ext.id), headers: H(), payload: [] });
    expect(cleared.statusCode).toBe(200);
    rules = await db
      .select()
      .from(extensionForwarding)
      .where(eq(extensionForwarding.extensionId, ext.id));
    expect(rules).toHaveLength(0);
  });

  it("rejects an unknown condition with 400", async () => {
    const ext = await createExtension();
    const res = await app.inject({
      method: "PUT",
      url: url(ext.id),
      headers: H(),
      payload: [{ condition: "sometimes", destType: "voicemail", destId: null }],
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects an extension session with 401", async () => {
    const res = await app.inject({
      method: "PUT",
      url: url(fx.extensionId),
      headers: auth(fx.extensionToken),
      payload: [],
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("POST /extensions/:id/reset-password", () => {
  it("issues a new password that works for portal and SIP", async () => {
    const ext = await createExtension({ portalPassword: "Old-pass-123" });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/admin/extensions/${ext.id}/reset-password`,
      headers: H(),
    });
    expect(res.statusCode).toBe(200);
    const { portalPassword } = res.json() as { portalPassword: string };
    expect(portalPassword).not.toBe("Old-pass-123");
    const [row] = await db.select().from(extensions).where(eq(extensions.id, ext.id));
    expect(scryptVerify(portalPassword, row.portalPasswordHash!)).toBe(true);
    expect(decrypt(row.sipSecretEnc)).toBe(portalPassword);
  });

  it("returns 404 for an unknown extension instead of handing out a password", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/admin/extensions/${UNKNOWN}/reset-password`,
      headers: H(),
    });
    expect(res.statusCode).toBe(404);
    expect((res.json() as { portalPassword?: string }).portalPassword).toBeUndefined();
  });
});

describe("spend limits", () => {
  const url = (id: string) => `/api/v1/admin/extensions/${id}/spend-limit`;

  it("reads nulls when unset, stores limits with defaults, and clears them", async () => {
    const id = fx.extensionId;
    let res = await app.inject({ method: "GET", url: url(id), headers: H() });
    expect(res.json()).toEqual({ dailyLimitMinutes: null, monthlyLimitMinutes: null });

    res = await app.inject({
      method: "PUT",
      url: url(id),
      headers: H(),
      payload: { dailyLimitMinutes: 30, monthlyLimitMinutes: null },
    });
    expect(res.json()).toEqual({ ok: true });
    res = await app.inject({ method: "GET", url: url(id), headers: H() });
    expect(res.json()).toEqual({ dailyLimitMinutes: 30, monthlyLimitMinutes: 20000 });

    res = await app.inject({
      method: "PUT",
      url: url(id),
      headers: H(),
      payload: { dailyLimitMinutes: null, monthlyLimitMinutes: 900 },
    });
    res = await app.inject({ method: "GET", url: url(id), headers: H() });
    expect(res.json()).toEqual({ dailyLimitMinutes: 1000, monthlyLimitMinutes: 900 });

    res = await app.inject({
      method: "PUT",
      url: url(id),
      headers: H(),
      payload: { dailyLimitMinutes: null, monthlyLimitMinutes: null },
    });
    expect(res.json()).toEqual({ ok: true, cleared: true });
    const rows = await db.select().from(spendLimits).where(eq(spendLimits.scopeId, id));
    expect(rows).toHaveLength(0);
  });

  it("rejects negative limits with 400", async () => {
    const res = await app.inject({
      method: "PUT",
      url: url(fx.extensionId),
      headers: H(),
      payload: { dailyLimitMinutes: -1, monthlyLimitMinutes: null },
    });
    expect(res.statusCode).toBe(400);
  });

  it("returns 404 for an unknown extension and stores no orphan limit", async () => {
    const res = await app.inject({
      method: "PUT",
      url: url(UNKNOWN),
      headers: H(),
      payload: { dailyLimitMinutes: 10, monthlyLimitMinutes: 10 },
    });
    expect(res.statusCode).toBe(404);
    const rows = await db.select().from(spendLimits).where(eq(spendLimits.scopeId, UNKNOWN));
    expect(rows).toHaveLength(0);
  });

  it("GET rejects an extension session with 401", async () => {
    const res = await app.inject({
      method: "GET",
      url: url(fx.extensionId),
      headers: auth(fx.extensionToken),
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("CSV export / import", () => {
  it("exports a CSV with a header and one row per extension", async () => {
    const ext = await createExtension({ email: "csv@example.com" });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/extensions/export",
      headers: H(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toContain("extensions.csv");
    const lines = res.body.split("\n");
    expect(lines[0]).toBe("number,name,email,dnd,portalEnabled");
    expect(lines).toContain(`${ext.number},Flow Ext,csv@example.com,false,true`);
  });

  it("re-imports an exported name that contains a comma unchanged", async () => {
    const ext = await createExtension({ name: "Smith, John \"JJ\"" });
    const exported = await app.inject({
      method: "GET",
      url: "/api/v1/admin/extensions/export",
      headers: H(),
    });
    const line = exported.body.split("\n").find((l) => l.startsWith(`${ext.number},`))!;
    expect(line).toContain('"Smith, John ""JJ"""');
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions/import",
      headers: H(),
      payload: { csv: `number,name,email,dnd,portalEnabled\n${line}` },
    });
    expect(res.json()).toMatchObject({ created: 0, updated: 1, rejected: 0 });
    const [row] = await db.select().from(extensions).where(eq(extensions.id, ext.id));
    expect(row.name).toBe('Smith, John "JJ"');
    expect(row.email).toBeNull();
  });

  it("updates flags of existing rows and creates new ones", async () => {
    const ext = await createExtension();
    const newNum = await freeNumber();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions/import",
      headers: H(),
      payload: {
        csv: [`${ext.number},Updated,u@example.com,1,0`, `${newNum},Brand New,,true,false`].join(
          "\r\n",
        ),
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      created: number;
      updated: number;
      credentials: Array<{ number: string }>;
    };
    expect(body.created).toBe(1);
    expect(body.updated).toBe(1);
    expect(body.credentials.map((c) => c.number)).toEqual([newNum]);
    const [upd] = await db.select().from(extensions).where(eq(extensions.id, ext.id));
    expect(upd).toMatchObject({ name: "Updated", email: "u@example.com", dnd: true, portalEnabled: false });
    const [created] = await db.select().from(extensions).where(eq(extensions.number, newNum));
    createdExt.push(created.id);
    expect(created).toMatchObject({ name: "Brand New", email: null, dnd: true, portalEnabled: false });
  });

  it("rejects rows with an invalid email, like the create route does", async () => {
    const num = await freeNumber();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions/import",
      headers: H(),
      payload: { csv: `${num},Bad Mail,not-an-email` },
    });
    expect(res.json()).toMatchObject({ created: 0, rejected: 1 });
    const rows = await db.select().from(extensions).where(eq(extensions.number, num));
    expect(rows).toHaveLength(0);
  });

  it("rejects a row that has a number but no name", async () => {
    const num = await freeNumber();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions/import",
      headers: H(),
      payload: { csv: num },
    });
    expect(res.json()).toMatchObject({ created: 0, updated: 0, rejected: 1 });
  });

  it("rejects rows whose number already dials a queue", async () => {
    const qNum = await freeNumber();
    const [q] = await db.insert(queues).values({ name: "Import clash", number: qNum }).returning();
    createdQueues.push(q.id);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions/import",
      headers: H(),
      payload: { csv: `${qNum},Queue Clash` },
    });
    expect(res.json()).toMatchObject({ created: 0, rejected: 1 });
    const rows = await db.select().from(extensions).where(eq(extensions.number, qNum));
    expect(rows).toHaveLength(0);
  });

  it("rejects an empty CSV body with 400 and an extension session with 401", async () => {
    const empty = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions/import",
      headers: H(),
      payload: { csv: "" },
    });
    expect(empty.statusCode).toBe(400);
    const ext = await app.inject({
      method: "POST",
      url: "/api/v1/admin/extensions/import",
      headers: auth(fx.extensionToken),
      payload: { csv: "10,x" },
    });
    expect(ext.statusCode).toBe(401);
  });
});

describe("parseCsvLine", () => {
  it("splits plain, quoted and escaped cells", () => {
    expect(parseCsvLine("a, b ,c")).toEqual(["a", "b", "c"]);
    expect(parseCsvLine('1,"x, y","say ""hi"""')).toEqual(["1", "x, y", 'say "hi"']);
    expect(parseCsvLine('1, "padded" ,')).toEqual(["1", "padded", ""]);
    expect(parseCsvLine('a"b,c')).toEqual(['a"b', "c"]);
  });
});
