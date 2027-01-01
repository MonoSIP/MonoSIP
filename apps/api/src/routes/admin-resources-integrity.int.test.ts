import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  auditLog,
  blacklist,
  extensions,
  flows,
  flowVersions,
  holidays,
  inboundRoutes,
  missedCalls,
  mohClasses,
  outboundRoutes,
  prompts,
  queueMembers,
  queues,
  ringGroupMembers,
  ringGroups,
  schedules,
  settings,
  trunks,
} from "../db/schema.js";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";

/**
 * Referential integrity of the admin configuration: member lists change
 * atomically, a write to something that does not exist is a 404, nothing can
 * point at a missing object, and an object that is still used cannot be deleted.
 */

const ZERO = "00000000-0000-4000-8000-000000000000";
let app: FastifyInstance;
let fx: Fixtures;
let seq = 0;
const num = () => `${Date.now()}${seq++}`.slice(-6);

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

const made = {
  queues: [] as string[],
  ringGroups: [] as string[],
  schedules: [] as string[],
  trunks: [] as string[],
  flows: [] as string[],
  inbound: [] as string[],
  outbound: [] as string[],
  extensions: [] as string[],
  moh: [] as string[],
  prompts: [] as string[],
};

beforeEach(async () => {
  fx = await seedActors();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (made.inbound.length) await db.delete(inboundRoutes).where(inArray(inboundRoutes.id, made.inbound));
  if (made.outbound.length) await db.delete(outboundRoutes).where(inArray(outboundRoutes.id, made.outbound));
  if (made.queues.length) await db.delete(queues).where(inArray(queues.id, made.queues));
  if (made.ringGroups.length) await db.delete(ringGroups).where(inArray(ringGroups.id, made.ringGroups));
  if (made.schedules.length) await db.delete(schedules).where(inArray(schedules.id, made.schedules));
  if (made.trunks.length) await db.delete(trunks).where(inArray(trunks.id, made.trunks));
  if (made.flows.length) await db.delete(flows).where(inArray(flows.id, made.flows));
  if (made.moh.length) await db.delete(mohClasses).where(inArray(mohClasses.id, made.moh));
  if (made.prompts.length) await db.delete(prompts).where(inArray(prompts.id, made.prompts));
  if (made.extensions.length) await db.delete(extensions).where(inArray(extensions.id, made.extensions));
  for (const list of Object.values(made)) list.length = 0;
  await cleanupActors(fx);
});

