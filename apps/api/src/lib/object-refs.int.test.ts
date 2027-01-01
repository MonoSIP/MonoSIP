import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  extensionForwarding,
  extensions,
  flows,
  flowVersions,
  inboundRoutes,
  mohClasses,
  outboundRoutes,
  prompts,
  queues,
  ringGroups,
  schedules,
  settings,
  trunks,
  webWidgets,
} from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import {
  describeReferences,
  destinationError,
  findReferences,
  isUuid,
  missingIds,
  objectExists,
} from "./object-refs.js";

const ZERO = "00000000-0000-4000-8000-000000000000";
let seq = 0;
const num = () => `${Date.now()}${seq++}`.slice(-7);

const made = {
  extensions: [] as string[],
  queues: [] as string[],
  ringGroups: [] as string[],
  schedules: [] as string[],
  flows: [] as string[],
  inbound: [] as string[],
  outbound: [] as string[],
  trunks: [] as string[],
  widgets: [] as string[],
  moh: [] as string[],
  prompts: [] as string[],
};
let settingsBefore: Array<typeof settings.$inferSelect> = [];

beforeEach(async () => {
  settingsBefore = await db.select().from(settings);
});

afterEach(async () => {
  await db.delete(settings);
  if (settingsBefore.length) await db.insert(settings).values(settingsBefore);
  if (made.widgets.length) await db.delete(webWidgets).where(inArray(webWidgets.id, made.widgets));
  if (made.inbound.length) await db.delete(inboundRoutes).where(inArray(inboundRoutes.id, made.inbound));
  if (made.outbound.length) await db.delete(outboundRoutes).where(inArray(outboundRoutes.id, made.outbound));
  if (made.queues.length) await db.delete(queues).where(inArray(queues.id, made.queues));
  if (made.ringGroups.length) await db.delete(ringGroups).where(inArray(ringGroups.id, made.ringGroups));
  if (made.schedules.length) await db.delete(schedules).where(inArray(schedules.id, made.schedules));
  if (made.flows.length) await db.delete(flows).where(inArray(flows.id, made.flows));
  if (made.trunks.length) await db.delete(trunks).where(inArray(trunks.id, made.trunks));
  if (made.moh.length) await db.delete(mohClasses).where(inArray(mohClasses.id, made.moh));
  if (made.prompts.length) await db.delete(prompts).where(inArray(prompts.id, made.prompts));
  if (made.extensions.length) await db.delete(extensions).where(inArray(extensions.id, made.extensions));
  for (const list of Object.values(made)) list.length = 0;
});

afterAll(async () => {
  await closeDb();
});

async function ext(extra: Partial<typeof extensions.$inferInsert> = {}) {
  const [row] = await db.insert(extensions).values({ number: `5${num()}`, name: "Ref", sipSecretEnc: "enc", ...extra }).returning();
  made.extensions.push(row.id);
  return row;
}
async function queue(extra: Partial<typeof queues.$inferInsert> = {}) {
  const [row] = await db.insert(queues).values({ name: `Q${num()}`, number: num(), ...extra }).returning();
  made.queues.push(row.id);
  return row;
}
async function group(extra: Partial<typeof ringGroups.$inferInsert> = {}) {
  const [row] = await db.insert(ringGroups).values({ name: `G${num()}`, number: num(), ...extra }).returning();
  made.ringGroups.push(row.id);
  return row;
}
async function schedule(extra: Partial<typeof schedules.$inferInsert> = {}) {
  const [row] = await db.insert(schedules).values({ name: `S${num()}`, ...extra }).returning();
  made.schedules.push(row.id);
  return row;
}
async function flow(nodes: unknown[] = [], publishedNodes?: unknown[]) {
  const [row] = await db.insert(flows).values({ name: `F${num()}`, draftJson: { nodes, edges: [] } }).returning();
  made.flows.push(row.id);
  if (publishedNodes) {
    const [ver] = await db.insert(flowVersions).values({ flowId: row.id, version: 1, json: { nodes: publishedNodes, edges: [] } }).returning();
    await db.update(flows).set({ publishedVersionId: ver.id }).where(eq(flows.id, row.id));
  }
  return row;
}
const node = (type: string, data: Record<string, unknown>) => ({ id: `n${seq++}`, type, position: { x: 0, y: 0 }, data });
const names = (refs: Array<{ type: string; name: string }>) => refs.map((r) => `${r.type}:${r.name}`).sort();

