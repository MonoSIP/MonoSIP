import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { emptyFlow } from "@monosip/shared";

// The reload is the slow boundary to Asterisk; here it only records when it
// finished, so a test can tell whether the route waited for it.
const reload = vi.hoisted(() => ({ finished: 0, calls: 0 }));
vi.mock("../asterisk/config-writer.js", async (original) => ({
  ...(await original<typeof import("../asterisk/config-writer.js")>()),
  writeAsteriskConfig: async () => undefined,
  tryReloadAsterisk: async () => {
    reload.calls++;
    await new Promise((r) => setTimeout(r, 40));
    reload.finished++;
    return true;
  },
}));
const dropSipContacts = vi.hoisted(() => vi.fn(async (_aors: string[]) => 0));
vi.mock("../lib/sip-contacts.js", () => ({ dropSipContacts }));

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
  inboundRoutes,
  queueMembers,
  queues,
  ringGroupMembers,
  ringGroups,
  schedules,
  spendLimits,
  webWidgets,
} from "../db/schema.js";
import { CSV_BOM } from "../lib/csv.js";
import { NO_SPEND_LIMIT } from "./admin-extensions.js";

/**
 * Data-integrity contract of the admin extension routes: a delete never leaves
 * something pointing at the removed extension, links and forwarding rules only
 * name things that exist, and a CSV export imports back unchanged.
 */

let app: FastifyInstance;
let fx: Fixtures;
const createdExt: string[] = [];
const cleanups: Array<() => Promise<unknown>> = [];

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
  reload.calls = 0;
  reload.finished = 0;
  dropSipContacts.mockClear();
});

afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
  if (createdExt.length) {
    await db.delete(spendLimits).where(inArray(spendLimits.scopeId, createdExt));
    await db.delete(extensions).where(inArray(extensions.id, createdExt));
  }
  createdExt.length = 0;
  await db.delete(spendLimits).where(eq(spendLimits.scopeId, fx.extensionId));
  await cleanupActors(fx);
});

const H = () => auth(fx.adminToken);
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const base = "/api/v1/admin/extensions";

let n = 0;
/** A 6-digit number that no other suite uses (83xxxx). */
const freshNumber = () => `83${String((Date.now() + n++ * 7919) % 10000).padStart(4, "0")}`;

async function freeNumber(): Promise<string> {
  for (;;) {
    const num = freshNumber();
    const [hit] = await db.select().from(extensions).where(eq(extensions.number, num));
    if (!hit) return num;
  }
}