const call = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1/admin${url}`, headers: auth(fx.adminToken), ...(payload === undefined ? {} : { payload }) });

async function extension(): Promise<{ id: string; number: string }> {
  const [row] = await db
    .insert(extensions)
    .values({ number: `8${num()}`, name: "Member", sipSecretEnc: "enc" })
    .returning();
  made.extensions.push(row.id);
  return row;
}

async function queue(extra: Record<string, unknown> = {}) {
  const res = await call("POST", "/queues", { name: `Q ${num()}`, number: num(), ...extra });
  expect(res.statusCode).toBe(200);
  const row = res.json() as { id: string; number: string; name: string };
  made.queues.push(row.id);
  return row;
}

async function ringGroup(extra: Record<string, unknown> = {}) {
  const res = await call("POST", "/ring-groups", { name: `RG ${num()}`, number: num(), ...extra });
  expect(res.statusCode).toBe(200);
  const row = res.json() as { id: string; number: string; name: string };
  made.ringGroups.push(row.id);
  return row;
}

async function schedule(extra: Record<string, unknown> = {}) {
  const res = await call("POST", "/schedules", { name: `S ${num()}`, ...extra });
  expect(res.statusCode).toBe(200);
  const row = res.json() as { id: string; name: string };
  made.schedules.push(row.id);
  return row;
}

async function trunk() {
  const res = await call("POST", "/trunks", { name: `T ${num()}`, host: "sip.example.test", register: false });
  expect(res.statusCode).toBe(200);
  const row = res.json() as { id: string; name: string };
  made.trunks.push(row.id);
  return row;
}

async function flow(name = `F ${num()}`) {
  const res = await call("POST", "/flows", { name });
  expect(res.statusCode).toBe(200);
  const row = res.json() as { id: string; name: string };
  made.flows.push(row.id);
  return row;
}

const memberIdsOf = async (queueId: string) =>
  (await db.select().from(queueMembers).where(eq(queueMembers.queueId, queueId))).map((m) => m.extensionId);
const groupMemberIdsOf = async (id: string) =>
  (await db.select().from(ringGroupMembers).where(eq(ringGroupMembers.ringGroupId, id))).map((m) => m.extensionId);

describe("member lists", () => {
  it("keeps the queue members when the new list names an unknown extension", async () => {
    const a = await extension();
    const q = await queue({ members: [{ extensionId: a.id }] });
    for (const bad of [ZERO, "not-a-uuid"]) {
      const res = await call("PUT", `/queues/${q.id}/members`, [{ extensionId: a.id }, { extensionId: bad }]);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain(bad);
      expect(await memberIdsOf(q.id)).toEqual([a.id]);
    }
    const viaPatch = await call("PATCH", `/queues/${q.id}`, { name: "renamed", members: [{ extensionId: ZERO }] });
    expect(viaPatch.statusCode).toBe(400);
    expect(await memberIdsOf(q.id)).toEqual([a.id]);
    // The rename in the same request was not applied either.
    expect((await db.select().from(queues).where(eq(queues.id, q.id)))[0].name).toBe(q.name);
  });

  it("refuses a member list that is not a list instead of clearing the queue", async () => {
    const a = await extension();
    const q = await queue({ members: [{ extensionId: a.id }] });
    for (const body of ['"nonsense"', "null", '{"nope":1}', '{"members":"x"}']) {
      const res = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/queues/${q.id}/members`,
        headers: { ...auth(fx.adminToken), "content-type": "application/json" },
        payload: body,
      });
      expect(`${body} ${res.statusCode}`).toBe(`${body} 400`);
    }
    expect(await memberIdsOf(q.id)).toEqual([a.id]);
  });

  it("replaces queue members from either body shape and refuses duplicates", async () => {
    const a = await extension();
    const b = await extension();
    const q = await queue({ members: [{ extensionId: a.id }] });
    const dup = await call("PUT", `/queues/${q.id}/members`, [{ extensionId: b.id }, { extensionId: b.id }]);
    expect(dup.statusCode).toBe(400);
    expect(await memberIdsOf(q.id)).toEqual([a.id]);

    const asArray = await call("PUT", `/queues/${q.id}/members`, [{ extensionId: b.id, penalty: 2 }]);
    expect(asArray.json()).toEqual({ ok: true, count: 1 });
    expect(await memberIdsOf(q.id)).toEqual([b.id]);
    const asObject = await call("PUT", `/queues/${q.id}/members`, { members: [] });
    expect(asObject.json()).toEqual({ ok: true, count: 0 });
    expect(await memberIdsOf(q.id)).toEqual([]);
    const viaPatch = await call("PATCH", `/queues/${q.id}`, { members: [{ extensionId: a.id }] });
    expect(viaPatch.statusCode).toBe(200);
    expect(await memberIdsOf(q.id)).toEqual([a.id]);
  });

  it("answers 404 for the members of a queue that does not exist", async () => {
    const res = await call("PUT", `/queues/${ZERO}/members`, []);
    expect(res.statusCode).toBe(404);
  });

  it("creates no queue when one of its members is unknown", async () => {
    const number = num();
    const res = await call("POST", "/queues", { name: "orphan", number, members: [{ extensionId: ZERO }] });
    expect(res.statusCode).toBe(400);
    expect(await db.select().from(queues).where(eq(queues.number, number))).toHaveLength(0);
    const a = await extension();
    const dup = await call("POST", "/queues", { name: "dup", number, members: [{ extensionId: a.id }, { extensionId: a.id }] });
    expect(dup.statusCode).toBe(400);
    expect(await db.select().from(queues).where(eq(queues.number, number))).toHaveLength(0);
  });

  it("keeps the ring-group members when the new list names an unknown extension", async () => {
    const a = await extension();
    const b = await extension();
    const g = await ringGroup({ memberIds: [a.id] });
    const res = await call("PATCH", `/ring-groups/${g.id}`, { name: "renamed", memberIds: [a.id, ZERO] });
    expect(res.statusCode).toBe(400);
    expect(await groupMemberIdsOf(g.id)).toEqual([a.id]);
    expect((await db.select().from(ringGroups).where(eq(ringGroups.id, g.id)))[0].name).toBe(g.name);
    const dup = await call("PATCH", `/ring-groups/${g.id}`, { memberIds: [b.id, b.id] });
    expect(dup.statusCode).toBe(400);
    const ok = await call("PATCH", `/ring-groups/${g.id}`, { name: "renamed", memberIds: [b.id, a.id] });
    expect(ok.statusCode).toBe(200);
    expect(await groupMemberIdsOf(g.id)).toEqual([b.id, a.id]);
    const cleared = await call("PATCH", `/ring-groups/${g.id}`, { memberIds: [] });
    expect(cleared.statusCode).toBe(200);
    expect(await groupMemberIdsOf(g.id)).toEqual([]);
  });

  it("creates no ring group when one of its members is unknown", async () => {
    const number = num();
    const res = await call("POST", "/ring-groups", { name: "orphan", number, memberIds: ["nope"] });
    expect(res.statusCode).toBe(400);
    expect(await db.select().from(ringGroups).where(eq(ringGroups.number, number))).toHaveLength(0);
  });
});