describe("objectExists / missingIds / isUuid", () => {
  it("finds objects by id, and dialable ones by number too", async () => {
    const e = await ext();
    const q = await queue();
    const s = await schedule();
    expect(await objectExists("extension", e.id)).toBe(true);
    expect(await objectExists("extension", e.number)).toBe(true);
    expect(await objectExists("queue", q.number)).toBe(true);
    expect(await objectExists("schedule", s.id)).toBe(true);
    expect(await objectExists("schedule", ZERO)).toBe(false);
    // A schedule has no number, and a non-uuid never reaches the uuid column.
    expect(await objectExists("schedule", "12345")).toBe(false);
    expect(await objectExists("extension", "no-such-number")).toBe(false);
  });

  it("lists the ids that name nothing", async () => {
    const e = await ext();
    expect(await missingIds("extension", [e.id, ZERO, "junk", ZERO])).toEqual([ZERO, "junk"]);
    expect(await missingIds("extension", [e.id])).toEqual([]);
    expect(await missingIds("trunk", ["junk"])).toEqual(["junk"]);
    expect(await missingIds("trunk", [])).toEqual([]);
  });

  it("recognises uuids", () => {
    expect(isUuid(ZERO)).toBe(true);
    expect(isUuid("1234")).toBe(false);
    expect(isUuid(null)).toBe(false);
  });
});

describe("destinationError", () => {
  it("accepts an unset destination, targetless types and existing targets", async () => {
    const e = await ext();
    const g = await group();
    expect(await destinationError("d", null, ZERO)).toBeNull();
    expect(await destinationError("d", undefined, undefined)).toBeNull();
    expect(await destinationError("d", "hangup", null)).toBeNull();
    expect(await destinationError("d", "hangup", "whatever")).toBeNull();
    expect(await destinationError("d", "flow", "  ")).toBeNull();
    expect(await destinationError("d", "external", "+90 532 111 22 33")).toBeNull();
    expect(await destinationError("d", "voicemail", e.number)).toBeNull();
    expect(await destinationError("d", "ringgroup", g.id)).toBeNull();
  });

  it("names the field and the problem", async () => {
    expect(await destinationError("timeout destination", "extension", null)).toBe(
      "timeout destination: a extension destination needs a target",
    );
    expect(await destinationError("d", "external", " ")).toContain("needs a target");
    expect(await destinationError("d", "queue", ZERO)).toBe(`d: queue “${ZERO}” does not exist`);
    expect(await destinationError("d", "flow", "junk")).toContain("does not exist");
  });
});

