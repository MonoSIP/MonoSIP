import { describe, expect, it } from "vitest";
import type { FlowJson } from "@monosip/shared";
import { simulateFlow, validateFlow } from "./flow-engine.js";

/** Defaults in validateFlow / simulateFlow when node data or input fields are absent. */

type E = { id: string; source: string; target: string; sourceHandle?: string };
const nd = (id: string, type: string, data?: Record<string, unknown>) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  ...(data ? { data } : {}),
});
let eid = 0;
const ed = (source: string, target: string, sourceHandle?: string): E => ({
  id: `e${++eid}`,
  source,
  target,
  ...(sourceHandle ? { sourceHandle } : {}),
});
const flowOf = (nodes: ReturnType<typeof nd>[], edges: E[]) => ({ nodes, edges }) as unknown as FlowJson;

describe("validateFlow defaults", () => {
  it("a node with no data is read as empty data", () => {
    const errs = validateFlow(flowOf([nd("s", "start"), nd("q", "queue")], [ed("s", "q")]));
    expect(errs).toContain("Queue node q missing queueNumber");
  });

  it("a transfer with no destType is an extension transfer and needs dial exits", () => {
    const errs = validateFlow(
      flowOf([nd("s", "start"), nd("t", "transfer", { destId: "101" }), nd("h", "hangup")], [
        ed("s", "t"),
        ed("t", "h", "noanswer"),
      ]),
    );
    expect(errs).toContain('Node t (transfer) missing "busy" exit');
    expect(errs).toContain('Node t (transfer) missing "chanunavail" exit');
  });
});

describe("simulateFlow defaults", () => {
  const run = (nodes: ReturnType<typeof nd>[], edges: E[], extra: Record<string, unknown> = {}) =>
    simulateFlow(flowOf(nodes, edges), { caller: "0312", did: "850", time: "T", ...extra });

  it("menu with no dtmfSequence times out", async () => {
    const steps = await run(
      [nd("s", "start"), nd("m", "menu", {}), nd("h", "hangup")],
      [ed("s", "m"), ed("m", "h", "timeout")],
    );
    expect(steps.find((x) => x.nodeId === "m")?.message).toBe("DTMF timeout");
    expect(steps.at(-1)?.nodeId).toBe("h");
  });

  it("get_key without name/variable stores into digits", async () => {
    const steps = await run(
      [nd("s", "start"), nd("g", "get_key", {}), nd("h", "hangup")],
      [ed("s", "g"), ed("g", "h", "next"), ed("g", "h", "timeout")],
      { dtmfSequence: ["1234"] },
    );
    expect(steps.find((x) => x.nodeId === "g")?.variables.digits).toBe("1234");
  });

  it("a true condition takes the true exit", async () => {
    const steps = await run(
      [
        nd("s", "start"),
        nd("c", "condition", { variable: "did", op: "=", value: "850" }),
        nd("yes", "hangup"),
        nd("no", "voicemail"),
      ],
      [ed("s", "c"), ed("c", "yes", "true"), ed("c", "no", "false")],
    );
    expect(steps.find((x) => x.nodeId === "c")?.message).toBe("Condition 850 = 850 => true");
    expect(steps.at(-1)?.nodeId).toBe("yes");
  });

  it("a false condition takes the false exit", async () => {
    const steps = await run(
      [
        nd("s", "start"),
        nd("c", "condition", { variable: "did", op: "=", value: "999" }),
        nd("yes", "hangup"),
        nd("no", "voicemail"),
      ],
      [ed("s", "c"), ed("c", "yes", "true"), ed("c", "no", "false")],
    );
    expect(steps.find((x) => x.nodeId === "c")?.message).toBe("Condition 850 = 999 => false");
    // the voicemail node has no data at all: simulated as an empty voicemail target
    expect(steps.at(-1)).toMatchObject({ nodeId: "no", message: "Voicemail " });
  });

  it.each([[{}], [{ seconds: "x" }]])("wait %j reports 5 s", async (data) => {
    const steps = await run([nd("s", "start"), nd("w", "wait", data)], [ed("s", "w")]);
    expect(steps.find((x) => x.nodeId === "w")?.message).toBe("Wait 5s");
  });
});