describe("writes to something that does not exist", () => {
  it("answers 404 for updates of unknown ids", async () => {
    const cases: Array<["PATCH" | "PUT" | "POST", string, unknown]> = [
      ["PATCH", `/ring-groups/${ZERO}`, { name: "x" }],
      ["PATCH", `/ring-groups/${ZERO}`, { memberIds: [] }],
      ["PATCH", `/queues/${ZERO}`, { name: "x" }],
      ["PATCH", `/queues/${ZERO}`, { members: [] }],
      ["PATCH", `/schedules/${ZERO}`, { name: "x" }],
      ["PATCH", `/schedules/${ZERO}`, { ranges: [{ dayOfWeek: 1, startTime: "09:00", endTime: "17:00", status: "open" }] }],
      ["PUT", `/schedules/${ZERO}/override`, { overrideMode: "open" }],
      ["POST", `/queues/${ZERO}/members/${ZERO}/pause`, { paused: true }],
      ["PATCH", `/missed-calls/${ZERO}`, { status: "ignored" }],
    ];
    for (const [method, url, body] of cases) {
      const res = await call(method, url, body);
      expect(`${method} ${url} ${res.statusCode}`).toBe(`${method} ${url} 404`);
    }
  });

  it("answers 404 when pausing an extension that is not in the queue", async () => {
    const a = await extension();
    const q = await queue();
    const res = await call("POST", `/queues/${q.id}/members/${a.id}/pause`, { paused: true });
    expect(res.statusCode).toBe(404);
  });

  it("answers 404 for deletes of unknown ids and writes no audit entry", async () => {
    const urls = [
      `/ring-groups/${ZERO}`,
      `/queues/${ZERO}`,
      `/schedules/${ZERO}`,
      `/holidays/${ZERO}`,
      `/blacklist/${ZERO}`,
      `/routes/inbound/${ZERO}`,
      `/routes/outbound/${ZERO}`,
      `/trunks/${ZERO}`,
      `/webhooks/${ZERO}`,
      `/api-keys/${ZERO}`,
      `/devices/${ZERO}`,
      `/secrets/${ZERO}`,
    ];
    for (const url of urls) {
      const res = await call("DELETE", url);
      expect(`${url} ${res.statusCode}`).toBe(`${url} 404`);
    }
    expect(await db.select().from(auditLog).where(eq(auditLog.objectId, ZERO))).toHaveLength(0);
  });

  it("still deletes and updates what exists", async () => {
    const [h] = await db.insert(holidays).values({ date: "2031-01-01", name: "del" }).returning();
    expect((await call("DELETE", `/holidays/${h.id}`)).statusCode).toBe(200);
    const [b] = await db.insert(blacklist).values({ pattern: "0900*" }).returning();
    expect((await call("DELETE", `/blacklist/${b.id}`)).statusCode).toBe(200);
    const [m] = await db.insert(missedCalls).values({ number: "05550001122" }).returning();
    expect((await call("PATCH", `/missed-calls/${m.id}`, { status: "ignored" })).statusCode).toBe(200);
    expect((await db.select().from(missedCalls).where(eq(missedCalls.id, m.id)))[0].status).toBe("ignored");
    await db.delete(missedCalls).where(eq(missedCalls.id, m.id));
    const s = await schedule();
    expect((await call("PUT", `/schedules/${s.id}/override`, { overrideMode: "closed" })).statusCode).toBe(200);
    expect((await call("PATCH", `/schedules/${s.id}`, { name: "renamed" })).statusCode).toBe(200);
    expect((await call("DELETE", `/schedules/${s.id}`)).statusCode).toBe(200);
    const t = await trunk();
    expect((await call("DELETE", `/trunks/${t.id}`)).statusCode).toBe(200);
  });

  it("answers 404 when hanging up a channel Asterisk does not know", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
    const res = await call("POST", "/live/calls/gone-1/hangup");
    expect(res.statusCode).toBe(404);
    // Only the lookup was sent; nothing was hung up.
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit | undefined)?.method !== "DELETE")).toBe(true);
  });

  it("hangs up a channel Asterisk knows", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("[]", { status: 200 }));
    const res = await call("POST", "/live/calls/live-1/hangup");
    expect(res.statusCode).toBe(200);
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/channels/live-1") && (init as RequestInit)?.method === "DELETE")).toBe(true);
  });
});

