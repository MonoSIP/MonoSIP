import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import { emptyFlow } from "@monosip/shared";
import { db } from "../db/client.js";
import {
  extensions,
  flows,
  flowVersions,
  inboundRoutes,
  outboundRoutes,
  queueMembers,
  queues,
  ringGroupMembers,
  ringGroups,
  scheduleRanges,
  schedules,
  secrets,
  trunks,
} from "../db/schema.js";
import { encrypt } from "../lib/crypto.js";
import {
  auth,
  buildApp,
  cleanupActors,
  closeDb,
  seedActors,
  type Fixtures,
} from "../test/helpers.js";

/**
 * Flow-level coverage for the PBX object routes: trunks, routes, ring groups,
 * queues, schedules and IVR flows — partial PATCH semantics, dial-number
 * conflicts, not-found paths and the HTTP test probe.
 */

let app: FastifyInstance;
let fx: Fixtures;
const made = {
  trunks: [] as string[],
  inbound: [] as string[],
  outbound: [] as string[],
  groups: [] as string[],
  queues: [] as string[],
  schedules: [] as string[],
  flows: [] as string[],
  secrets: [] as string[],
  exts: [] as string[],
};

let probe: Server;
let probeUrl = "";
let lastProbe: { method?: string; headers: IncomingHttpHeaders; body: string } = {
  headers: {},
  body: "",
};

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  probe = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      lastProbe = { method: req.method, headers: req.headers, body };
      res.writeHead(201, { "content-type": "text/plain" });
      res.end(`pong:${req.method}`);
    });
  });
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  probeUrl = `http://127.0.0.1:${(probe.address() as AddressInfo).port}/hook`;
});

afterAll(async () => {
  await new Promise((r) => probe.close(r));
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
});

afterEach(async () => {
  const del = async (table: Parameters<typeof db.delete>[0], col: never, ids: string[]) => {
    if (ids.length) await db.delete(table).where(inArray(col, ids));
    ids.length = 0;
  };
  await del(trunks, trunks.id as never, made.trunks);
  await del(inboundRoutes, inboundRoutes.id as never, made.inbound);
  await del(outboundRoutes, outboundRoutes.id as never, made.outbound);
  await del(ringGroups, ringGroups.id as never, made.groups);
  await del(queues, queues.id as never, made.queues);
  await del(schedules, schedules.id as never, made.schedules);
  if (made.flows.length) await db.delete(flowVersions).where(inArray(flowVersions.flowId, made.flows));
  await del(flows, flows.id as never, made.flows);
  await del(secrets, secrets.id as never, made.secrets);
  await del(extensions, extensions.id as never, made.exts);
  await cleanupActors(fx);
});

const H = () => auth(fx.adminToken);
const UNKNOWN = "00000000-0000-0000-0000-000000000000";
const req = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as "GET", url, headers: H(), payload: payload as never });

let seq = 0;
/** 6-digit numbers in a band no other suite uses (83xxxx). */
async function freeNumber(): Promise<string> {
  for (;;) {
    const num = `83${String((Date.now() + seq++ * 7919) % 10000).padStart(4, "0")}`;
    const taken = [
      ...(await db.select().from(extensions).where(eq(extensions.number, num))),
      ...(await db.select().from(queues).where(eq(queues.number, num))),
      ...(await db.select().from(ringGroups).where(eq(ringGroups.number, num))),
      ...(await db.select().from(flows).where(eq(flows.extensionNumber, num))),
    ];
    if (!taken.length) return num;
  }
}

/** Number of a fresh SIP extension (the seeded one's number is too long for queues). */
async function extensionNumber(): Promise<string> {
  const [row] = await db
    .insert(extensions)
    .values({ number: await freeNumber(), name: "Clash Ext", sipSecretEnc: "enc" })
    .returning();
  made.exts.push(row.id);
  return row.number;
}

// ------------------------------------------------------------------ trunks