async function createExtension(over: Record<string, unknown> = {}) {
  const number = await freeNumber();
  const res = await app.inject({
    method: "POST",
    url: base,
    headers: H(),
    payload: { number, name: "Integrity Ext", ...over },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as { id: string; number: string; bossSecretaryOf: string | null };
  createdExt.push(body.id);
  return body;
}

const extRow = async (id: string) =>
  (await db.select().from(extensions).where(eq(extensions.id, id)))[0];

const importCsv = (csv: string) =>
  app.inject({ method: "POST", url: `${base}/import`, headers: H(), payload: { csv } });

const exportCsv = () => app.inject({ method: "GET", url: `${base}/export`, headers: H() });

describe("DELETE /extensions/:id", () => {
  const del = (id: string) => app.inject({ method: "DELETE", url: `${base}/${id}`, headers: H() });

  it("answers 404 for an id that matches nothing", async () => {
    const res = await del(UNKNOWN);
    expect(res.statusCode).toBe(404);
    expect(reload.calls).toBe(0);
    expect((await del("not-a-uuid")).statusCode).toBe(404);
  });

  type User = (ext: { id: string; number: string }) => Promise<string>;
  const users: Array<[string, User]> = [
    [
      "an inbound route",
      async (ext) => {
        const [r] = await db
          .insert(inboundRoutes)
          .values({ did: "83990001", destType: "extension", destId: ext.id })
          .returning();
        cleanups.push(() => db.delete(inboundRoutes).where(eq(inboundRoutes.id, r.id)));
        return "inbound route “DID 83990001”";
      },
    ],
    [
      "a schedule branch",
      async (ext) => {
        const [s] = await db
          .insert(schedules)
          .values({ name: "Integrity hours", closedDestType: "voicemail", closedDestId: ext.id })
          .returning();
        cleanups.push(() => db.delete(schedules).where(eq(schedules.id, s.id)));
        return "schedule “Integrity hours”";
      },
    ],
    [
      "a queue fallback",
      async (ext) => {
        const number = await freeNumber();
        const [q] = await db
          .insert(queues)
          .values({ name: "Integrity queue", number, timeoutDestType: "extension", timeoutDestId: ext.id })
          .returning();
        cleanups.push(() => db.delete(queues).where(eq(queues.id, q.id)));
        return "queue “Integrity queue”";
      },
    ],
    [
      "a ring-group fallback stored by number",
      async (ext) => {
        const number = await freeNumber();
        const [g] = await db
          .insert(ringGroups)
          .values({
            name: "Integrity group",
            number,
            unansweredDestType: "extension",
            unansweredDestId: ext.number,
          })
          .returning();
        cleanups.push(() => db.delete(ringGroups).where(eq(ringGroups.id, g.id)));
        return "ring group “Integrity group”";
      },
    ],
    [
      "a web widget",
      async (ext) => {
        const number = await freeNumber();
        const [w] = await db
          .insert(webWidgets)
          .values({
            publicKey: `integrity-${number}`,
            name: "Integrity widget",
            number,
            destType: "extension",
            destId: ext.id,
          })
          .returning();
        cleanups.push(() => db.delete(webWidgets).where(eq(webWidgets.id, w.id)));
        return "web widget “Integrity widget”";
      },
    ],
    [
      "another extension's forwarding rule",
      async (ext) => {
        const other = await createExtension();
        await db.insert(extensionForwarding).values([
          { extensionId: other.id, condition: "busy", destType: "extension", destId: ext.id },
          { extensionId: other.id, condition: "noanswer", destType: "extension", destId: ext.number },
        ]);
        return `extension “${other.number} Integrity Ext”`;
      },
    ],
    [
      "a secretary covering it",
      async (ext) => {
        const secretary = await createExtension({ bossSecretaryOf: ext.id });
        return `extension “${secretary.number} Integrity Ext”`;
      },
    ],
  ];

  it.each(users)("answers 409 and deletes nothing while %s points at it", async (_what, use) => {
    const ext = await createExtension();
    const label = await use(ext);
    reload.calls = 0;
    const res = await del(ext.id);
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; usedBy: Array<{ type: string; name: string }> };
    expect(body.error).toBe(`Extension ${ext.number} is still used by: ${label}`);
    expect(body.usedBy).toHaveLength(1);
    expect(label).toContain(body.usedBy[0].name);
    expect(await extRow(ext.id)).toBeDefined();
    expect(reload.calls).toBe(0);
    expect(dropSipContacts).not.toHaveBeenCalled();
  });

  it("removes memberships, its own forwarding and its spend limit with it", async () => {
    const ext = await createExtension();
    const other = await createExtension();
    const [q] = await db
      .insert(queues)
      .values({ name: "Integrity members", number: await freeNumber() })
      .returning();
    cleanups.push(() => db.delete(queues).where(eq(queues.id, q.id)));
    const [g] = await db
      .insert(ringGroups)
      .values({ name: "Integrity members", number: await freeNumber() })
      .returning();
    cleanups.push(() => db.delete(ringGroups).where(eq(ringGroups.id, g.id)));
    await db.insert(queueMembers).values({ queueId: q.id, extensionId: ext.id });
    await db.insert(ringGroupMembers).values({ ringGroupId: g.id, extensionId: ext.id });
    // Its own rule pointing elsewhere, and one pointing at its own mailbox, are not "in use".
    await db.insert(extensionForwarding).values([
      { extensionId: ext.id, condition: "busy", destType: "extension", destId: other.id },
      { extensionId: ext.id, condition: "noanswer", destType: "voicemail", destId: ext.id },
    ]);
    await db.insert(spendLimits).values({ scope: "extension", scopeId: ext.id });

    const res = await del(ext.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await extRow(ext.id)).toBeUndefined();
    expect(await db.select().from(queueMembers).where(eq(queueMembers.extensionId, ext.id))).toEqual([]);
    expect(
      await db.select().from(ringGroupMembers).where(eq(ringGroupMembers.extensionId, ext.id)),
    ).toEqual([]);
    expect(
      await db.select().from(extensionForwarding).where(eq(extensionForwarding.extensionId, ext.id)),
    ).toEqual([]);
    expect(await db.select().from(spendLimits).where(eq(spendLimits.scopeId, ext.id))).toEqual([]);
  });

  it("drops the removed extension's registrations once Asterisk has reloaded", async () => {
    const ext = await createExtension();
    reload.calls = 0;
    reload.finished = 0;
    dropSipContacts.mockImplementationOnce(async () => {
      // The endpoint must be gone first, or the phone registers straight back.
      expect(reload.finished).toBe(1);
      return 1;
    });
    const res = await del(ext.id);
    expect(res.statusCode).toBe(200);
    expect(dropSipContacts.mock.calls).toEqual([[[ext.number, `${ext.number}w`]]]);
  });
});

describe("boss / secretary link", () => {
  it("is stored on create", async () => {
    const boss = await createExtension();
    const secretary = await createExtension({ bossSecretaryOf: boss.id });
    expect(secretary.bossSecretaryOf).toBe(boss.id);
    expect((await extRow(secretary.id)).bossSecretaryOf).toBe(boss.id);
  });

  it("create refuses a boss that does not exist and creates nothing", async () => {
    const number = await freeNumber();
    const res = await app.inject({
      method: "POST",
      url: base,
      headers: H(),
      payload: { number, name: "No boss", bossSecretaryOf: UNKNOWN },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "bossSecretaryOf must name another existing extension" });
    expect(await db.select().from(extensions).where(eq(extensions.number, number))).toEqual([]);
  });

  it("update refuses the extension itself and an unknown id, and keeps the stored link", async () => {
    const boss = await createExtension();
    const secretary = await createExtension({ bossSecretaryOf: boss.id });
    for (const bad of [secretary.id, UNKNOWN]) {
      const res = await app.inject({
        method: "PATCH",
        url: `${base}/${secretary.id}`,
        headers: H(),
        payload: { name: "Renamed", bossSecretaryOf: bad },
      });
      expect(res.statusCode).toBe(400);
    }
    expect(await extRow(secretary.id)).toMatchObject({
      name: "Integrity Ext",
      bossSecretaryOf: boss.id,
    });
  });

  it("update stores another extension and clears the link with null", async () => {
    const boss = await createExtension();
    const secretary = await createExtension();
    const patch = (bossSecretaryOf: string | null) =>
      app.inject({
        method: "PATCH",
        url: `${base}/${secretary.id}`,
        headers: H(),
        payload: { bossSecretaryOf },
      });
    expect((await patch(boss.id)).statusCode).toBe(200);
    expect((await extRow(secretary.id)).bossSecretaryOf).toBe(boss.id);
    expect((await patch(null)).statusCode).toBe(200);
    expect((await extRow(secretary.id)).bossSecretaryOf).toBeNull();
  });

  it("an unknown extension is 404 before its body is judged", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `${base}/${UNKNOWN}`,
      headers: H(),
      payload: { bossSecretaryOf: UNKNOWN, mobileForwardAllowed: false },
    });
    expect(res.statusCode).toBe(404);
    expect(reload.calls).toBe(0);
  });
});

