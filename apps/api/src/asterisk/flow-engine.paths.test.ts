import { afterEach, describe, expect, it, vi } from "vitest";
import type { FlowJson } from "@monosip/shared";

vi.mock("./flow-http.js", async (orig) => {
  const real = await orig<typeof import("./flow-http.js")>();
  // No secrets table in unit tests: same request builder, no auth lookup
  return {
    buildFlowApiRequest: (data: Record<string, unknown>, vars: Record<string, unknown>) =>
      real.buildFlowApiRequest(data, vars, async () => null),
  };
});

import { simulateFlow, validateFlow } from "./flow-engine.js";

type E = { id: string; source: string; target: string; sourceHandle?: string; label?: string };
const nd = (id: string, type: string, data: Record<string, unknown> = {}) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data,
});
let eid = 0;
const ed = (source: string, target: string, sourceHandle?: string, label?: string): E => ({
  id: `e${++eid}`,
  source,
  target,
  ...(sourceHandle ? { sourceHandle } : {}),
  ...(label ? { label } : {}),
});
const flowOf = (nodes: ReturnType<typeof nd>[], edges: E[], extra: Record<string, unknown> = {}) =>
  ({ nodes, edges, ...extra }) as unknown as FlowJson;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("validateFlow — publish rules per node type", () => {
  it("reports a missing start node and dangling edges", () => {
    const errs = validateFlow(flowOf([nd("h", "hangup")], [ed("h", "ghost")]));
    expect(errs).toContain("Missing start node");
    expect(errs.some((e) => e.includes("references missing node"))).toBe(true);
  });

  it("a queue needs a number but no exits", () => {
    const errs = validateFlow(flowOf([nd("s", "start"), nd("q", "queue")], [ed("s", "q")]));
    expect(errs).toContain("Queue node q missing queueNumber");
    expect(validateFlow(flowOf([nd("s", "start"), nd("q", "queue", { queueId: "x" })], [ed("s", "q")]))).toEqual([]);
  });

  it("non-terminal nodes need exits", () => {
    const errs = validateFlow(flowOf([nd("s", "start"), nd("a", "announce")], [ed("s", "a")]));
    expect(errs).toContain("Node a (announce) has no exits");
  });

  it("a transfer to a non-extension needs no dial-status exits; an extension one does", () => {
    const ok = validateFlow(
      flowOf(
        [nd("s", "start"), nd("t", "transfer", { destType: "queue", destId: "300" }), nd("h", "hangup")],
        [ed("s", "t"), ed("t", "h")],
      ),
    );
    expect(ok).toEqual([]);
    const errs = validateFlow(
      flowOf([nd("s", "start"), nd("t", "transfer", { destType: "extension", destId: "101" }), nd("h", "hangup")], [
        ed("s", "t"),
        ed("t", "h", undefined, "busy"),
      ]),
    );
    expect(errs).toContain('Node t (transfer) missing "noanswer" exit');
    expect(errs).not.toContain('Node t (transfer) missing "busy" exit');
  });

  it("transfer needs a destType, and a destId unless it hangs up", () => {
    const errs = validateFlow(flowOf([nd("s", "start"), nd("t", "transfer", { destType: "" })], [ed("s", "t")]));
    expect(errs).toContain("Transfer node t missing destType");
    const errs2 = validateFlow(flowOf([nd("s", "start"), nd("t", "transfer", { destType: "queue" })], [ed("s", "t")]));
    expect(errs2).toContain("Transfer node t missing destId");
    const errs3 = validateFlow(flowOf([nd("s", "start"), nd("t", "transfer", { destType: "hangup" })], [ed("s", "t")]));
    expect(errs3.some((e) => e.includes("missing destId"))).toBe(false);
  });

  it("menu: digit exits and maxDigits range", () => {
    const m = (data: Record<string, unknown>) =>
      validateFlow(
        flowOf([nd("s", "start"), nd("m", "menu", data), nd("h", "hangup")], [
          ed("s", "m"),
          ed("m", "h", "timeout"),
          ed("m", "h", "invalid"),
        ]),
      );
    expect(m({})).toContain("Menu node m has no digit exits");
    expect(m({ maxDigits: 0 })).toContain("Menu node m maxDigits must be 1–12");
    expect(m({ maxDigits: 13 })).toContain("Menu node m maxDigits must be 1–12");
    expect(m({ maxDigits: "x" }).some((e) => e.includes("maxDigits"))).toBe(false);
  });

  it("condition: unknown op and an invalid regex are caught before publish", () => {
    const c = (data: Record<string, unknown>) =>
      validateFlow(
        flowOf([nd("s", "start"), nd("c", "condition", data), nd("h", "hangup")], [
          ed("s", "c"),
          ed("c", "h", "true"),
          ed("c", "h", "false"),
        ]),
      );
    expect(c({ op: "~" })).toContain('Condition node c unknown op "~"');
    expect(c({ op: "regex", value: "([" })).toContain("Condition node c has an invalid regex");
    expect(c({ op: "regex", value: "^0" })).toEqual([]);
    expect(c({ op: "regex" })).toEqual([]);
    expect(c({})).toEqual([]);
  });

  it("subflow: return exit, flowId and direct recursion", () => {
    const errs = validateFlow(
      flowOf([nd("s", "start"), nd("sf", "subflow", { flowId: "self" }), nd("h", "hangup")], [
        ed("s", "sf"),
        ed("sf", "h", "other"),
      ], { id: "self" }),
    );
    expect(errs).toContain('Subflow node sf missing "return" exit');
    expect(errs).toContain("Subflow references the same flow (direct recursion)");
    const errs2 = validateFlow(
      flowOf([nd("s", "start"), nd("sf", "subflow"), nd("h", "hangup")], [ed("s", "sf"), ed("sf", "h")]),
    );
    expect(errs2).toEqual(["Subflow node sf missing flowId"]);
    // Another flow's id is fine; a flow without id cannot be self-referencing
    expect(
      validateFlow(
        flowOf([nd("s", "start"), nd("sf", "subflow", { flowId: "x" }), nd("h", "hangup")], [ed("s", "sf"), ed("sf", "h", "return")], {
          id: "self",
        }),
      ),
    ).toEqual([]);
  });

  it("api needs a url; time_condition a schedule", () => {
    const errs = validateFlow(
      flowOf([nd("s", "start"), nd("a", "api"), nd("t", "time_condition"), nd("h", "hangup")], [
        ed("s", "a"),
        ed("a", "t", "success"),
        ed("a", "h", "error"),
        ed("t", "h", "open"),
        ed("t", "h", "lunch"),
        ed("t", "h", "closed"),
        ed("t", "h", "holiday"),
      ]),
    );
    expect(errs).toEqual(["API node a missing url", "Time condition node t missing scheduleId"]);
  });

  it("get_key: variable name and maxDigits", () => {
    const g = (data: Record<string, unknown>) =>
      validateFlow(
        flowOf([nd("s", "start"), nd("g", "get_key", data), nd("h", "hangup")], [
          ed("s", "g"),
          ed("g", "h", "next"),
          ed("g", "h", "timeout"),
        ]),
      );
    expect(g({})).toContain("Get key node g missing variable name");
    expect(g({ name: "1abc" })).toContain("Get key node g variable must be like pin or order_id");
    expect(g({ variable: "pin", maxDigits: 25 })).toContain("Get key node g maxDigits must be 1–24");
    expect(g({ name: "pin" })).toEqual([]);
  });

  it("graph checks: unreachable, self-loop and no path to an end", () => {
    const errs = validateFlow(
      flowOf(
        [nd("s", "start"), nd("a", "announce"), nd("b", "set_var"), nd("c", "set_var"), nd("lost", "hangup")],
        [ed("s", "a"), ed("a", "a"), ed("s", "b"), ed("b", "c"), ed("c", "b")],
      ),
    );
    expect(errs).toContain("Unreachable node lost");
    expect(errs).toContain("Node a (announce) only loops to itself");
    expect(errs).toContain("Node b (set_var) cannot reach hangup/transfer/queue/voicemail");
    expect(errs).toContain("Node c (set_var) cannot reach hangup/transfer/queue/voicemail");
  });
});