describe("trunks", () => {
  async function createTrunk(over: Record<string, unknown> = {}) {
    const res = await req("POST", "/api/v1/admin/trunks", {
      name: "Flow Trunk",
      host: "sip.example.com",
      username: "acct",
      secret: "s3cret",
      port: 5070,
      transport: "tcp",
      register: false,
      codecs: ["alaw"],
      maxChannels: 4,
      enabled: false,
      ...over,
    });
    expect(res.statusCode).toBe(200);
    const row = res.json() as { id: string };
    made.trunks.push(row.id);
    return row.id;
  }

  it("PATCH changes only the fields it sends (no schema defaults leak in)", async () => {
    const id = await createTrunk();
    const res = await req("PATCH", `/api/v1/admin/trunks/${id}`, { name: "Renamed Trunk" });
    expect(res.statusCode).toBe(200);
    const [row] = await db.select().from(trunks).where(eq(trunks.id, id));
    expect(row).toMatchObject({
      name: "Renamed Trunk",
      port: 5070,
      transport: "tcp",
      register: false,
      codecs: ["alaw"],
      maxChannels: 4,
      enabled: false,
    });
  });

  it("PATCH with an empty body returns the trunk unchanged without its secret", async () => {
    const id = await createTrunk();
    const res = await req("PATCH", `/api/v1/admin/trunks/${id}`, {});
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body.id).toBe(id);
    expect(body.port).toBe(5070);
    expect(body.secretEnc).toBeUndefined();
  });

  it("PATCH returns 404 for an unknown trunk, with or without fields", async () => {
    expect((await req("PATCH", `/api/v1/admin/trunks/${UNKNOWN}`, {})).statusCode).toBe(404);
    expect(
      (await req("PATCH", `/api/v1/admin/trunks/${UNKNOWN}`, { name: "Ghost" })).statusCode,
    ).toBe(404);
  });

  it("GET /trunks/:id/status returns 404 for an unknown trunk", async () => {
    expect((await req("GET", `/api/v1/admin/trunks/${UNKNOWN}/status`)).statusCode).toBe(404);
  });
});

// ------------------------------------------------------------------ routes

describe("inbound / outbound routes", () => {
  it("PATCH and DELETE reject an unknown kind with 400 and keep the rows", async () => {
    const [row] = await db
      .insert(outboundRoutes)
      .values({ name: "Keep", pattern: "_0X.", trunkIds: [] })
      .returning();
    made.outbound.push(row.id);
    expect((await req("PATCH", `/api/v1/admin/routes/sideways/${row.id}`, {})).statusCode).toBe(400);
    expect((await req("DELETE", `/api/v1/admin/routes/sideways/${row.id}`)).statusCode).toBe(400);
    const [still] = await db.select().from(outboundRoutes).where(eq(outboundRoutes.id, row.id));
    expect(still).toBeDefined();
    expect((await req("DELETE", `/api/v1/admin/routes/outbound/${row.id}`)).statusCode).toBe(200);
    const gone = await db.select().from(outboundRoutes).where(eq(outboundRoutes.id, row.id));
    expect(gone).toHaveLength(0);
  });

  it("an outbound PATCH keeps prefix, prepend, permission and enabled it did not send", async () => {
    const [row] = await db
      .insert(outboundRoutes)
      .values({
        name: "Intl",
        pattern: "_00X.",
        trunkIds: [],
        stripPrefix: 2,
        prepend: "9",
        requiredPermission: "international",
        enabled: false,
      })
      .returning();
    made.outbound.push(row.id);
    const res = await req("PATCH", `/api/v1/admin/routes/outbound/${row.id}`, { name: "Intl 2" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      name: "Intl 2",
      stripPrefix: 2,
      prepend: "9",
      requiredPermission: "international",
      enabled: false,
    });
  });

  it("an inbound PATCH keeps the priority it did not send; an empty PATCH is 400", async () => {
    const [row] = await db
      .insert(inboundRoutes)
      .values({ did: "902120000001", priority: 7, destType: "hangup", destId: null })
      .returning();
    made.inbound.push(row.id);
    const res = await req("PATCH", `/api/v1/admin/routes/inbound/${row.id}`, { did: "902120000002" });
    expect(res.json()).toMatchObject({ did: "902120000002", priority: 7 });
    expect((await req("PATCH", `/api/v1/admin/routes/inbound/${row.id}`, {})).statusCode).toBe(400);
    expect((await req("PATCH", `/api/v1/admin/routes/outbound/${row.id}`, {})).statusCode).toBe(400);
  });
});

// ------------------------------------------------------------------ ring groups

