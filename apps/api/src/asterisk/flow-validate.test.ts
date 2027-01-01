import { describe, expect, it } from "vitest";
import { emptyFlow, type FlowJson } from "@monosip/shared";
import { validateFlow, type FlowRefs } from "./flow-engine.js";

type Node = FlowJson["nodes"][number];
type Edge = FlowJson["edges"][number];

const node = (id: string, type: string, data: Record<string, unknown> = {}): Node =>
  ({ id, type, position: { x: 0, y: 0 }, data }) as Node;
const edge = (source: string, target: string, sourceHandle = "next"): Edge =>
  ({ id: `${source}-${sourceHandle}-${target}`, source, target, sourceHandle }) as Edge;
const flow = (nodes: Node[], edges: Edge[]): FlowJson => ({ nodes, edges }) as FlowJson;

/** The shape of the seeded "Main IVR": announce, menu, two transfers, hangup. */
function demoFlow(sales = "102", support = "103"): FlowJson {
  const draft = emptyFlow();
  draft.nodes.push(
    node("announce1", "announce", { text: "Welcome to MonoSIP" }),
    node("menu1", "menu", { prompt: "Press 1 for sales, 2 for support" }),
    node("xfer1", "transfer", { destType: "extension", destId: sales }),
    node("xfer2", "transfer", { destType: "extension", destId: support }),
    node("hangup1", "hangup"),
  );
  draft.edges.push(
    edge("start", "announce1"),
    edge("announce1", "menu1"),
    edge("menu1", "xfer1", "1"),
    edge("menu1", "xfer2", "2"),
    edge("menu1", "hangup1", "timeout"),
    ...["xfer1", "xfer2"].flatMap((x) => ["noanswer", "busy", "chanunavail"].map((h) => edge(x, "hangup1", h))),
  );
  return draft;
}

const refs = (over: Partial<Record<keyof FlowRefs, string[]>> = {}): FlowRefs => ({
  extensions: new Set(over.extensions ?? ["102", "103", "ext-uuid"]),
  queues: new Set(over.queues ?? ["600", "queue-uuid"]),
  ringGroups: new Set(over.ringGroups ?? ["700", "rg-uuid"]),
  schedules: new Set(over.schedules ?? ["sched-uuid"]),
  flows: new Set(over.flows ?? ["self-uuid", "other-flow-uuid"]),
});

describe("validateFlow graph rules", () => {
  it("accepts the seeded demo flow, with and without reference checks", () => {
    expect(validateFlow(demoFlow())).toEqual([]);
    expect(validateFlow(demoFlow(), { selfId: "self-uuid", refs: refs() })).toEqual([]);
  });

  it("rejects a flow that is only a start node", () => {
    expect(validateFlow(emptyFlow())).toEqual(["The flow does nothing: connect Start to a step"]);
  });

  it("rejects a second start node", () => {
    const f = demoFlow();
    f.nodes.push(node("start2", "start"));
    f.edges.push(edge("start2", "hangup1"));
    expect(validateFlow(f)).toContain("Flow has 2 start nodes; exactly one is allowed");
  });

  it("rejects duplicate node ids, once per repeated id", () => {
    const f = demoFlow();
    f.nodes.push(node("hangup1", "hangup"), node("hangup1", "hangup"));
    expect(validateFlow(f).filter((e) => e.startsWith("Duplicate"))).toEqual(["Duplicate node id hangup1"]);
  });

  it("still reports a missing start node and a dead-end node", () => {
    expect(validateFlow(flow([node("h", "hangup")], []))).toContain("Missing start node");
    const f = flow([node("start", "start"), node("a", "announce")], [edge("start", "a")]);
    expect(validateFlow(f)).toContain("Node a (announce) has no exits");
  });
});

describe("validateFlow subflow self-reference", () => {
  const withSubflow = (flowId: unknown) =>
    flow(
      [node("start", "start"), node("sub", "subflow", { flowId }), node("h", "hangup")],
      [edge("start", "sub"), edge("sub", "h", "return")],
    );

  it("rejects a subflow node that calls the flow it is in", () => {
    expect(validateFlow(withSubflow("self-uuid"), { selfId: "self-uuid" })).toEqual([
      "Subflow references the same flow (direct recursion)",
    ]);
    // Exported flows carry their own id.
    expect(validateFlow({ ...withSubflow("self-uuid"), id: "self-uuid" } as FlowJson)).toEqual([
      "Subflow references the same flow (direct recursion)",
    ]);
  });

  it("accepts a subflow node that calls another flow", () => {
    expect(validateFlow(withSubflow("other-flow-uuid"), { selfId: "self-uuid" })).toEqual([]);
    expect(validateFlow(withSubflow("other-flow-uuid"), { selfId: "self-uuid", refs: refs() })).toEqual([]);
  });

  it("reports a missing or unknown target flow", () => {
    expect(validateFlow(withSubflow(""), { selfId: "self-uuid" })).toEqual(["Subflow node sub missing flowId"]);
    expect(validateFlow(withSubflow(undefined))).toEqual(["Subflow node sub missing flowId"]);
    expect(validateFlow(withSubflow("gone-uuid"), { selfId: "self-uuid", refs: refs() })).toEqual([
      "Subflow node sub references a flow that does not exist",
    ]);
    // Without reference data the target cannot be judged.
    expect(validateFlow(withSubflow("gone-uuid"), { selfId: "self-uuid" })).toEqual([]);
  });
});