describe("findReferences", () => {
  it("finds every place an extension is used, by id or by number", async () => {
    const target = await ext();
    const secretary = await ext({ bossSecretaryOf: target.id });
    const forwarder = await ext();
    await db.insert(extensionForwarding).values([
      { extensionId: forwarder.id, condition: "busy", destType: "extension", destId: target.number },
      // Its own rules go away with it.
      { extensionId: target.id, condition: "busy", destType: "voicemail", destId: target.id },
    ]);
    const [route] = await db.insert(inboundRoutes).values({ did: `90${num()}`, destType: "voicemail", destId: target.id }).returning();
    made.inbound.push(route.id);
    const g = await group({ unansweredDestType: "extension", unansweredDestId: target.id });
    const q = await queue({ fullDestType: "extension", fullDestId: target.number });
    const s = await schedule({ lunchDestType: "extension", lunchDestId: target.id });
    const [w] = await db
      .insert(webWidgets)
      .values({ publicKey: `pk${num()}`, name: `W${num()}`, number: `4${num()}`, destType: "extension", destId: target.id })
      .returning();
    made.widgets.push(w.id);
    const transfer = await flow([node("transfer", { destId: target.number })]);
    const mailbox = await flow([], [node("voicemail", { extension: target.number })]);
    // Other kinds of node, and nodes stored without data, are not pointers.
    await flow([node("transfer", { destType: "queue", destId: target.number }), node("announce", {}), { id: "bare", type: "hangup" }]);

    const refs = await findReferences("extension", target.id);
    expect(names(refs)).toEqual(
      [
        `extension:${secretary.number} Ref`,
        `extension:${forwarder.number} Ref`,
        `inbound_route:DID ${route.did}`,
        `ring_group:${g.name}`,
        `queue:${q.name}`,
        `schedule:${s.name}`,
        `widget:${w.name}`,
        `flow:${transfer.name}`,
        `flow:${mailbox.name}`,
      ].sort(),
    );
    expect(describeReferences(refs)).toContain(`web widget “${w.name}”`);
    expect(describeReferences(refs)).toContain(`IVR “${transfer.name}”`);
    expect(describeReferences([])).toBe("");
  });

  it("finds what uses a queue, a ring group, a schedule and a flow", async () => {
    const q = await queue();
    const g = await group();
    const s = await schedule();
    const sub = await flow();
    const other = await queue({ timeoutDestType: "queue", timeoutDestId: q.number, joinemptyDestType: "ring_group", joinemptyDestId: g.number, scheduleId: s.id });
    const sched = await schedule({ openDestType: "schedule", openDestId: s.id, closedDestType: "flow", closedDestId: sub.id, holidayDestType: "queue", holidayDestId: q.id });
    const user = await flow([
      node("queue", { queueNumber: q.number }),
      node("time_condition", { scheduleId: s.id }),
      node("subflow", { flowId: sub.id }),
      node("transfer", { destType: "ring_group", destId: g.id }),
    ]);
    // Pointing at itself does not count.
    const selfish = await group();
    await db.update(ringGroups).set({ unansweredDestType: "ring_group", unansweredDestId: selfish.id }).where(eq(ringGroups.id, selfish.id));

    expect(names(await findReferences("queue", q.id))).toEqual([`flow:${user.name}`, `queue:${other.name}`, `schedule:${sched.name}`].sort());
    expect(names(await findReferences("ring_group", g.id))).toEqual([`flow:${user.name}`, `queue:${other.name}`].sort());
    expect(names(await findReferences("schedule", s.id))).toEqual([`flow:${user.name}`, `queue:${other.name}`, `schedule:${sched.name}`].sort());
    expect(names(await findReferences("flow", sub.id))).toEqual([`flow:${user.name}`, `schedule:${sched.name}`].sort());
    expect(await findReferences("ring_group", selfish.id)).toEqual([]);
    expect(await findReferences("queue", ZERO)).toEqual([]);
  });

  it("finds what uses a trunk, hold music and a prompt", async () => {
    const [t] = await db.insert(trunks).values({ name: `T${num()}`, host: "sip.test" }).returning();
    made.trunks.push(t.id);
    const [r] = await db.insert(outboundRoutes).values({ name: `R${num()}`, pattern: "0X.", trunkIds: [t.id] }).returning();
    made.outbound.push(r.id);
    const [moh] = await db.insert(mohClasses).values({ name: `moh${num()}` }).returning();
    made.moh.push(moh.id);
    const [p] = await db.insert(prompts).values({ name: `P${num()}` }).returning();
    made.prompts.push(p.id);
    const q = await queue({ mohId: moh.id });
    const f = await flow([node("wait", { waitMoh: moh.name, waitPromptId: p.id })]);
    await db.delete(settings);
    await db.insert(settings).values({ id: 1, data: { kvkkPromptId: p.id, holdMusicClass: moh.name } });

    expect(names(await findReferences("trunk", t.id))).toEqual([`outbound_route:${r.name}`]);
    expect(names(await findReferences("moh", moh.id))).toEqual([`flow:${f.name}`, `queue:${q.name}`, "settings:hold music"].sort());
    expect(names(await findReferences("prompt", p.id))).toEqual([`flow:${f.name}`, "settings:KVKK announcement"].sort());
    expect(describeReferences(await findReferences("trunk", t.id))).toBe(`outbound route “${r.name}”`);

    // No settings row at all is not a reference either.
    await db.delete(settings);
    expect(names(await findReferences("prompt", p.id))).toEqual([`flow:${f.name}`]);
  });
});