describe("ring groups", () => {
  async function createGroup(number: string, memberIds: string[] = []) {
    const res = await req("POST", "/api/v1/admin/ring-groups", {
      name: "Sales RG",
      number,
      strategy: "linear",
      ringSeconds: 40,
      memberIds,
    });
    expect(res.statusCode).toBe(200);
    const id = (res.json() as { id: string }).id;
    made.groups.push(id);
    return id;
  }

  it("PATCH replaces members in order and keeps unsent fields", async () => {
    const [ext2] = await db
      .insert(extensions)
      .values({ number: await freeNumber(), name: "Second", sipSecretEnc: "enc" })
      .returning();
    made.exts.push(ext2.id);
    const id = await createGroup(await freeNumber(), [fx.extensionId]);
    const res = await req("PATCH", `/api/v1/admin/ring-groups/${id}`, {
      memberIds: [ext2.id, fx.extensionId],
    });
    expect(res.json()).toEqual({ ok: true });
    const members = await db
      .select()
      .from(ringGroupMembers)
      .where(eq(ringGroupMembers.ringGroupId, id))
      .orderBy(ringGroupMembers.sortOrder);
    expect(members.map((m) => m.extensionId)).toEqual([ext2.id, fx.extensionId]);

    // A rename alone keeps strategy, ring time and members.
    await req("PATCH", `/api/v1/admin/ring-groups/${id}`, { name: "Renamed RG" });
    const [row] = await db.select().from(ringGroups).where(eq(ringGroups.id, id));
    expect(row).toMatchObject({ name: "Renamed RG", strategy: "linear", ringSeconds: 40 });
    const after = await db.select().from(ringGroupMembers).where(eq(ringGroupMembers.ringGroupId, id));
    expect(after).toHaveLength(2);

    await req("PATCH", `/api/v1/admin/ring-groups/${id}`, { memberIds: [] });
    const none = await db.select().from(ringGroupMembers).where(eq(ringGroupMembers.ringGroupId, id));
    expect(none).toHaveLength(0);
  });

  it("answers 409 when the number is taken by an extension or another group", async () => {
    const extNum = await extensionNumber();
    const res = await req("POST", "/api/v1/admin/ring-groups", { name: "Clash", number: extNum });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toContain("already exists");

    const num = await freeNumber();
    const a = await createGroup(num);
    const dup = await req("POST", "/api/v1/admin/ring-groups", { name: "Dup", number: num });
    expect(dup.statusCode).toBe(409);
    expect((dup.json() as { error: string }).error).toContain("ring group");

    const b = await createGroup(await freeNumber());
    const moved = await req("PATCH", `/api/v1/admin/ring-groups/${b}`, { number: num });
    expect(moved.statusCode).toBe(409);
    // Saving a group with its own number is not a clash.
    expect((await req("PATCH", `/api/v1/admin/ring-groups/${a}`, { number: num })).statusCode).toBe(200);
  });
});

// ------------------------------------------------------------------ queues

describe("queues", () => {
  async function createQueue(number: string, members: unknown[] = []) {
    const res = await req("POST", "/api/v1/admin/queues", {
      name: "Support Q",
      number,
      strategy: "ringall",
      wrapup: 30,
      callbackEnabled: true,
      members,
    });
    expect(res.statusCode).toBe(200);
    const id = (res.json() as { id: string }).id;
    made.queues.push(id);
    return id;
  }

  it("PATCH members replaces them; a rename keeps strategy, wrap-up and members", async () => {
    const id = await createQueue(await freeNumber());
    const res = await req("PATCH", `/api/v1/admin/queues/${id}`, {
      members: [{ extensionId: fx.extensionId, penalty: 3, paused: true }],
    });
    expect(res.json()).toEqual({ ok: true });
    let members = await db.select().from(queueMembers).where(eq(queueMembers.queueId, id));
    expect(members).toMatchObject([{ extensionId: fx.extensionId, penalty: 3, paused: true }]);

    await req("PATCH", `/api/v1/admin/queues/${id}`, { name: "Support Q2" });
    const [row] = await db.select().from(queues).where(eq(queues.id, id));
    expect(row).toMatchObject({
      name: "Support Q2",
      strategy: "ringall",
      wrapup: 30,
      callbackEnabled: true,
    });
    members = await db.select().from(queueMembers).where(eq(queueMembers.queueId, id));
    expect(members).toHaveLength(1);

    await req("PATCH", `/api/v1/admin/queues/${id}`, { members: [] });
    members = await db.select().from(queueMembers).where(eq(queueMembers.queueId, id));
    expect(members).toHaveLength(0);
  });

  it("answers 409 for a number used by an extension or another queue", async () => {
    const clash = await req("POST", "/api/v1/admin/queues", {
      name: "Clash",
      number: await extensionNumber(),
    });
    expect(clash.statusCode).toBe(409);
    const num = await freeNumber();
    const a = await createQueue(num);
    const b = await createQueue(await freeNumber());
    expect((await req("PATCH", `/api/v1/admin/queues/${b}`, { number: num })).statusCode).toBe(409);
    expect((await req("PATCH", `/api/v1/admin/queues/${a}`, { number: num })).statusCode).toBe(200);
  });
});