describe("spend limit", () => {
  const url = (id: string) => `${base}/${id}/spend-limit`;
  const put = (id: string, payload: unknown) =>
    app.inject({ method: "PUT", url: url(id), headers: H(), payload });
  const get = (id: string) => app.inject({ method: "GET", url: url(id), headers: H() });

  it("a null limit means unlimited for that period and reads back as null", async () => {
    const id = fx.extensionId;
    expect((await put(id, { dailyLimitMinutes: 45, monthlyLimitMinutes: null })).json()).toEqual({
      ok: true,
    });
    expect((await get(id)).json()).toEqual({ dailyLimitMinutes: 45, monthlyLimitMinutes: null });
    const [row] = await db.select().from(spendLimits).where(eq(spendLimits.scopeId, id));
    // Stored as a ceiling no extension can reach, so the outbound check never trips on it.
    expect(row).toMatchObject({ dailyLimitMinutes: 45, monthlyLimitMinutes: NO_SPEND_LIMIT });

    await put(id, { dailyLimitMinutes: null, monthlyLimitMinutes: 900 });
    expect((await get(id)).json()).toEqual({ dailyLimitMinutes: null, monthlyLimitMinutes: 900 });
    expect(await db.select().from(spendLimits).where(eq(spendLimits.scopeId, id))).toHaveLength(1);
  });

  it("reads 404 for an extension that does not exist", async () => {
    expect((await get(UNKNOWN)).statusCode).toBe(404);
    expect((await get("not-a-uuid")).statusCode).toBe(404);
  });
});