describe("simulateFlow — every node type", () => {
  const sim = (nodes: ReturnType<typeof nd>[], edges: E[], input: Partial<Parameters<typeof simulateFlow>[1]> = {}) =>
    simulateFlow(flowOf(nodes, edges), { caller: "0312", did: "850", time: "T", ...input });

  it("plays announce / tts text with variables and stops at hangup", async () => {
    const steps = await sim(
      [nd("s", "start"), nd("a", "announce", { text: "Hi {{caller}}" }), nd("t", "tts", { text: "on $did" }), nd("a2", "announce"), nd("t2", "tts"), nd("h", "hangup")],
      [ed("s", "a"), ed("a", "t"), ed("t", "a2"), ed("a2", "t2"), ed("t2", "h")],
    );
    expect(steps.map((x) => x.message)).toEqual(["Call entered flow", "Play: Hi 0312", "TTS: on 850", "Play: announce", "TTS: ", "Hangup"]);
  });

  it("uses the current time when none is given", async () => {
    const steps = await simulateFlow(flowOf([nd("s", "start")], []), { caller: "1", did: "2" });
    expect(typeof steps[0]!.variables.time).toBe("string");
  });

  it("get_key stores digits, or times out below minDigits / on invalid input", async () => {
    const nodes = [nd("s", "start"), nd("g", "get_key", { name: "pin", minDigits: 3 }), nd("ok", "hangup"), nd("to", "voicemail")];
    const edges = [ed("s", "g"), ed("g", "ok", "next"), ed("g", "to", "timeout")];
    const hit = await sim(nodes, edges, { dtmfSequence: ["12#34"] });
    expect(hit[1]!.message).toBe("Get key $pin=1234");
    expect(hit.at(-1)!.nodeId).toBe("ok");
    const short = await sim(nodes, edges, { dtmfSequence: ["12"] });
    expect(short[1]!.message).toBe("Get key $pin timeout");
    expect(short.at(-1)!.message).toBe("Voicemail ");
    const none = await sim(nodes, edges, {});
    expect(none.at(-1)!.nodeId).toBe("to");
    const inv = await sim([nd("s", "start"), nd("g", "get_key", { variable: " " }), nd("to", "hangup")], [ed("s", "g"), ed("g", "to", "timeout")], {
      dtmfSequence: ["invalid"],
    });
    expect(inv[1]!.variables.digits).toBe("");
  });

  it("api: mock response, live 2xx with mappings, non-2xx and network failure", async () => {
    const nodes = [nd("s", "start"), nd("a", "api", { url: "https://x/$caller", mappings: [{ path: "$.name", var: "who" }] }), nd("ok", "hangup"), nd("err", "voicemail")];
    const edges = [ed("s", "a"), ed("a", "ok", "success"), ed("a", "err", "error")];

    const mocked = await sim(nodes, edges, { mockApiResponses: { a: { who: "Ali" } } });
    expect(mocked[1]).toMatchObject({ message: "API mock success https://x/$caller", variables: { who: "Ali" } });

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ name: "Veli" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const live = await sim(nodes, edges);
    expect(fetchMock).toHaveBeenCalledWith("https://x/0312", expect.objectContaining({ method: "GET" }));
    expect(live[1]).toMatchObject({ message: "API 200 https://x/$caller", variables: { who: "Veli", http_status: 200 } });
    expect(live.at(-1)!.nodeId).toBe("ok");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    const badJson = await sim(nodes, edges);
    expect(badJson[1]!.variables.who).toBeUndefined();

    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 503 })));
    const err = await sim(nodes, edges);
    expect(err[1]!.message).toBe("API error 503");
    expect(err.at(-1)!.nodeId).toBe("err");

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("ECONNREFUSED"))));
    const thrown = await sim(nodes, edges);
    expect(thrown[1]!.message).toBe("API failed: ECONNREFUSED");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    const noMap = await sim([nd("s", "start"), nd("a", "api"), nd("ok", "hangup")], [ed("s", "a"), ed("a", "ok", "success")]);
    expect(noMap[1]!.message).toBe("API 200 ");
  });

  it("condition, set_var, language, wait, time_condition, subflow", async () => {
    const steps = await sim(
      [
        nd("s", "start"),
        nd("c", "condition", { variable: "caller", value: "0312" }),
        nd("v", "set_var", { name: "x", value: "{{caller}}!" }),
        nd("v2", "set_var"),
        nd("l", "language", { language: "tr" }),
        nd("l2", "language"),
        nd("w", "wait", { seconds: 9999, moh: "default" }),
        nd("w2", "wait", { seconds: "x" }),
        nd("tc", "time_condition", { scheduleId: "sch" }),
        nd("tc2", "time_condition"),
        nd("sf", "subflow", { flowId: "f2" }),
        nd("sf2", "subflow"),
        nd("odd", "mystery"),
        nd("q", "queue", { queueNumber: "300" }),
      ],
      [
        ed("s", "c"),
        ed("c", "v", "true"),
        ed("v", "v2"),
        ed("v2", "l"),
        ed("l", "l2"),
        ed("l2", "w"),
        ed("w", "w2"),
        ed("w2", "tc"),
        ed("tc", "tc2", "open"),
        ed("tc2", "sf", "open"),
        ed("sf", "sf2", "return"),
        ed("sf2", "odd", "return"),
        ed("odd", "q"),
      ],
    );
    expect(steps.map((x) => x.message)).toEqual([
      "Call entered flow",
      "Condition 0312 = 0312 => true",
      "Set x=0312!",
      "Set var=",
      "Language tr",
      "Language en",
      "Wait 600s (hold music)",
      "Wait 5s",
      "Schedule sch → open (sim assumes open)",
      "Schedule  → open (sim assumes open)",
      "Subflow f2",
      "Subflow ",
      "Entered mystery",
      "Enter queue 300",
    ]);
  });

  it("condition with no settings compares empty to empty", async () => {
    const steps = await sim([nd("s", "start"), nd("c", "condition"), nd("h", "hangup")], [ed("s", "c"), ed("c", "h", "true")]);
    expect(steps[1]!.message).toBe("Condition  =  => true");
  });

  it("directory found and not found", async () => {
    const nodes = [nd("s", "start"), nd("d", "directory"), nd("f", "transfer", { destType: "extension", destId: "$directory_ext" }), nd("nf", "hangup")];
    const edges = [ed("s", "d"), ed("d", "f", "found"), ed("d", "nf", "not_found")];
    const found = await sim(nodes, edges, { dtmfSequence: ["5292"] });
    expect(found[1]!.message).toBe("Directory found (5292)");
    expect(found[1]!.variables.directory_ext).toBe("5292");
    expect(found.at(-1)!.message).toBe("Transfer to extension:$directory_ext");
    const nf = await sim(nodes, edges, {});
    expect(nf[1]!.message).toBe("Directory not_found");
    expect(nf.at(-1)!.nodeId).toBe("nf");
  });

  it("transfer, queue and voicemail end the simulation", async () => {
    const t = await sim([nd("s", "start"), nd("t", "transfer", { destType: "queue" })], [ed("s", "t")]);
    expect(t.at(-1)!.message).toBe("Transfer to queue:");
    const q = await sim([nd("s", "start"), nd("q", "queue", { queueId: "qid" })], [ed("s", "q")]);
    expect(q.at(-1)!.message).toBe("Enter queue qid");
    const q2 = await sim([nd("s", "start"), nd("q", "queue")], [ed("s", "q")]);
    expect(q2.at(-1)!.message).toBe("Enter queue ");
    const v = await sim([nd("s", "start"), nd("v", "voicemail", { extensionId: "101" })], [ed("s", "v")]);
    expect(v.at(-1)!.message).toBe("Voicemail 101");
  });

  it("menu retries on a wrong digit and follows the matched key", async () => {
    const nodes = [nd("s", "start"), nd("m", "menu", { retries: "x" }), nd("a", "hangup"), nd("to", "voicemail")];
    const edges = [ed("s", "m"), ed("m", "a", "1"), ed("m", "to", "timeout")];
    // retries "x" → 0 retries: a wrong first key is final
    const steps = await sim(nodes, edges, { dtmfSequence: ["9", "1"] });
    expect(steps[1]!.message).toBe("DTMF timeout");
    const steps2 = await sim([nd("s", "start"), nd("m", "menu"), nd("a", "hangup"), nd("to", "voicemail")], edges, {
      dtmfSequence: ["9", "1"],
    });
    expect(steps2[1]!.message).toBe("DTMF 1");
    expect(steps2.at(-1)!.nodeId).toBe("a");
  });

  it("a menu with no edge for the handle ends the run", async () => {
    const steps = await sim([nd("s", "start"), nd("m", "menu"), nd("a", "hangup")], [ed("s", "m"), ed("m", "a", "1")], {
      dtmfSequence: ["timeout"],
    });
    expect(steps.map((x) => x.nodeId)).toEqual(["s", "m"]);
  });

  it("stops a non-menu loop instead of spinning", async () => {
    const steps = await sim([nd("s", "start"), nd("a", "announce", { text: "x" }), nd("b", "set_var", { name: "y" })], [
      ed("s", "a"),
      ed("a", "b"),
      ed("b", "a"),
    ]);
    expect(steps.map((x) => x.nodeId)).toEqual(["s", "a", "b"]);
  });

  it("returns no steps without a start node", async () => {
    expect(await sim([nd("h", "hangup")], [])).toEqual([]);
  });
});

describe("simulateFlow — get_key minDigits 0", () => {
  const nodes = (minDigits: unknown) => [
    nd("s", "start"),
    nd("g", "get_key", { name: "pin", minDigits }),
    nd("ok", "hangup"),
    nd("to", "voicemail"),
  ];
  const edges = () => [ed("s", "g"), ed("g", "ok", "next"), ed("g", "to", "timeout")];
  const run = (minDigits: unknown, dtmfSequence?: string[]) =>
    simulateFlow(flowOf(nodes(minDigits), edges()), { caller: "1", did: "2", time: "T", dtmfSequence });

  it("an empty entry continues on next when the minimum is 0", async () => {
    const steps = await run(0);
    expect(steps[1]!.message).toBe("Get key $pin=");
    expect(steps.at(-1)!.nodeId).toBe("ok");
    expect((await run("0", ["timeout"])).at(-1)!.nodeId).toBe("ok");
  });

  it("unset, blank or junk minimum still requires one digit", async () => {
    for (const m of [undefined, "", "abc"]) {
      expect((await run(m)).at(-1)!.nodeId, `minDigits=${String(m)}`).toBe("to");
    }
    expect((await run(undefined, ["5"])).at(-1)!.nodeId).toBe("ok");
  });
});