// ------------------------------------------------------------------ schedules

describe("schedules", () => {
  it("lists schedules with their ranges and PATCHes overrideUntil and ranges", async () => {
    const created = await req("POST", "/api/v1/admin/schedules", {
      name: "Office Hours",
      overrideMode: "open",
      ranges: [{ dayOfWeek: 1, startTime: "09:00", endTime: "18:00", status: "open" }],
    });
    const id = (created.json() as { id: string }).id;
    made.schedules.push(id);

    const list = await req("GET", "/api/v1/admin/schedules");
    const mine = (list.json() as Array<{ id: string; ranges: unknown[] }>).find((s) => s.id === id)!;
    expect(mine.ranges).toHaveLength(1);

    const until = "2030-01-01T00:00:00.000Z";
    await req("PATCH", `/api/v1/admin/schedules/${id}`, { overrideUntil: until });
    let [row] = await db.select().from(schedules).where(eq(schedules.id, id));
    expect(row.overrideUntil?.toISOString()).toBe(until);
    // Unsent fields keep their values: mode stays "open", ranges stay.
    expect(row.overrideMode).toBe("open");
    expect(await db.select().from(scheduleRanges).where(eq(scheduleRanges.scheduleId, id))).toHaveLength(1);

    await req("PATCH", `/api/v1/admin/schedules/${id}`, { overrideUntil: null, ranges: [] });
    [row] = await db.select().from(schedules).where(eq(schedules.id, id));
    expect(row.overrideUntil).toBeNull();
    expect(await db.select().from(scheduleRanges).where(eq(scheduleRanges.scheduleId, id))).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ flows

describe("flows", () => {
  async function createFlow(extensionNumber?: string) {
    const res = await req("POST", "/api/v1/admin/flows", {
      name: "IVR Flow",
      ...(extensionNumber ? { extensionNumber } : {}),
    });
    expect(res.statusCode).toBe(200);
    const id = (res.json() as { id: string }).id;
    made.flows.push(id);
    return id;
  }

  it("PATCH extensionNumber checks flows, extensions, queues and ring groups", async () => {
    const taken = await freeNumber();
    await createFlow(taken);
    const id = await createFlow();
    let res = await req("PATCH", `/api/v1/admin/flows/${id}`, { extensionNumber: taken });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toContain("another flow");

    res = await req("PATCH", `/api/v1/admin/flows/${id}`, { extensionNumber: await extensionNumber() });
    expect((res.json() as { error: string }).error).toContain("SIP extension");

    const qNum = await freeNumber();
    const [q] = await db.insert(queues).values({ name: "FQ", number: qNum }).returning();
    made.queues.push(q.id);
    res = await req("PATCH", `/api/v1/admin/flows/${id}`, { extensionNumber: qNum });
    expect((res.json() as { error: string }).error).toContain("is a queue");

    const gNum = await freeNumber();
    const [g] = await db.insert(ringGroups).values({ name: "FG", number: gNum }).returning();
    made.groups.push(g.id);
    res = await req("PATCH", `/api/v1/admin/flows/${id}`, { extensionNumber: gNum });
    expect((res.json() as { error: string }).error).toContain("ring group");

    const own = await freeNumber();
    res = await req("PATCH", `/api/v1/admin/flows/${id}`, { extensionNumber: own });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { extensionNumber: string }).extensionNumber).toBe(own);
    // Re-saving its own number is fine; null clears it.
    expect((await req("PATCH", `/api/v1/admin/flows/${id}`, { extensionNumber: own })).statusCode).toBe(200);
    res = await req("PATCH", `/api/v1/admin/flows/${id}`, { extensionNumber: null });
    expect((res.json() as { extensionNumber: string | null }).extensionNumber).toBeNull();
  });

  it("draft read/write, versions list and delete", async () => {
    const id = await createFlow(await freeNumber());
    const draft = await req("GET", `/api/v1/admin/flows/${id}/draft`);
    expect((draft.json() as { id: string }).id).toBe(id);

    const flow = emptyFlow();
    expect((await req("PUT", `/api/v1/admin/flows/${id}/draft`, flow)).json()).toEqual({ ok: true });

    const versions = await req("GET", `/api/v1/admin/flows/${id}/versions`);
    expect(versions.json()).toEqual([]);

    expect((await req("DELETE", `/api/v1/admin/flows/${id}`)).json()).toEqual({ ok: true });
    expect(await db.select().from(flows).where(eq(flows.id, id))).toHaveLength(0);
    // A flow without a dial number deletes too.
    const plain = await createFlow();
    expect((await req("DELETE", `/api/v1/admin/flows/${plain}`)).statusCode).toBe(200);
  });

  it("returns 404 for unknown flows on draft, delete, simulate and draft save", async () => {
    expect((await req("GET", `/api/v1/admin/flows/${UNKNOWN}/draft`)).statusCode).toBe(404);
    expect((await req("DELETE", `/api/v1/admin/flows/${UNKNOWN}`)).statusCode).toBe(404);
    expect(
      (await req("POST", `/api/v1/admin/flows/${UNKNOWN}/simulate`, { caller: "1", did: "2" }))
        .statusCode,
    ).toBe(404);
    expect((await req("PUT", `/api/v1/admin/flows/${UNKNOWN}/draft`, emptyFlow())).statusCode).toBe(404);
  });

  it("simulates the draft and validates the simulate body", async () => {
    const id = await createFlow();
    const res = await req("POST", `/api/v1/admin/flows/${id}/simulate`, {
      caller: "05321234567",
      did: "902120000000",
      dtmfSequence: ["1"],
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray((res.json() as { steps: unknown[] }).steps)).toBe(true);
    expect((await req("POST", `/api/v1/admin/flows/${id}/simulate`, { caller: "1" })).statusCode).toBe(400);
  });
});

// ------------------------------------------------------------------ test-http

describe("POST /flows/test-http", () => {
  const url = "/api/v1/admin/flows/test-http";

  async function secret(value: string) {
    const [row] = await db
      .insert(secrets)
      .values({ name: `probe-${Date.now()}-${seq++}`, valueEnc: encrypt(value) })
      .returning();
    made.secrets.push(row.id);
    return row.id;
  }

  it("GETs the URL and returns status and body", async () => {
    const res = await req("POST", url, { url: probeUrl, headers: { "x-extra": "1" } });
    expect(res.json()).toEqual({ status: 201, body: "pong:GET" });
    expect(lastProbe.headers["x-extra"]).toBe("1");
    expect(lastProbe.body).toBe("");
  });

  it("sends a body for POST and injects bearer, basic and custom-header secrets", async () => {
    const sid = await secret("tok-123");
    await req("POST", url, { url: probeUrl, method: "post", body: "{\"a\":1}", authType: "bearer", secretId: sid });
    expect(lastProbe.method).toBe("POST");
    expect(lastProbe.body).toBe("{\"a\":1}");
    expect(lastProbe.headers.authorization).toBe("Bearer tok-123");

    await req("POST", url, { url: probeUrl, authType: "basic", secretId: sid });
    expect(lastProbe.headers.authorization).toBe("Basic tok-123");

    await req("POST", url, { url: probeUrl, authType: "header", secretId: sid, authHeader: "X-Token" });
    expect(lastProbe.headers["x-token"]).toBe("tok-123");

    await req("POST", url, { url: probeUrl, authType: "header", secretId: sid });
    expect(lastProbe.headers["x-api-key"]).toBe("tok-123");
  });

  it("ignores the secret for authType none or an unknown secret id", async () => {
    const sid = await secret("unused");
    await req("POST", url, { url: probeUrl, authType: "none", secretId: sid });
    expect(lastProbe.headers.authorization).toBeUndefined();
    await req("POST", url, { url: probeUrl, authType: "bearer", secretId: UNKNOWN });
    expect(lastProbe.headers.authorization).toBeUndefined();
  });

  it("does not send a body with HEAD and reports fetch failures as 400", async () => {
    const head = await req("POST", url, { url: probeUrl, method: "HEAD", body: "ignored" });
    expect(head.json()).toEqual({ status: 201, body: "" });
    const down = await req("POST", url, { url: "http://127.0.0.1:1/", timeoutMs: 1000 });
    expect(down.statusCode).toBe(400);
    expect((down.json() as { error: string }).error).toBeTruthy();
    expect((await req("POST", url, { url: "not a url" })).statusCode).toBe(400);
  });
});