describe("a 200 means Asterisk already has the change", () => {
  it("forwarding waits for the reload", async () => {
    const ext = await createExtension();
    reload.calls = 0;
    reload.finished = 0;
    const res = await app.inject({
      method: "PUT",
      url: `${base}/${ext.id}/forwarding`,
      headers: H(),
      payload: [{ condition: "busy", destType: "voicemail", destId: null }],
    });
    expect(res.statusCode).toBe(200);
    expect([reload.calls, reload.finished]).toEqual([1, 1]);
  });

  it("reset-password waits for the reload", async () => {
    const ext = await createExtension();
    reload.calls = 0;
    reload.finished = 0;
    const res = await app.inject({
      method: "POST",
      url: `${base}/${ext.id}/reset-password`,
      headers: H(),
    });
    expect(res.statusCode).toBe(200);
    expect([reload.calls, reload.finished]).toEqual([1, 1]);
  });
});

describe("PUT /extensions/:id/forwarding validates its rules", () => {
  const put = (id: string, payload: unknown) =>
    app.inject({ method: "PUT", url: `${base}/${id}/forwarding`, headers: H(), payload });
  const rulesOf = (id: string) =>
    db.select().from(extensionForwarding).where(eq(extensionForwarding.extensionId, id));

  it("refuses targets that do not exist, naming the problem, and keeps the saved rules", async () => {
    const ext = await createExtension({ mobileForwardAllowed: true });
    const kept = [{ condition: "busy", destType: "voicemail", destId: null }];
    expect((await put(ext.id, kept)).statusCode).toBe(200);
    reload.calls = 0;

    const bad: Array<[Record<string, unknown>, string]> = [
      [{ destType: "extension", destId: UNKNOWN }, "Forward target extension does not exist"],
      [{ destType: "extension", destId: "000000" }, "Forward target extension does not exist"],
      [{ destType: "extension", destId: null }, "Forward target extension does not exist"],
      [{ destType: "voicemail", destId: UNKNOWN }, "Voicemail forward target does not exist"],
      [{ destType: "external", destId: "  " }, "Forward number is required"],
      [{ destType: "queue", destId: "000000" }, "Forward target queue does not exist"],
      [{ destType: "queue", destId: UNKNOWN }, "Forward target queue does not exist"],
      [{ destType: "ring_group", destId: "000000" }, "Forward target ring_group does not exist"],
      [{ destType: "ring_group", destId: UNKNOWN }, "Forward target ring_group does not exist"],
      [{ destType: "flow", destId: "main" }, "Forward target flow does not exist"],
      [{ destType: "flow", destId: UNKNOWN }, "Forward target flow does not exist"],
      [{ destType: "schedule", destId: UNKNOWN }, "Forward target schedule does not exist"],
      [{ destType: "schedule", destId: null }, "Forward target schedule does not exist"],
    ];
    for (const [rule, error] of bad) {
      const res = await put(ext.id, [{ condition: "noanswer", ...rule }]);
      expect([rule, res.statusCode, res.json()]).toEqual([rule, 400, { error }]);
    }
    expect((await rulesOf(ext.id)).map((r) => [r.condition, r.destType])).toEqual([
      ["busy", "voicemail"],
    ]);
    expect(reload.calls).toBe(0);
  });

  it("refuses a forward to the extension itself, by id or by number", async () => {
    const ext = await createExtension();
    for (const destId of [ext.id, ext.number]) {
      const res = await put(ext.id, [{ condition: "always", destType: "extension", destId }]);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "An extension cannot forward to itself" });
    }
    expect(await rulesOf(ext.id)).toEqual([]);
  });

  it("refuses two rules for the same condition", async () => {
    const ext = await createExtension();
    const res = await put(ext.id, [
      { condition: "busy", destType: "voicemail", destId: null },
      { condition: "busy", destType: "hangup", destId: null },
    ]);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Only one forwarding rule per condition (busy)" });
    expect(await rulesOf(ext.id)).toEqual([]);
  });

  it("accepts every kind of target that exists", async () => {
    const ext = await createExtension({ mobileForwardAllowed: true });
    const other = await createExtension();
    const [q] = await db
      .insert(queues)
      .values({ name: "Integrity fwd", number: await freeNumber() })
      .returning();
    cleanups.push(() => db.delete(queues).where(eq(queues.id, q.id)));
    const [g] = await db
      .insert(ringGroups)
      .values({ name: "Integrity fwd", number: await freeNumber() })
      .returning();
    cleanups.push(() => db.delete(ringGroups).where(eq(ringGroups.id, g.id)));
    const [f] = await db
      .insert(flows)
      .values({ name: "Integrity fwd", draftJson: emptyFlow() })
      .returning();
    cleanups.push(() => db.delete(flows).where(eq(flows.id, f.id)));
    const [s] = await db.insert(schedules).values({ name: "Integrity fwd" }).returning();
    cleanups.push(() => db.delete(schedules).where(eq(schedules.id, s.id)));

    const sets: Array<Array<Record<string, unknown>>> = [
      [
        { condition: "always", destType: "extension", destId: other.id },
        { condition: "busy", destType: "extension", destId: other.number },
        { condition: "noanswer", destType: "voicemail", destId: other.id },
        { condition: "chanunavail", destType: "external", destId: "05321112233" },
      ],
      [
        { condition: "always", destType: "queue", destId: q.number },
        { condition: "busy", destType: "queue", destId: q.id },
        { condition: "noanswer", destType: "ring_group", destId: g.number },
        { condition: "chanunavail", destType: "ring_group", destId: g.id },
      ],
      [
        { condition: "always", destType: "flow", destId: f.id },
        { condition: "busy", destType: "schedule", destId: s.id },
        { condition: "noanswer", destType: "hangup", destId: null },
        { condition: "chanunavail", destType: "voicemail", destId: null },
      ],
    ];
    for (const rules of sets) {
      const res = await put(ext.id, rules);
      expect([rules, res.statusCode]).toEqual([rules, 200]);
      expect(await rulesOf(ext.id)).toHaveLength(4);
    }
  });
});

