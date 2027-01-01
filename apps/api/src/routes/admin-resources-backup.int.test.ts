import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  apiKeys,
  auditLog,
  blacklist,
  devices,
  extensionForwarding,
  extensions,
  flows,
  flowVersions,
  holidays,
  inboundRoutes,
  mohClasses,
  outboundRoutes,
  prompts,
  queueMembers,
  queues,
  ringGroupMembers,
  ringGroups,
  scheduleRanges,
  schedules,
  secrets,
  spendLimits,
  trunks,
  webhooks,
  webWidgets,
} from "../db/schema.js";
import { encrypt } from "../lib/crypto.js";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";

/** A backup holds the whole configuration, and restoring it brings all of it back. */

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

beforeEach(async () => {
  fx = await seedActors();
});

type Seeded = Awaited<ReturnType<typeof seed>>;
let seeded: Seeded | null = null;

afterEach(async () => {
  if (seeded) await wipe(seeded);
  seeded = null;
  await cleanupActors(fx);
});

const call = (method: "GET" | "POST", url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1/admin${url}`, headers: auth(fx.adminToken), ...(payload === undefined ? {} : { payload }) });

async function seed() {
  const [ext] = await db.insert(extensions).values({ number: `6${num()}`, name: "Backup Ext", sipSecretEnc: encrypt("sip-pw-1"), email: "b@test.local" }).returning();
  const [other] = await db.insert(extensions).values({ number: `6${num()}`, name: "Backup Other", sipSecretEnc: encrypt("sip-pw-2") }).returning();
  const [fwd] = await db.insert(extensionForwarding).values({ extensionId: ext.id, condition: "busy", destType: "extension", destId: other.id }).returning();
  const [device] = await db.insert(devices).values({ extensionId: ext.id, mac: `02:00:00:${num().match(/../g)!.join(":")}`, model: "T46" }).returning();
  const [limit] = await db.insert(spendLimits).values({ scope: "extension", scopeId: ext.id, dailyLimitMinutes: 45, monthlyLimitMinutes: 900 }).returning();
  const [trunk] = await db.insert(trunks).values({ name: `BT ${num()}`, host: "sip.backup.test", secretEnc: "enc-trunk" }).returning();
  const [moh] = await db.insert(mohClasses).values({ name: `bmoh-${num()}`, files: ["a.wav"] }).returning();
  const [prompt] = await db.insert(prompts).values({ name: `BP ${num()}`, ttsText: "merhaba", language: "tr" }).returning();
  const [secret] = await db.insert(secrets).values({ name: `BS ${num()}`, valueEnc: "enc-secret" }).returning();
  const [sched] = await db.insert(schedules).values({ name: `BSch ${num()}`, closedDestType: "hangup" }).returning();
  const [range] = await db.insert(scheduleRanges).values({ scheduleId: sched.id, dayOfWeek: 1, startTime: "09:00", endTime: "18:00" }).returning();
  const [holiday] = await db.insert(holidays).values({ scheduleId: sched.id, date: "2031-01-01", name: "Backup day" }).returning();
  const [flow] = await db.insert(flows).values({ name: `BF ${num()}`, draftJson: { nodes: [], edges: [], variables: [] } }).returning();
  const [version] = await db.insert(flowVersions).values({ flowId: flow.id, version: 1, json: { nodes: [], edges: [], variables: ["v1"] } }).returning();
  await db.update(flows).set({ publishedVersionId: version.id }).where(eq(flows.id, flow.id));
  const [group] = await db.insert(ringGroups).values({ name: `BG ${num()}`, number: num(), strategy: "linear" }).returning();
  await db.insert(ringGroupMembers).values([
    { ringGroupId: group.id, extensionId: other.id, sortOrder: 0 },
    { ringGroupId: group.id, extensionId: ext.id, sortOrder: 1 },
  ]);
  const [queue] = await db.insert(queues).values({ name: `BQ ${num()}`, number: num(), scheduleId: sched.id, mohId: moh.id, maxWait: 77 }).returning();
  await db.insert(queueMembers).values({ queueId: queue.id, extensionId: ext.id, penalty: 3, paused: true, pauseReason: "lunch" });
  const [inbound] = await db.insert(inboundRoutes).values({ did: `90${num()}`, destType: "queue", destId: queue.id, priority: 7 }).returning();
  const [outbound] = await db.insert(outboundRoutes).values({ name: `BO ${num()}`, pattern: "0X.", trunkIds: [trunk.id] }).returning();
  const [blocked] = await db.insert(blacklist).values({ pattern: `0900${num()}`, direction: "both", note: "backup" }).returning();
  const [hook] = await db.insert(webhooks).values({ url: "https://backup.test/hook", events: ["call.ended"], secret: "hook-secret" }).returning();
  const [key] = await db
    .insert(apiKeys)
    .values({ name: `BK ${num()}`, keyHash: "h", keyPrefix: "monosip_bk", keyId: `monosip_${num()}`, barrierHash: "h", permissions: ["cdr"], expiresAt: new Date("2032-01-01T00:00:00Z") })
    .returning();
  const [widget] = await db
    .insert(webWidgets)
    .values({ publicKey: `pk${num()}`, name: `BW ${num()}`, number: `8${num()}`, destType: "queue", destId: queue.id, allowedOrigins: ["https://backup.test"] })
    .returning();
  return { ext, other, fwd, device, limit, trunk, moh, prompt, secret, sched, range, holiday, flow, version, group, queue, inbound, outbound, blocked, hook, key, widget };
}

async function wipe(s: Seeded) {
  await db.delete(webWidgets).where(eq(webWidgets.id, s.widget.id));
  await db.delete(apiKeys).where(eq(apiKeys.id, s.key.id));
  await db.delete(webhooks).where(eq(webhooks.id, s.hook.id));
  await db.delete(blacklist).where(eq(blacklist.id, s.blocked.id));
  await db.delete(outboundRoutes).where(eq(outboundRoutes.id, s.outbound.id));
  await db.delete(inboundRoutes).where(eq(inboundRoutes.id, s.inbound.id));
  await db.delete(queues).where(eq(queues.id, s.queue.id));
  await db.delete(ringGroups).where(eq(ringGroups.id, s.group.id));
  await db.delete(flows).where(eq(flows.id, s.flow.id));
  await db.delete(schedules).where(eq(schedules.id, s.sched.id));
  await db.delete(secrets).where(eq(secrets.id, s.secret.id));
  await db.delete(prompts).where(eq(prompts.id, s.prompt.id));
  await db.delete(mohClasses).where(eq(mohClasses.id, s.moh.id));
  await db.delete(trunks).where(eq(trunks.id, s.trunk.id));
  await db.delete(spendLimits).where(eq(spendLimits.id, s.limit.id));
  await db.delete(extensions).where(inArray(extensions.id, [s.ext.id, s.other.id]));
}

/** Every seeded row as it is stored now, for a before/after comparison. */
async function snapshot(s: Seeded) {
  const one = async <T>(rows: Promise<T[]>) => (await rows)[0] ?? null;
  return {
    ext: await one(db.select().from(extensions).where(eq(extensions.id, s.ext.id))),
    other: await one(db.select().from(extensions).where(eq(extensions.id, s.other.id))),
    fwd: await db.select().from(extensionForwarding).where(eq(extensionForwarding.extensionId, s.ext.id)),
    device: await one(db.select().from(devices).where(eq(devices.id, s.device.id))),
    limit: await one(db.select().from(spendLimits).where(eq(spendLimits.id, s.limit.id))),
    trunk: await one(db.select().from(trunks).where(eq(trunks.id, s.trunk.id))),
    moh: await one(db.select().from(mohClasses).where(eq(mohClasses.id, s.moh.id))),
    prompt: await one(db.select().from(prompts).where(eq(prompts.id, s.prompt.id))),
    secret: await one(db.select().from(secrets).where(eq(secrets.id, s.secret.id))),
    sched: await one(db.select().from(schedules).where(eq(schedules.id, s.sched.id))),
    ranges: await db.select().from(scheduleRanges).where(eq(scheduleRanges.scheduleId, s.sched.id)),
    holiday: await one(db.select().from(holidays).where(eq(holidays.id, s.holiday.id))),
    flow: await one(db.select().from(flows).where(eq(flows.id, s.flow.id))),
    version: await one(db.select().from(flowVersions).where(eq(flowVersions.id, s.version.id))),
    group: await one(db.select().from(ringGroups).where(eq(ringGroups.id, s.group.id))),
    groupMembers: await db.select().from(ringGroupMembers).where(eq(ringGroupMembers.ringGroupId, s.group.id)).orderBy(ringGroupMembers.sortOrder),
    queue: await one(db.select().from(queues).where(eq(queues.id, s.queue.id))),
    queueMembers: await db.select().from(queueMembers).where(eq(queueMembers.queueId, s.queue.id)),
    inbound: await one(db.select().from(inboundRoutes).where(eq(inboundRoutes.id, s.inbound.id))),
    outbound: await one(db.select().from(outboundRoutes).where(eq(outboundRoutes.id, s.outbound.id))),
    blocked: await one(db.select().from(blacklist).where(eq(blacklist.id, s.blocked.id))),
    hook: await one(db.select().from(webhooks).where(eq(webhooks.id, s.hook.id))),
    key: await one(db.select().from(apiKeys).where(eq(apiKeys.id, s.key.id))),
    widget: await one(db.select().from(webWidgets).where(eq(webWidgets.id, s.widget.id))),
  };
}

describe("backup and restore", () => {
  it("puts every kind of configuration into the backup", async () => {
    seeded = await seed();
    const res = await call("GET", "/backups");
    expect(res.statusCode).toBe(200);
    const backup = res.json() as Record<string, Array<{ id: string }>> & { format: string; notIncluded: string[] };
    expect(backup.format).toBe("monosip-backup-v2");
    expect(backup.notIncluded.join(" ")).toMatch(/audio files/i);
    const expected: Record<string, string> = {
      extensions: seeded.ext.id,
      extensionForwarding: seeded.fwd.id,
      devices: seeded.device.id,
      spendLimits: seeded.limit.id,
      trunks: seeded.trunk.id,
      mohClasses: seeded.moh.id,
      prompts: seeded.prompt.id,
      secrets: seeded.secret.id,
      schedules: seeded.sched.id,
      scheduleRanges: seeded.range.id,
      holidays: seeded.holiday.id,
      flows: seeded.flow.id,
      flowVersions: seeded.version.id,
      ringGroups: seeded.group.id,
      queues: seeded.queue.id,
      inboundRoutes: seeded.inbound.id,
      outboundRoutes: seeded.outbound.id,
      blacklist: seeded.blocked.id,
      webhooks: seeded.hook.id,
      apiKeys: seeded.key.id,
      widgets: seeded.widget.id,
    };
    for (const [key, id] of Object.entries(expected)) {
      expect(`${key}:${backup[key]?.some((row) => row.id === id)}`).toBe(`${key}:true`);
    }
    expect(backup.ringGroupMembers.filter((m) => (m as unknown as { ringGroupId: string }).ringGroupId === seeded!.group.id)).toHaveLength(2);
    expect(backup.queueMembers.filter((m) => (m as unknown as { queueId: string }).queueId === seeded!.queue.id)).toHaveLength(1);
    expect(Array.isArray(backup.settings)).toBe(true);
  });

  it("brings back everything that was deleted after the backup", async () => {
    seeded = await seed();
    const before = await snapshot(seeded);
    const backup = (await call("POST", "/backups")).json();
    await wipe(seeded);
    expect((await snapshot(seeded)).ext).toBeNull();

    const res = await call("POST", "/backups/restore", backup);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, format: "monosip-backup-v2" });
    expect(res.json().restored).toBeGreaterThan(20);
    expect(await snapshot(seeded)).toEqual(before);
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "backup.restore"), eq(auditLog.actorId, fx.adminId)));
    expect(entry?.after).toMatchObject({ format: "monosip-backup-v2" });
  });

  it("puts changed objects back and leaves newer ones alone", async () => {
    seeded = await seed();
    const before = await snapshot(seeded);
    const backup = (await call("GET", "/backups")).json();

    await db.update(queues).set({ name: "changed", maxWait: 1, scheduleId: null }).where(eq(queues.id, seeded.queue.id));
    await db.delete(queueMembers).where(eq(queueMembers.queueId, seeded.queue.id));
    await db.insert(queueMembers).values({ queueId: seeded.queue.id, extensionId: seeded.other.id });
    await db.delete(ringGroupMembers).where(eq(ringGroupMembers.ringGroupId, seeded.group.id));
    await db.delete(scheduleRanges).where(eq(scheduleRanges.scheduleId, seeded.sched.id));
    await db.delete(extensionForwarding).where(eq(extensionForwarding.extensionId, seeded.ext.id));
    await db.update(extensions).set({ name: "changed", dnd: true }).where(eq(extensions.id, seeded.ext.id));
    await db.update(flows).set({ draftJson: { nodes: [], edges: [], variables: ["changed"] }, publishedVersionId: null }).where(eq(flows.id, seeded.flow.id));
    const [newer] = await db.insert(blacklist).values({ pattern: `0800${num()}` }).returning();

    const res = await call("POST", "/backups/restore", backup);
    expect(res.statusCode).toBe(200);
    const after = await snapshot(seeded);
    // Flows are stamped with the time of the restore.
    expect({ ...after, flow: { ...after.flow, updatedAt: null } }).toEqual({ ...before, flow: { ...before.flow, updatedAt: null } });
    expect(await db.select().from(blacklist).where(eq(blacklist.id, newer.id))).toHaveLength(1);
    await db.delete(blacklist).where(eq(blacklist.id, newer.id));
  });

  it("changes nothing when part of the backup cannot be restored", async () => {
    seeded = await seed();
    const before = await snapshot(seeded);
    const broken = {
      format: "monosip-backup-v2",
      trunks: [{ ...seeded.trunk, name: "renamed by a broken backup" }],
      // A queue without a number cannot be stored.
      queues: [{ id: seeded.queue.id, name: "no number", number: null }],
    };
    const res = await call("POST", "/backups/restore", broken);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/nothing was changed/i);
    expect(await snapshot(seeded)).toEqual(before);

    const noId = await call("POST", "/backups/restore", { format: "monosip-backup-v2", trunks: [{ name: "x", host: "y" }] });
    expect(noId.statusCode).toBe(400);
    const notRows = await call("POST", "/backups/restore", { format: "monosip-backup-v2", trunks: "all of them" });
    expect(notRows.statusCode).toBe(400);
  });

  it("restores a backup that holds only some of the configuration", async () => {
    seeded = await seed();
    const res = await call("POST", "/backups/restore", {
      format: "monosip-backup-v2",
      settings: [],
      queues: [{ ...seeded.queue, name: "partial restore" }],
      // Members of a queue the backup does not hold are left out.
      queueMembers: [{ id: crypto.randomUUID(), queueId: crypto.randomUUID(), extensionId: seeded.ext.id }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().restored).toBe(1);
    const after = await snapshot(seeded);
    expect(after.queue?.name).toBe("partial restore");
    expect(after.queueMembers).toEqual([]);
  });
});