describe("validateFlow references", () => {
  const into = (target: Node, extra: Edge[] = []) =>
    flow([node("start", "start"), target, node("h", "hangup")], [edge("start", target.id), ...extra]);
  const check = (f: FlowJson, r = refs()) => validateFlow(f, { selfId: "self-uuid", refs: r });

  it("queue node: the queue must exist, by number or by id", () => {
    // A queue node ends the flow: nothing follows it.
    const into = (target: Node) => flow([node("start", "start"), target], [edge("start", target.id)]);
    expect(check(into(node("q", "queue", { queueNumber: "600" })))).toEqual([]);
    expect(check(into(node("q", "queue", { queueId: "queue-uuid" })))).toEqual([]);
    expect(check(into(node("q", "queue", { queueNumber: "699", queueId: "queue-uuid" })))).toEqual([
      "Queue node q references a queue that does not exist",
    ]);
    expect(check(into(node("q", "queue", { queueId: "gone" })))).toEqual([
      "Queue node q references a queue that does not exist",
    ]);
    expect(check(into(node("q", "queue")))).toEqual(["Queue node q missing queueNumber"]);
    // No reference data: only presence is checked.
    expect(validateFlow(into(node("q", "queue", { queueNumber: "699" })))).toEqual([]);
  });

  it("time condition node: the schedule must exist", () => {
    const exits = ["open", "lunch", "closed", "holiday"].map((h) => edge("t", "h", h));
    expect(check(into(node("t", "time_condition", { scheduleId: "sched-uuid" }), exits))).toEqual([]);
    expect(check(into(node("t", "time_condition", { scheduleId: "gone" }), exits))).toEqual([
      "Time condition node t references a schedule that does not exist",
    ]);
    expect(check(into(node("t", "time_condition"), exits))).toEqual(["Time condition node t missing scheduleId"]);
    expect(validateFlow(into(node("t", "time_condition", { scheduleId: "gone" }), exits))).toEqual([]);
  });

  it("transfer node: the destination must exist for every kind that names one", () => {
    const dial = ["noanswer", "busy", "chanunavail"].map((h) => edge("x", "h", h));
    const xfer = (destType: string, destId: string | null) =>
      check(into(node("x", "transfer", { destType, destId }), dial));
    expect(xfer("extension", "102")).toEqual([]);
    expect(xfer("extension", "ext-uuid")).toEqual([]);
    expect(xfer("extension", "199")).toEqual(["Transfer node x references extension 199 that does not exist"]);
    expect(xfer("voicemail", "199")).toEqual(["Transfer node x references voicemail 199 that does not exist"]);
    expect(xfer("queue", "600")).toEqual([]);
    expect(xfer("queue", "699")).toEqual(["Transfer node x references queue 699 that does not exist"]);
    expect(xfer("ring_group", "700")).toEqual([]);
    expect(xfer("ring_group", "799")).toEqual(["Transfer node x references ring group 799 that does not exist"]);
    expect(xfer("schedule", "gone")).toEqual(["Transfer node x references schedule gone that does not exist"]);
    expect(xfer("flow", "other-flow-uuid")).toEqual([]);
    expect(xfer("flow", "gone")).toEqual(["Transfer node x references flow gone that does not exist"]);
    // An outside number and a plain hangup point at nothing on the PBX.
    expect(xfer("external", "905551112233")).toEqual([]);
    expect(xfer("hangup", null)).toEqual([]);
    expect(xfer("extension", null)).toEqual(["Transfer node x missing destId"]);
    expect(validateFlow(into(node("x", "transfer", { destType: "extension", destId: "199" }), dial))).toEqual([]);
  });

  it("voicemail node: the mailbox extension must exist when one is set", () => {
    const vm = (data: Record<string, unknown>) =>
      check(flow([node("start", "start"), node("v", "voicemail", data)], [edge("start", "v")]));
    expect(vm({ extension: "102" })).toEqual([]);
    expect(vm({ extensionId: "ext-uuid", extension: "199" })).toEqual([]);
    expect(vm({ extension: "199" })).toEqual(["Voicemail node v references an extension that does not exist"]);
    expect(vm({})).toEqual([]);
    expect(
      validateFlow(flow([node("start", "start"), node("v", "voicemail", { extension: "199" })], [edge("start", "v")])),
    ).toEqual([]);
  });

  it("the demo flow is rejected once an extension it transfers to is gone", () => {
    expect(check(demoFlow(), refs({ extensions: ["102"] }))).toEqual([
      "Transfer node xfer2 references extension 103 that does not exist",
    ]);
  });
});
