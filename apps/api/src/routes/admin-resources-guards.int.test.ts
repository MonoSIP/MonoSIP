import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq, like } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  apiKeys,
  auditLog,
  callEvents,
  cdr,
  devices,
  flows,
  flowVersions,
  holidays,
  queueMembers,
  queues,
  schedules,
  trunks,
  webhooks,
} from "../db/schema.js";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";

/** Input checks and read-side fixes of the admin API that need no media files. */

const ZERO = "00000000-0000-4000-8000-000000000000";
let app: FastifyInstance;
let fx: Fixtures;
let seq = 0;
const num = () => `${Date.now()}${seq++}`.slice(-6);
const tag = `grd${Date.now().toString(36)}`;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await db.delete(cdr).where(like(cdr.callId, `${tag}%`));
  await db.delete(callEvents).where(like(callEvents.callId, `${tag}%`));
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
});

afterEach(async () => {
  await cleanupActors(fx);
});

const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1/admin${url}`, headers: auth(fx.adminToken), ...(payload === undefined ? {} : { payload }) });

const audits = (action: string, objectId?: string) =>
  db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.action, action), eq(auditLog.actorId, fx.adminId), ...(objectId ? [eq(auditLog.objectId, objectId)] : [])));

describe("devices", () => {
  it("stores the MAC in one form and refuses a second device with the same MAC", async () => {
    const first = await call("POST", "/devices", { extensionId: fx.extensionId, mac: "AA-BB-CC-00-11-22", model: "T46" });
    expect(first.statusCode).toBe(200);
    expect(first.json().mac).toBe("aa:bb:cc:00:11:22");
    for (const mac of ["aabb.cc00.1122", "aa:bb:cc:00:11:22", "AABBCC001122"]) {
      const dup = await call("POST", "/devices", { extensionId: fx.extensionId, mac });
      expect(dup.statusCode).toBe(409);
    }
    expect(await db.select().from(devices).where(eq(devices.extensionId, fx.extensionId))).toHaveLength(1);
  });

  it("refuses a MAC that is not twelve hex digits", async () => {
    for (const mac of ["hello world", "aa:bb:cc", "aa:bb:cc:00:11:2g", "aabbcc0011223344"]) {
      const res = await call("POST", "/devices", { extensionId: fx.extensionId, mac });
      expect(`${mac} ${res.statusCode}`).toBe(`${mac} 400`);
    }
  });

  it("accepts a device without a MAC", async () => {
    for (const mac of [undefined, "", "  "]) {
      const res = await call("POST", "/devices", { extensionId: fx.extensionId, ...(mac === undefined ? {} : { mac }) });
      expect(res.statusCode).toBe(200);
      expect(res.json().mac).toBeNull();
    }
  });

  it("refuses a device for an extension that does not exist", async () => {
    const res = await call("POST", "/devices", { extensionId: ZERO, mac: "aa:bb:cc:00:11:33" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/extension/i);
  });

  it("deletes an existing device", async () => {
    const created = await call("POST", "/devices", { extensionId: fx.extensionId });
    expect((await call("DELETE", `/devices/${created.json().id}`)).statusCode).toBe(200);
    expect(await db.select().from(devices).where(eq(devices.id, created.json().id))).toHaveLength(0);
  });
});

describe("webhooks and API keys", () => {
  it("accepts only http and https webhook URLs", async () => {
    for (const url of ["file:///etc/passwd", "ftp://example.test/x", "javascript:alert(1)"]) {
      const res = await call("POST", "/webhooks", { url, events: ["call.ended"] });
      expect(`${url} ${res.statusCode}`).toBe(`${url} 400`);
    }
    const ok = await call("POST", "/webhooks", { url: "https://example.test/hook", events: ["call.ended"] });
    expect(ok.statusCode).toBe(200);
    expect((await call("DELETE", `/webhooks/${ok.json().id}`)).statusCode).toBe(200);
    expect(await db.select().from(webhooks).where(eq(webhooks.id, ok.json().id))).toHaveLength(0);
  });

  it("refuses permission names the API does not know", async () => {
    const bad = await call("POST", "/api-keys", { name: "k", permissions: ["cdr", "root"] });
    expect(bad.statusCode).toBe(400);
    const ok = await call("POST", "/api-keys", { name: "k", permissions: ["cdr", "status", "recordings", "announce", "originate", "*"] });
    expect(ok.statusCode).toBe(200);
    const id = ok.json().id as string;
    expect((await call("PATCH", `/api-keys/${id}`, { permissions: ["everything"] })).statusCode).toBe(400);
    expect((await db.select().from(apiKeys).where(eq(apiKeys.id, id)))[0].permissions).toContain("status");
    await db.delete(apiKeys).where(eq(apiKeys.id, id));
  });

  it("audits creating, changing, rotating and deleting an API key", async () => {
    const created = await call("POST", "/api-keys", { name: "audited" });
    const id = created.json().id as string;
    expect(await audits("api_key.create", id)).toHaveLength(1);
    expect((await call("PATCH", `/api-keys/${id}`, { name: "renamed" })).statusCode).toBe(200);
    expect(await audits("api_key.update", id)).toHaveLength(1);
    // Nothing changed, nothing to record.
    expect((await call("PATCH", `/api-keys/${id}`, {})).statusCode).toBe(200);
    expect(await audits("api_key.update", id)).toHaveLength(1);
    expect((await call("POST", `/api-keys/${id}/barrier`)).statusCode).toBe(200);
    expect(await audits("api_key.rotate", id)).toHaveLength(1);
    expect((await call("DELETE", `/api-keys/${id}`)).statusCode).toBe(200);
    const [entry] = await audits("api_key.delete", id);
    expect(entry).toBeDefined();
    // The log names the key but never holds its secret parts.
    expect(JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.objectId, id)))).not.toContain(created.json().barrier);
  });

  it("audits a flow rollback", async () => {
    const [flow] = await db.insert(flows).values({ name: `F ${num()}`, draftJson: { nodes: [], edges: [] } }).returning();
    const [ver] = await db.insert(flowVersions).values({ flowId: flow.id, version: 3, json: { nodes: [], edges: [] } }).returning();
    const res = await call("POST", `/flows/${flow.id}/rollback`, { versionId: ver.id });
    expect(res.statusCode).toBe(200);
    const [entry] = await audits("flow.rollback", flow.id);
    expect(entry?.after).toEqual({ version: 3, versionId: ver.id });
    await db.delete(flows).where(eq(flows.id, flow.id));
  });

  it("audits downloading a backup", async () => {
    expect((await call("GET", "/backups")).statusCode).toBe(200);
    expect((await call("POST", "/backups")).statusCode).toBe(200);
    expect(await audits("backup.download")).toHaveLength(2);
  });
});

describe("call records and reports", () => {
  const at = (iso: string) => new Date(iso);
  const row = (suffix: string, extra: Partial<typeof cdr.$inferInsert>) => ({
    callId: `${tag}-${suffix}`,
    startedAt: at("2031-03-10T10:00:00Z"),
    direction: "inbound",
    caller: "05321112233",
    callee: "100",
    disposition: "ANSWERED",
    ...extra,
  });

  beforeAll(async () => {
    await db.insert(cdr).values([
      row("a", {}),
      row("b", { direction: "outbound", caller: "100", callee: "02125550000", disposition: "NOANSWER" }),
      row("c", { direction: "internal", caller: "100", callee: "101", disposition: "BUSY", queueNumber: "7000" }),
    ]);
  });

  const exported = async (query: string) => {
    const res = await call("GET", `/cdr/export?from=2031-03-10T00:00:00Z&to=2031-03-11T00:00:00Z${query}`);
    expect(res.statusCode).toBe(200);
    return res.body
      .split("\n")
      .slice(1)
      .map((line) => line.split(",")[0])
      .filter((id) => id.startsWith(tag))
      .sort();
  };

  it("exports the same rows the call list shows for a filter", async () => {
    expect(await exported("")).toEqual([`${tag}-a`, `${tag}-b`, `${tag}-c`]);
    expect(await exported("&direction=outbound")).toEqual([`${tag}-b`]);
    expect(await exported("&disposition=BUSY")).toEqual([`${tag}-c`]);
    expect(await exported("&number=0532 111")).toEqual([`${tag}-a`]);
    expect(await exported("&caller=0532")).toEqual([`${tag}-a`]);
    const listed = await call("GET", "/cdr?from=2031-03-10T00:00:00Z&to=2031-03-11T00:00:00Z&direction=outbound");
    expect((listed.json() as Array<{ callId: string }>).map((r) => r.callId)).toEqual([`${tag}-b`]);
    const all = await call("GET", "/cdr/export");
    expect(all.body).toContain(`${tag}-a`);
  });

  it("leaves calls that never reached a queue out of the queue report", async () => {
    const res = await call("GET", "/reports/queues?from=2031-03-10T00:00:00Z&to=2031-03-11T00:00:00Z");
    expect(res.json()).toEqual([{ queue: "7000", total: 1, answered: 0, abandoned: 1, avgWait: 0 }]);
  });

  it("counts IVR key presses of the asked period even when newer ones fill the page", async () => {
    const old = { callId: `${tag}-ivr-old`, type: "ivr.dtmf", data: { digit: "7" }, at: at("2031-03-10T10:00:00Z") };
    const oldExit = { callId: `${tag}-ivr-old`, type: "flow.exit", data: { reason: "caller" }, at: at("2031-03-10T10:00:05Z") };
    const newer = Array.from({ length: 501 }, (_, i) => [
      { callId: `${tag}-ivr-${i}`, type: "ivr.dtmf", data: { digit: "1" }, at: at("2031-04-01T10:00:00Z") },
      { callId: `${tag}-ivr-${i}`, type: "flow.exit", data: { nodeId: "n1" }, at: at("2031-04-01T10:00:00Z") },
    ]).flat();
    await db.insert(callEvents).values([old, oldExit, ...newer]);
    const res = await call("GET", "/reports/ivr?from=2031-03-10T00:00:00Z&to=2031-03-11T00:00:00Z");
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toEqual([{ digit: "7", count: 1 }]);
    expect(res.json().hangups).toEqual([{ where: "caller", count: 1 }]);
    expect(res.json().recent).toHaveLength(1);
    const open = await call("GET", "/reports/ivr?from=2031-04-01T00:00:00Z");
    expect(open.json().items).toEqual([{ digit: "1", count: 500 }]);
    expect((await call("GET", "/reports/ivr?to=2031-03-11T00:00:00Z")).statusCode).toBe(200);
    expect((await call("GET", "/reports/ivr")).statusCode).toBe(200);
  });
});

describe("trunks, queue pause, holidays, schedule status", () => {
  it("never lists the stored provider secret", async () => {
    const created = await call("POST", "/trunks", { name: `T ${num()}`, host: "sip.example.test", secret: "s3cret", register: false });
    const id = created.json().id as string;
    const list = (await call("GET", "/trunks")).json() as Array<Record<string, unknown>>;
    const mine = list.find((t) => t.id === id)!;
    expect(mine.name).toBe(created.json().name);
    expect("secretEnc" in mine).toBe(false);
    expect((await db.select().from(trunks).where(eq(trunks.id, id)))[0].secretEnc).toBeTruthy();
    await db.delete(trunks).where(eq(trunks.id, id));
  });

  it("forgets the pause reason when the member is unpaused", async () => {
    const [q] = await db.insert(queues).values({ name: `Q ${num()}`, number: num() }).returning();
    await db.insert(queueMembers).values({ queueId: q.id, extensionId: fx.extensionId });
    const member = async () => (await db.select().from(queueMembers).where(eq(queueMembers.queueId, q.id)))[0];
    const url = `/queues/${q.id}/members/${fx.extensionId}/pause`;
    expect((await call("POST", url, { paused: true, reason: "lunch" })).statusCode).toBe(200);
    expect(await member()).toMatchObject({ paused: true, pauseReason: "lunch" });
    expect((await call("POST", url, { paused: false })).statusCode).toBe(200);
    expect(await member()).toMatchObject({ paused: false, pauseReason: null });
    expect((await call("POST", url, { paused: true })).statusCode).toBe(200);
    expect(await member()).toMatchObject({ paused: true, pauseReason: null });
    expect((await call("POST", url, { paused: true, reason: "x".repeat(101) })).statusCode).toBe(400);
    await db.delete(queues).where(eq(queues.id, q.id));
  });

  it("refuses holiday dates that are not on the calendar", async () => {
    for (const date of ["2031-02-30", "2031-13-45", "2031-00-10", "2031-04-31"]) {
      const res = await call("POST", "/holidays", { date, name: `${tag} impossible` });
      expect(`${date} ${res.statusCode}`).toBe(`${date} 400`);
    }
    const leap = await call("POST", "/holidays", { date: "2032-02-29", name: `${tag} leap` });
    expect(leap.statusCode).toBe(200);
    await db.delete(holidays).where(eq(holidays.id, leap.json().id));
  });

  it("imports holidays all or nothing", async () => {
    const name = `${tag} import`;
    const stored = () => db.select().from(holidays).where(like(holidays.name, `${name}%`));
    for (const bad of [{ date: "2031-02-30", name }, { date: "2031-05-02", name: `${name}${"x".repeat(101)}` }]) {
      const res = await call("POST", "/holidays/import", { items: [{ date: "2031-05-01", name }, bad] });
      expect(res.statusCode).toBe(400);
      expect(await stored()).toHaveLength(0);
    }
    const [sched] = await db.insert(schedules).values({ name: `S ${num()}` }).returning();
    const ok = await call("POST", "/holidays/import", {
      scheduleId: sched.id,
      items: [{ date: "2031-05-01", name }, { date: "2031-05-02", name, halfDay: true }],
    });
    expect(ok.json()).toEqual({ ok: true, count: 2 });
    expect((await stored()).map((h) => h.scheduleId)).toEqual([sched.id, sched.id]);
    expect((await call("POST", "/holidays/import", { items: [] })).json()).toEqual({ ok: true, count: 0 });
    await db.delete(schedules).where(eq(schedules.id, sched.id));
  });

  it("says when the Turkish holiday pack has no religious holidays for a year", async () => {
    const [sched] = await db.insert(schedules).values({ name: `S ${num()}` }).returning();
    const partial = await call("POST", "/holidays/tr-pack", { scheduleId: sched.id, year: 2030 });
    expect(partial.json()).toMatchObject({ ok: true, year: 2030, inserted: 8, religiousHolidays: false, completeYears: [2025, 2026, 2027] });
    // 19 May is both a national day and, in 2027, a feast day: stored once.
    const full = await call("POST", "/holidays/tr-pack", { scheduleId: sched.id, year: 2027 });
    expect(full.json()).toMatchObject({ ok: true, year: 2027, inserted: 16, total: 17, religiousHolidays: true });
    const again = await call("POST", "/holidays/tr-pack", { scheduleId: sched.id, year: 2027 });
    expect(again.json()).toMatchObject({ inserted: 0, total: 17 });
    await db.delete(schedules).where(eq(schedules.id, sched.id));
  });

  it("keeps a manual override end time given when the schedule is created", async () => {
    const until = "2031-03-01T09:00:00.000Z";
    const res = await call("POST", "/schedules", { name: `Ovr ${num()}`, overrideUntil: until, ranges: [] });
    expect(res.statusCode).toBe(200);
    const [row] = await db.select().from(schedules).where(eq(schedules.id, res.json().id));
    expect(row.overrideUntil?.toISOString()).toBe(until);
    await db.delete(schedules).where(eq(schedules.id, row.id));
  });

  it("asks for an admin session before changing an API key", async () => {
    for (const [method, url] of [["PATCH", ""], ["POST", "/barrier"], ["DELETE", ""]] as const) {
      const res = await app.inject({ method, url: `/api/v1/admin/api-keys/${ZERO}${url}`, payload: method === "DELETE" ? undefined : {} });
      expect(`${method} ${url} ${res.statusCode}`).toBe(`${method} ${url} 401`);
    }
  });

  it("answers 404 for the status of a schedule that does not exist", async () => {
    expect((await call("GET", `/schedules/${ZERO}/status`)).statusCode).toBe(404);
    expect((await call("GET", "/schedules/not-a-uuid/status")).statusCode).toBe(404);
    const [sched] = await db.insert(schedules).values({ name: `S ${num()}`, overrideMode: "open" }).returning();
    const res = await call("GET", `/schedules/${sched.id}/status`);
    expect(res.json().status).toBe("open");
    await db.delete(schedules).where(eq(schedules.id, sched.id));
  });
});
