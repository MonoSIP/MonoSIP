import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { emptyFlow, type FlowJson } from "@monosip/shared";
import { db } from "../db/client.js";
import { extensions, flows, queues, ringGroups, schedules } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { loadFlowRefs, validateStoredFlow } from "./flow-engine.js";

/** Reference checks against real rows: what validate and publish must see. */

const n = `4${String(Date.now()).slice(-6)}`;
const ids = { ext: [] as string[], queue: "", group: "", schedule: "", flow: "", other: "" };
const numbers = { sales: `${n}1`, support: `${n}2`, queue: `${n}3`, group: `${n}4` };

type Node = FlowJson["nodes"][number];
type Edge = FlowJson["edges"][number];
const node = (id: string, type: string, data: Record<string, unknown> = {}): Node =>
  ({ id, type, position: { x: 0, y: 0 }, data }) as Node;
const edge = (source: string, target: string, sourceHandle = "next"): Edge =>
  ({ id: `${source}-${sourceHandle}-${target}`, source, target, sourceHandle }) as Edge;

/** Same graph as the seeded "Main IVR", plus one node of every referencing kind. */
function fullFlow(): FlowJson {
  const draft = emptyFlow();
  const dial = (x: string) => ["noanswer", "busy", "chanunavail"].map((h) => edge(x, "hangup1", h));
  draft.nodes.push(
    node("announce1", "announce", { text: "Welcome" }),
    node("hours", "time_condition", { scheduleId: ids.schedule }),
    node("menu1", "menu", { prompt: "1 sales, 2 support, 3 queue, 4 more" }),
    node("xfer1", "transfer", { destType: "extension", destId: numbers.sales }),
    node("xfer2", "transfer", { destType: "extension", destId: ids.ext[1] }),
    node("xfer3", "transfer", { destType: "ring_group", destId: ids.group }),
    node("queue1", "queue", { queueNumber: numbers.queue, queueId: ids.queue }),
    node("sub1", "subflow", { flowId: ids.other }),
    node("vm1", "voicemail", { extension: numbers.support }),
    node("hangup1", "hangup"),
  );
  draft.edges.push(
    edge("start", "announce1"),
    edge("announce1", "hours"),
    edge("hours", "menu1", "open"),
    edge("hours", "vm1", "lunch"),
    edge("hours", "vm1", "closed"),
    edge("hours", "hangup1", "holiday"),
    edge("menu1", "xfer1", "1"),
    edge("menu1", "xfer2", "2"),
    edge("menu1", "queue1", "3"),
    edge("menu1", "sub1", "4"),
    edge("menu1", "xfer3", "5"),
    edge("menu1", "hangup1", "timeout"),
    edge("sub1", "hangup1", "return"),
    ...dial("xfer1"),
    ...dial("xfer2"),
    edge("xfer3", "hangup1"),
  );
  return draft;
}

beforeAll(async () => {
  for (const number of [numbers.sales, numbers.support]) {
    const [e] = await db.insert(extensions).values({ number, name: "Flow ref", sipSecretEnc: "enc" }).returning();
    ids.ext.push(e.id);
  }
  ids.queue = (await db.insert(queues).values({ number: numbers.queue, name: "Flow ref" }).returning())[0].id;
  ids.group = (await db.insert(ringGroups).values({ number: numbers.group, name: "Flow ref" }).returning())[0].id;
  ids.schedule = (await db.insert(schedules).values({ name: `Flow ref ${n}` }).returning())[0].id;
  const blank = { nodes: [], edges: [] };
  ids.flow = (await db.insert(flows).values({ name: `Flow ref ${n}`, draftJson: blank }).returning())[0].id;
  ids.other = (await db.insert(flows).values({ name: `Flow ref ${n} b`, draftJson: blank }).returning())[0].id;
});

afterAll(async () => {
  await db.delete(flows).where(inArray(flows.id, [ids.flow, ids.other]));
  await db.delete(schedules).where(eq(schedules.id, ids.schedule));
  await db.delete(ringGroups).where(eq(ringGroups.id, ids.group));
  await db.delete(queues).where(eq(queues.id, ids.queue));
  await db.delete(extensions).where(inArray(extensions.id, ids.ext));
  await closeDb();
});

describe("loadFlowRefs", () => {
  it("knows extensions, queues and ring groups by id and number, schedules and flows by id", async () => {
    const refs = await loadFlowRefs();
    expect(refs.extensions.has(numbers.sales) && refs.extensions.has(ids.ext[0])).toBe(true);
    expect(refs.queues.has(numbers.queue) && refs.queues.has(ids.queue)).toBe(true);
    expect(refs.ringGroups.has(numbers.group) && refs.ringGroups.has(ids.group)).toBe(true);
    expect(refs.schedules.has(ids.schedule)).toBe(true);
    expect(refs.flows.has(ids.flow) && refs.flows.has(ids.other)).toBe(true);
    expect(refs.queues.has(numbers.sales)).toBe(false);
  });
});

describe("validateStoredFlow", () => {
  it("accepts a flow whose every reference exists", async () => {
    expect(await validateStoredFlow(fullFlow(), ids.flow)).toEqual([]);
  });

  it("names each reference to something that does not exist", async () => {
    const f = fullFlow();
    const data = (id: string) => f.nodes.find((x) => x.id === id)!.data as Record<string, unknown>;
    data("xfer1").destId = "000000";
    data("queue1").queueNumber = "000001";
    data("hours").scheduleId = "00000000-0000-4000-8000-000000000000";
    data("sub1").flowId = "00000000-0000-4000-8000-000000000001";
    data("vm1").extension = "000002";
    expect((await validateStoredFlow(f, ids.flow)).sort()).toEqual(
      [
        "Transfer node xfer1 references extension 000000 that does not exist",
        "Queue node queue1 references a queue that does not exist",
        "Time condition node hours references a schedule that does not exist",
        "Subflow node sub1 references a flow that does not exist",
        "Voicemail node vm1 references an extension that does not exist",
      ].sort(),
    );
  });

  it("rejects a subflow node that points at the flow being validated", async () => {
    const f = fullFlow();
    (f.nodes.find((x) => x.id === "sub1")!.data as Record<string, unknown>).flowId = ids.flow;
    expect(await validateStoredFlow(f, ids.flow)).toEqual(["Subflow references the same flow (direct recursion)"]);
    // The same draft stored under the other flow's id is fine.
    expect(await validateStoredFlow(f, ids.other)).toEqual([]);
  });
});