describe("CSV import only touches what the file carries", () => {
  const seeded = async () => {
    const ext = await createExtension({ email: "keep@example.com", dnd: true, portalEnabled: false });
    return ext;
  };

  it("a number,name file renames without resetting e-mail, DND or portal access", async () => {
    const ext = await seeded();
    const res = await importCsv(`number,name\n${ext.number},Renamed`);
    expect(res.json()).toMatchObject({ created: 0, updated: 1, rejected: 0 });
    expect(await extRow(ext.id)).toMatchObject({
      name: "Renamed",
      email: "keep@example.com",
      dnd: true,
      portalEnabled: false,
    });
  });

  it("a short row without a header leaves the missing cells alone too", async () => {
    const ext = await seeded();
    const res = await importCsv(`${ext.number},Short row`);
    expect(res.json()).toMatchObject({ updated: 1, rejected: 0 });
    expect(await extRow(ext.id)).toMatchObject({
      name: "Short row",
      email: "keep@example.com",
      dnd: true,
      portalEnabled: false,
    });
  });

  it("columns are found by their header, in any order and letter case", async () => {
    const ext = await seeded();
    const res = await importCsv(`DND,Name,Number\r\nfalse,Reordered,${ext.number}\r\n`);
    expect(res.json()).toMatchObject({ updated: 1, rejected: 0 });
    expect(await extRow(ext.id)).toMatchObject({
      name: "Reordered",
      email: "keep@example.com",
      dnd: false,
      portalEnabled: false,
    });
  });

  it("an empty flag cell keeps the flag; an empty e-mail cell clears the e-mail", async () => {
    const ext = await seeded();
    const res = await importCsv(`number,name,email,dnd,portalEnabled\n${ext.number},Blank cells,,,`);
    expect(res.json()).toMatchObject({ updated: 1, rejected: 0 });
    expect(await extRow(ext.id)).toMatchObject({
      name: "Blank cells",
      email: null,
      dnd: true,
      portalEnabled: false,
    });
  });

  it("a flag cell that is neither true/1 nor false/0 reads as the column's default", async () => {
    const ext = await seeded();
    const res = await importCsv(`${ext.number},Odd flags,,yes,yes`);
    expect(res.json()).toMatchObject({ updated: 1, rejected: 0 });
    expect(await extRow(ext.id)).toMatchObject({ dnd: false, portalEnabled: true });
  });

  it("refuses a file that is not an extensions CSV instead of reporting nothing imported", async () => {
    const auditsBefore = (await db.select().from(auditLog).where(eq(auditLog.action, "extension.import"))).length;
    for (const csv of ["\n  \r\n", "this is not a csv file at all", '{"a":1}', "name,email\nAli,a@example.com"]) {
      const res = await importCsv(csv);
      expect(res.statusCode, csv).toBe(400);
      expect(res.json()).toEqual({ error: "This is not an extensions CSV file" });
    }
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "extension.import"))).toHaveLength(auditsBefore);
  });

  it("a new extension gets the normal defaults for columns the file lacks", async () => {
    const number = await freeNumber();
    const res = await importCsv(`number,name\n${number},Fresh`);
    expect(res.json()).toMatchObject({ created: 1, rejected: 0 });
    const [row] = await db.select().from(extensions).where(eq(extensions.number, number));
    createdExt.push(row.id);
    expect(row).toMatchObject({ name: "Fresh", email: null, dnd: false, portalEnabled: true });
  });

  it("reads a file that starts with a byte-order mark and holds a quoted multi-cell name", async () => {
    const ext = await seeded();
    const res = await importCsv(`${CSV_BOM}number,name\r\n${ext.number},"Öz, ""Şef"" Çağrı"\r\n`);
    expect(res.json()).toMatchObject({ updated: 1, rejected: 0 });
    expect((await extRow(ext.id)).name).toBe('Öz, "Şef" Çağrı');
  });
});