describe("pointing at something that does not exist", () => {
  it("refuses an inbound route whose destination is missing", async () => {
    const cases = [
      { destType: "extension", destId: ZERO },
      { destType: "extension", destId: null },
      { destType: "queue", destId: "999999" },
      { destType: "ring_group", destId: "" },
      { destType: "schedule", destId: ZERO },
      { destType: "flow", destId: ZERO },
      { destType: "external", destId: null },
    ];
    for (const dest of cases) {
      const res = await call("POST", "/routes/inbound", { did: `90${num()}`, ...dest });
      expect(`${JSON.stringify(dest)} ${res.statusCode}`).toBe(`${JSON.stringify(dest)} 400`);
      expect(res.json().error).toContain(dest.destType);
    }
  });

  it("accepts inbound destinations that exist, by id or by number", async () => {
    const a = await extension();
    const q = await queue();
    const g = await ringGroup();
    const s = await schedule();
    const f = await flow();
    const cases = [
      { destType: "extension", destId: a.id },
      { destType: "voicemail", destId: a.number },
      { destType: "queue", destId: q.number },
      { destType: "ring_group", destId: g.id },
      { destType: "schedule", destId: s.id },
      { destType: "flow", destId: f.id },
      { destType: "flow", destId: null },
      { destType: "external", destId: "05551112233" },
      { destType: "hangup", destId: null },
    ];
    for (const dest of cases) {
      const res = await call("POST", "/routes/inbound", { did: `90${num()}`, ...dest });
      expect(`${JSON.stringify(dest)} ${res.statusCode}`).toBe(`${JSON.stringify(dest)} 200`);
      made.inbound.push(res.json().id);
    }
  });

  it("checks the destination an inbound route would have after a partial update", async () => {
    const a = await extension();
    const created = await call("POST", "/routes/inbound", { did: `90${num()}`, destType: "extension", destId: a.id });
    const id = created.json().id as string;
    made.inbound.push(id);
    expect((await call("PATCH", `/routes/inbound/${id}`, { destId: ZERO })).statusCode).toBe(400);
    expect((await call("PATCH", `/routes/inbound/${id}`, { destType: "queue" })).statusCode).toBe(400);
    expect((await call("PATCH", `/routes/inbound/${id}`, { priority: 5 })).statusCode).toBe(200);
    expect((await call("PATCH", `/routes/inbound/${id}`, { destType: "hangup", destId: null })).statusCode).toBe(200);
    expect((await call("PATCH", `/routes/inbound/${ZERO}`, { destType: "hangup", destId: null })).statusCode).toBe(404);
  });

  it("refuses an outbound route with an unknown trunk", async () => {
    const t = await trunk();
    const base = { name: `R ${num()}`, pattern: "0X." };
    const other = "11111111-1111-4111-8111-111111111111";
    for (const trunkIds of [[ZERO], [t.id, other]]) {
      const res = await call("POST", "/routes/outbound", { ...base, trunkIds });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain(trunkIds[trunkIds.length - 1]);
    }
    expect((await call("POST", "/routes/outbound", { ...base, trunkIds: ["nope"] })).statusCode).toBe(400);
    const ok = await call("POST", "/routes/outbound", { ...base, trunkIds: [t.id] });
    expect(ok.statusCode).toBe(200);
    const id = ok.json().id as string;
    made.outbound.push(id);
    expect((await call("PATCH", `/routes/outbound/${id}`, { trunkIds: [ZERO] })).statusCode).toBe(400);
    expect((await call("PATCH", `/routes/outbound/${id}`, { prepend: "9" })).statusCode).toBe(200);
    expect((await db.select().from(outboundRoutes).where(eq(outboundRoutes.id, id)))[0].trunkIds).toEqual([t.id]);
  });

  it("refuses a queue with an unknown schedule, hold music or overflow destination", async () => {
    const bodies = [
      { scheduleId: ZERO },
      { scheduleId: "nope" },
      { mohId: ZERO },
      { timeoutDestType: "extension", timeoutDestId: ZERO },
      { fullDestType: "queue", fullDestId: null },
      { joinemptyDestType: "ring_group", joinemptyDestId: "999999" },
    ];
    for (const extra of bodies) {
      const number = num();
      const res = await call("POST", "/queues", { name: "bad", number, ...extra });
      expect(`${JSON.stringify(extra)} ${res.statusCode}`).toBe(`${JSON.stringify(extra)} 400`);
      expect(await db.select().from(queues).where(eq(queues.number, number))).toHaveLength(0);
    }
    const s = await schedule();
    const a = await extension();
    const [moh] = await db.insert(mohClasses).values({ name: `moh-${num()}` }).returning();
    made.moh.push(moh.id);
    const q = await queue({ scheduleId: s.id, mohId: moh.id, timeoutDestType: "extension", timeoutDestId: a.id });
    expect((await call("PATCH", `/queues/${q.id}`, { scheduleId: ZERO })).statusCode).toBe(400);
    expect((await call("PATCH", `/queues/${q.id}`, { mohId: ZERO })).statusCode).toBe(400);
    expect((await call("PATCH", `/queues/${q.id}`, { timeoutDestId: ZERO })).statusCode).toBe(400);
    expect((await call("PATCH", `/queues/${q.id}`, { scheduleId: null, mohId: null, maxWait: 60 })).statusCode).toBe(200);
  });

  it("refuses a ring group whose fallback is missing", async () => {
    const number = num();
    const res = await call("POST", "/ring-groups", {
      name: "bad",
      number,
      unansweredDestType: "extension",
      unansweredDestId: ZERO,
    });
    expect(res.statusCode).toBe(400);
    expect(await db.select().from(ringGroups).where(eq(ringGroups.number, number))).toHaveLength(0);
    const a = await extension();
    const g = await ringGroup({ unansweredDestType: "voicemail", unansweredDestId: a.id });
    expect((await call("PATCH", `/ring-groups/${g.id}`, { unansweredDestId: "" })).statusCode).toBe(400);
    expect((await call("PATCH", `/ring-groups/${g.id}`, { ringSeconds: 30 })).statusCode).toBe(200);
  });

  it("refuses a schedule whose branch destination is missing", async () => {
    for (const key of ["open", "lunch", "closed", "holiday"]) {
      const res = await call("POST", "/schedules", { name: "bad", [`${key}DestType`]: "queue", [`${key}DestId`]: ZERO });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain(key);
    }
    const q = await queue();
    const s = await schedule({ openDestType: "queue", openDestId: q.id });
    expect((await call("PATCH", `/schedules/${s.id}`, { closedDestType: "extension", closedDestId: null })).statusCode).toBe(400);
    expect((await call("PATCH", `/schedules/${s.id}`, { openDestId: ZERO })).statusCode).toBe(400);
  });

  it("refuses a holiday for an unknown schedule", async () => {
    const res = await call("POST", "/holidays", { scheduleId: ZERO, date: "2031-01-01", name: "x" });
    expect(res.statusCode).toBe(400);
    const imp = await call("POST", "/holidays/import", { scheduleId: ZERO, items: [{ date: "2031-01-01", name: "x" }] });
    expect(imp.statusCode).toBe(400);
    const pack = await call("POST", "/holidays/tr-pack", { scheduleId: ZERO, year: 2027 });
    expect(pack.statusCode).toBe(400);
  });
});

describe("deleting something that is still used", () => {
  const expectInUse = (res: { statusCode: number; json: () => { error: string; usedBy: string } }, ...names: string[]) => {
    expect(res.statusCode).toBe(409);
    for (const name of names) expect(res.json().error).toContain(name);
    expect(res.json().usedBy).toContain(names[0]);
  };

  it("keeps a queue that a route, a ring group and a schedule send calls to", async () => {
    const q = await queue();
    const route = await call("POST", "/routes/inbound", { did: `90${num()}`, destType: "queue", destId: q.number });
    made.inbound.push(route.json().id);
    const g = await ringGroup({ unansweredDestType: "queue", unansweredDestId: q.id });
    const s = await schedule({ closedDestType: "queue", closedDestId: q.id });
    const res = await call("DELETE", `/queues/${q.id}`);
    expectInUse(res, "inbound route", g.name, s.name);
    expect(await db.select().from(queues).where(eq(queues.id, q.id))).toHaveLength(1);

    await db.delete(inboundRoutes).where(eq(inboundRoutes.id, route.json().id));
    await call("PATCH", `/ring-groups/${g.id}`, { unansweredDestType: null, unansweredDestId: null });
    await call("PATCH", `/schedules/${s.id}`, { closedDestType: null, closedDestId: null });
    expect((await call("DELETE", `/queues/${q.id}`)).statusCode).toBe(200);
    expect(await db.select().from(queues).where(eq(queues.id, q.id))).toHaveLength(0);
  });

  it("keeps a ring group that a queue overflows to", async () => {
    const g = await ringGroup();
    const q = await queue({ timeoutDestType: "ring_group", timeoutDestId: g.id });
    expectInUse(await call("DELETE", `/ring-groups/${g.id}`), `queue “${q.name}”`);
    expect(await db.select().from(ringGroups).where(eq(ringGroups.id, g.id))).toHaveLength(1);
    await call("PATCH", `/queues/${q.id}`, { timeoutDestType: null, timeoutDestId: null });
    expect((await call("DELETE", `/ring-groups/${g.id}`)).statusCode).toBe(200);
  });

  it("keeps a schedule that a queue or a route uses", async () => {
    const s = await schedule();
    const q = await queue({ scheduleId: s.id });
    expectInUse(await call("DELETE", `/schedules/${s.id}`), `queue “${q.name}”`);
    expect(await db.select().from(schedules).where(eq(schedules.id, s.id))).toHaveLength(1);
  });

  it("keeps a trunk that an outbound route dials through", async () => {
    const t = await trunk();
    const name = `R ${num()}`;
    const route = await call("POST", "/routes/outbound", { name, pattern: "0X.", trunkIds: [t.id] });
    made.outbound.push(route.json().id);
    expectInUse(await call("DELETE", `/trunks/${t.id}`), `outbound route “${name}”`);
    expect(await db.select().from(trunks).where(eq(trunks.id, t.id))).toHaveLength(1);
  });

  it("keeps a flow that another flow runs as a subflow or a route sends calls to", async () => {
    const sub = await flow();
    const parent = await flow();
    await call("PUT", `/flows/${parent.id}/draft`, {
      nodes: [
        { id: "start", type: "start", position: { x: 0, y: 0 }, data: {} },
        { id: "s", type: "subflow", position: { x: 1, y: 1 }, data: { flowId: sub.id } },
      ],
      edges: [{ id: "e", source: "start", target: "s" }],
    });
    expectInUse(await call("DELETE", `/flows/${sub.id}`), `IVR “${parent.name}”`);
    expect(await db.select().from(flows).where(eq(flows.id, sub.id))).toHaveLength(1);
    // A flow that only points at itself can go.
    expect((await call("DELETE", `/flows/${parent.id}`)).statusCode).toBe(200);
    const route = await call("POST", "/routes/inbound", { did: `90${num()}`, destType: "flow", destId: sub.id });
    made.inbound.push(route.json().id);
    expectInUse(await call("DELETE", `/flows/${sub.id}`), "inbound route");
    await db.delete(inboundRoutes).where(eq(inboundRoutes.id, route.json().id));
    expect((await call("DELETE", `/flows/${sub.id}`)).statusCode).toBe(200);
  });

  it("keeps hold music that a queue, a flow or the settings play", async () => {
    const name = `moh-${num()}`;
    const created = await call("POST", "/moh", { name });
    const mohId = created.json().id as string;
    made.moh.push(mohId);
    const q = await queue({ mohId });
    expectInUse(await call("DELETE", `/moh/${mohId}`), `queue “${q.name}”`);
    await call("PATCH", `/queues/${q.id}`, { mohId: null });

    const f = await flow();
    await call("PUT", `/flows/${f.id}/draft`, {
      nodes: [{ id: "w", type: "wait", position: { x: 0, y: 0 }, data: { moh: name } }],
      edges: [],
    });
    expectInUse(await call("DELETE", `/moh/${mohId}`), `IVR “${f.name}”`);
    await db.delete(flows).where(eq(flows.id, f.id));

    const [before] = await db.select().from(settings).where(eq(settings.id, 1));
    await call("PATCH", "/settings", { holdMusicClass: name });
    expectInUse(await call("DELETE", `/moh/${mohId}`), "settings");
    if (before) await db.update(settings).set({ data: before.data }).where(eq(settings.id, 1));
    else await db.delete(settings).where(eq(settings.id, 1));
    expect((await call("DELETE", `/moh/${mohId}`)).statusCode).toBe(200);
  });

  it("keeps a prompt that a published flow plays", async () => {
    const [p] = await db.insert(prompts).values({ name: `P ${num()}` }).returning();
    made.prompts.push(p.id);
    const f = await flow();
    const [ver] = await db
      .insert(flowVersions)
      .values({
        flowId: f.id,
        version: 1,
        json: { nodes: [{ id: "a", type: "announce", position: { x: 0, y: 0 }, data: { promptId: p.id } }], edges: [] },
      })
      .returning();
    await db.update(flows).set({ publishedVersionId: ver.id }).where(eq(flows.id, f.id));
    expectInUse(await call("DELETE", `/prompts/${p.id}`), `IVR “${f.name}”`);
    expect(await db.select().from(prompts).where(eq(prompts.id, p.id))).toHaveLength(1);
    await db.delete(flows).where(eq(flows.id, f.id));
    expect((await call("DELETE", `/prompts/${p.id}`)).statusCode).toBe(200);
  });
});