describe("CSV export", () => {
  it("is UTF-8 with a byte-order mark so spreadsheets show Turkish letters", async () => {
    await createExtension({ name: "Şükrü Öğüt" });
    const res = await exportCsv();
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.rawPayload.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(res.body.startsWith(`${CSV_BOM}number,name,email,dnd,portalEnabled\n`)).toBe(true);
    expect(res.body).toContain("Şükrü Öğüt");
  });

  it("export → import → export is byte-identical and changes no extension", async () => {
    const names = [
      "Çağrı Şükrü Öğüt İıĞğ",
      "Yılmaz, Ayşe",
      'Ali "Reis" Veli',
      "a;b;c",
      "=SUM(1+1)",
      "+90 532",
      "-minus",
      "@handle",
      "'quoted",
      "'=already guarded",
      "''+twice",
      "📞 Santral 🇹🇷",
      "  padded  ",
      "]bracket[",
    ];
    const made = [];
    for (const name of names) made.push(await createExtension({ name, email: "rt@example.com" }));
    await db.update(extensions).set({ dnd: true }).where(eq(extensions.id, made[0].id));
    const before = await db.select().from(extensions).orderBy(extensions.number);

    const first = await exportCsv();
    // Still safe to open: no cell starts with a formula character.
    for (const line of first.body.slice(1).split("\n")) {
      for (const cell of line.split(",")) expect(cell).not.toMatch(/^"?[=+\-@]/);
    }
    const res = await importCsv(first.body);
    // The session fixture's 7-digit number is not importable; every other row is.
    const importable = before.filter((r) => /^\d{2,6}$/.test(r.number)).length;
    expect(res.json()).toMatchObject({
      created: 0,
      updated: importable,
      rejected: before.length - importable,
    });
    expect(importable).toBeGreaterThanOrEqual(names.length);
    const second = await exportCsv();
    expect(second.rawPayload.equals(first.rawPayload)).toBe(true);

    const after = await db.select().from(extensions).orderBy(extensions.number);
    const visible = (rows: typeof after) =>
      rows.map((r) => [r.number, r.name, r.email, r.dnd, r.portalEnabled]);
    expect(visible(after)).toEqual(visible(before));
    expect(after.filter((r) => createdExt.includes(r.id)).map((r) => r.name).sort()).toEqual(
      [...names].sort(),
    );
  });
});