describe("flows that point at something missing", () => {
  const graph = (type: string, data: Record<string, unknown>, handle?: string) => ({
    nodes: [
      { id: "start", type: "start", position: { x: 0, y: 0 }, data: {} },
      { id: "n1", type, position: { x: 0, y: 100 }, data },
      // Queue and voicemail nodes end the flow themselves.
      ...(handle ? [{ id: "end", type: "hangup", position: { x: 0, y: 200 }, data: {} }] : []),
    ],
    edges: [
      { id: "e1", source: "start", target: "n1" },
      ...(handle ? [{ id: "e2", source: "n1", sourceHandle: handle, target: "end" }] : []),
    ],
    variables: [],
  });

  it("validate, publish and import refuse a subflow that calls its own flow", async () => {
    const created = await call("POST", "/flows", { name: `Loop ${num()}` });
    const id = created.json().id as string;
    made.flows.push(id);
    const draft = graph("subflow", { flowId: id }, "return");
    await db.update(flows).set({ draftJson: draft }).where(eq(flows.id, id));

    const checked = await call("POST", `/flows/${id}/validate`, {});
    expect(checked.json().ok).toBe(false);
    expect(checked.json().errors.join(" ")).toContain("same flow");
    expect((await call("POST", `/flows/${id}/publish`, {})).statusCode).toBe(400);
    expect(await db.select().from(flowVersions).where(eq(flowVersions.flowId, id))).toHaveLength(0);
    const imported = await call("POST", `/flows/${id}/import`, { draftJson: draft });
    expect(imported.statusCode).toBe(400);
  });

  it("refuses nodes whose queue, schedule, subflow or extension does not exist", async () => {
    const created = await call("POST", "/flows", { name: `Dangling ${num()}` });
    const id = created.json().id as string;
    made.flows.push(id);
    const cases: Array<[ReturnType<typeof graph>, string]> = [
      [graph("queue", { queueNumber: "999999" }), "queue that does not exist"],
      [graph("time_condition", { scheduleId: ZERO }, "open"), "schedule that does not exist"],
      [graph("subflow", { flowId: ZERO }, "return"), "flow that does not exist"],
      [graph("voicemail", { extensionId: ZERO }), "extension that does not exist"],
    ];
    for (const [draft, message] of cases) {
      await db.update(flows).set({ draftJson: draft }).where(eq(flows.id, id));
      const checked = await call("POST", `/flows/${id}/validate`, {});
      expect(`${message}: ${checked.json().errors.join(" ")}`).toContain(message);
      expect((await call("POST", `/flows/${id}/publish`, {})).statusCode).toBe(400);
      expect((await call("POST", `/flows/${id}/import`, { draftJson: draft })).statusCode).toBe(400);
    }
    expect(await db.select().from(flowVersions).where(eq(flowVersions.flowId, id))).toHaveLength(0);
  });

  it("publishes a flow whose references all exist", async () => {
    const [q] = await db.insert(queues).values({ name: `FQ${num()}`, number: num() }).returning();
    made.queues.push(q.id);
    const created = await call("POST", "/flows", { name: `Sound ${num()}` });
    const id = created.json().id as string;
    made.flows.push(id);
    await db.update(flows).set({ draftJson: graph("queue", { queueNumber: q.number }) }).where(eq(flows.id, id));
    expect((await call("POST", `/flows/${id}/validate`, {})).json()).toEqual({ ok: true, errors: [] });
    expect((await call("POST", `/flows/${id}/publish`, {})).statusCode).toBe(200);
    // Published flows keep the queue in use: remove the flow before the queue.
    await db.delete(flows).where(eq(flows.id, id));
  });
});
