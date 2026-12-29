import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Execution paths of flow-runtime.ts not driven by flow-runtime.test.ts (same
 * boundary doubles: ARI, Postgres, routing, CDR, TTS). Covers prompts, menu
 * collect failures, api retries, transfers and their dial-status exits, flow
 * nesting limits, KVKK, outbound edge cases and the stasisStart tails.
 */

const handlers = new Map<string, (ev: unknown) => void>();

vi.mock("./ari.js", () => {
  const ari = {
    on: vi.fn((ev: string, fn: (e: unknown) => void) => {
      handlers.set(ev, fn);
    }),
    emit: vi.fn(),
    answer: vi.fn(async () => undefined),
    hangup: vi.fn(async () => undefined),
    redirect: vi.fn(async () => undefined),
    addToBridge: vi.fn(async () => true),
    play: vi.fn(async () => undefined),
    playAndWait: vi.fn(async () => undefined),
    setChannelVar: vi.fn(async () => undefined),
    waitForDigit: vi.fn(async () => "1"),
    record: vi.fn(async () => undefined),
    playCollectDtmf: vi.fn(async () => "1"),
    waitDtmf: vi.fn(async () => "1"),
    waitDtmfDigits: vi.fn(async () => "1"),
    clearDtmfBuffer: vi.fn(() => undefined),
    hasBufferedDtmf: vi.fn(() => false),
    startMoh: vi.fn(async () => true),
    stopMoh: vi.fn(async () => undefined),
    stopPlayback: vi.fn(async () => undefined),
    isEndpointOnline: vi.fn(async () => true),
    endpointState: vi.fn(async () => ({ online: true, busy: false })),
    subscribeChannel: vi.fn(async () => undefined),
    bridge: vi.fn(async () => undefined),
    originate: vi.fn(async () => "ch-1"),
    health: vi.fn(async () => true),
  };
  return { ari };
});

/**
 * Rows the db double hands back. `tables` is keyed by the Postgres table name so
 * the inbound branch can read settings, missed_calls and last_dial_attempts as
 * three DIFFERENT result sets from one handler; `rows` is the fallback for any
 * table that has no explicit entry.
 */
const dbState = vi.hoisted(() => ({
  rows: [] as unknown[],
  tables: {} as Record<string, unknown[]>,
  updates: [] as unknown[],
}));

/** Drizzle tags every table object with its SQL name under this symbol. */
const TABLE_NAME = Symbol.for("drizzle:Name");
const rowsFor = (table: unknown) => {
  const name = (table as Record<symbol, string> | undefined)?.[TABLE_NAME];
  return (name && dbState.tables[name]) || dbState.rows;
};

/** Reset every seeded table plus the fallback, so no row leaks between tests. */
function resetDb() {
  dbState.rows = [];
  dbState.tables = {};
  dbState.updates = [];
}

/** A Drizzle chain that is also awaitable, so `await db.select().from(x)` works. */
const chain = (rows?: unknown[]) => {
  const c: Record<string, unknown> = () => c;
  c.where = () => c;
  c.limit = () => c;
  c.orderBy = () => c;
  c.then = (r: (v: unknown) => unknown) => r(rows ?? []);
  return c as never;
};

vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => chain(rowsFor(table))),
      limit: vi.fn(() => chain([])),
    })),
    update: vi.fn(() => ({
      set: vi.fn((vals: unknown) => {
        dbState.updates.push(vals);
        return { where: vi.fn(async () => undefined) };
      }),
    })),
    insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
  },
  pool: { end: vi.fn(async () => undefined) },
}));

vi.mock("../lib/webhooks.js", () => ({ dispatchWebhooks: vi.fn(async () => undefined) }));

vi.mock("./routing.js", () => ({
  resolveInbound: vi.fn(async () => ({ kind: "hangup", reason: "test" })),
  loadPublishedFlow: vi.fn(async () => null),
  resolveDestination: vi.fn(async () => ({ kind: "hangup", reason: "test" })),
  evaluateScheduleStatus: vi.fn(async () => "open"),
  isBlacklisted: vi.fn(async () => false),
  resolveExtensionNumber: vi.fn((destId: string | null | undefined, exts: Array<{ id: string; number: string }>) => {
    if (!destId) return null;
    const t = destId.trim();
    if (/^\d{2,8}$/.test(t)) return t;
    return exts.find((e) => e.id === t)?.number ?? exts.find((e) => e.number === t)?.number ?? null;
  }),
}));

vi.mock("../lib/cdr.js", () => ({
  cdrStart: vi.fn(async () => undefined),
  cdrAnswered: vi.fn(async () => undefined),
  cdrEnd: vi.fn(async () => undefined),
  cdrIsOpen: vi.fn(() => false),
}));

vi.mock("../lib/recording-files.js", () => ({
  discardEmptyRecordingsForCall: vi.fn(async () => 0),
}));

vi.mock("../lib/call-policy.js", () => ({
  isAnonymousCaller: vi.fn(() => false),
  loadSettings: vi.fn(() => ({})),
  isEmergencyNumber: vi.fn(() => false),
  checkExtensionOutbound: vi.fn(async () => ({ ok: true })),
  resolveOutboundDial: vi.fn(async () => ({
    trunkEndpoint: "trunk_abcdef12",
    dialNumber: "05321112233",
    routeId: "route-1",
  })),
}));

vi.mock("../lib/silence.js", () => ({
  silenceMedia: vi.fn(async (ms: number) => `sound:monosip/silence-${ms}`),
}));

vi.mock("../lib/smtp.js", () => ({ sendSmtpMail: vi.fn(async () => undefined) }));

vi.mock("../lib/crypto.js", () => ({ decrypt: vi.fn(() => "tok-123") }));

vi.mock("../lib/tts.js", () => ({
  synthesizeSpeech: vi.fn(async () => Buffer.from("wav")),
  writePromptWav: vi.fn(async (id: string) => ({
    filePath: `/tmp/${id}.wav`,
    media: `sound:monosip/${id}`,
  })),
  ensureSpeechMedia: vi.fn(async () => ({
    media: "sound:monosip/cached",
    cached: false,
    ms: 1,
  })),
  promptMediaUri: vi.fn(() => "sound:monosip/p1"),
}));

import { ari } from "./ari.js";
import { loadPublishedFlow, resolveDestination, isBlacklisted, resolveInbound } from "./routing.js";
import { cdrAnswered, cdrEnd, cdrIsOpen, cdrStart } from "../lib/cdr.js";
import {
  applyResolved,
  attachFlowRuntime,
  executeFlowLoop,
  handleOutbound,
  runFlowOnChannel,
} from "./flow-runtime.js";
import {
  checkExtensionOutbound,
  isAnonymousCaller,
  isEmergencyNumber,
  loadSettings,
  resolveOutboundDial,
} from "../lib/call-policy.js";
import { evaluateScheduleStatus } from "./routing.js";
import { ensureSpeechMedia, promptMediaUri } from "../lib/tts.js";
import { decrypt } from "../lib/crypto.js";

// ---------------------------------------------------------------- fixtures

type Nd = { id: string; type: string; position: { x: number; y: number }; data: Record<string, unknown> };
const node = (id: string, type: string, data: Record<string, unknown> = {}): Nd => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data,
});
const edge = (source: string, target: string, label?: string) => ({
  id: `${source}-${target}`,
  source,
  target,
  label,
});
const flowOf = (nodes: Nd[], edges: ReturnType<typeof edge>[] = []) =>
  ({ nodes, edges, variables: ["caller"] }) as never;

/** Drive the dispatch loop from `startNode` and hand back the mutable vars. */
async function runLoop(
  startNode: Nd | undefined,
  flow: unknown,
  vars: Record<string, string> = {},
  asSubflow = false,
) {
  const result = await executeFlowLoop(
    "ch-n",
    flow as never,
    vars,
    0,
    startNode as never,
    new Set<string>(),
    async () => undefined,
    asSubflow,
  );
  return { result, vars };
}

/**
 * Like runLoop, but for paths that sleep (e.g. the api node's 400 ms retry).
 * The promise must be started BEFORE time is advanced, or the sleep never
 * resolves and the call hangs.
 */
async function runLoopTimed(
  startNode: Nd | undefined,
  flow: unknown,
  vars: Record<string, string> = {},
  ms = 1500,
) {
  const running = runLoop(startNode, flow, vars);
  await vi.advanceTimersByTimeAsync(ms);
  return running;
}

/** Deliver a stasisStart event and let the handler's 50ms defer drain. */
async function stasis(ev: {
  application: string;
  channel: { id: string; caller?: { number?: string } };
  args?: string[];
}) {
  handlers.get("stasisStart")!(ev);
  await vi.advanceTimersByTimeAsync(60);
}

beforeEach(() => {
  handlers.clear();
  resetDb();
  vi.useFakeTimers();
  vi.mocked(loadPublishedFlow).mockResolvedValue(null);
  vi.mocked(cdrIsOpen).mockReturnValue(false);
  vi.mocked(isBlacklisted).mockResolvedValue(false);
  vi.mocked(isEmergencyNumber).mockReturnValue(false);
  vi.mocked(checkExtensionOutbound).mockResolvedValue({ ok: true } as never);
  vi.mocked(resolveOutboundDial).mockResolvedValue({
    trunkEndpoint: "trunk_abcdef12",
    dialNumber: "05321112233",
    routeId: "route-1",
  } as never);
  vi.mocked(ari.playCollectDtmf).mockResolvedValue("1");
  vi.mocked(ari.waitDtmfDigits).mockResolvedValue("1");
  vi.mocked(ari.waitDtmf).mockResolvedValue("1");
  vi.mocked(ari.isEndpointOnline).mockResolvedValue(true);
  vi.mocked(ari.endpointState).mockResolvedValue({ online: true, busy: false });
  vi.mocked(ari.play).mockResolvedValue("pb-1");
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

vi.mock("../lib/announce-call.js", () => ({ runAnnounceOnChannel: vi.fn(async () => undefined) }));

import { db } from "../db/client.js";
import { runAnnounceOnChannel } from "../lib/announce-call.js";
import { sendSmtpMail } from "../lib/smtp.js";
import { discardEmptyRecordingsForCall } from "../lib/recording-files.js";
import { clearPendingTransfers, pendingTransferSnapshot } from "./flow-runtime.js";

const KVKK_ID = "11111111-1111-4111-8111-111111111111";

/** Every row handed to db.insert(...).values(row), in order. */
function inserted(): Array<Record<string, unknown>> {
  return vi
    .mocked(db.insert)
    .mock.results.map((r) => (r.value as { values: ReturnType<typeof vi.fn> }).values.mock.calls[0]?.[0])
    .filter(Boolean) as Array<Record<string, unknown>>;
}

/** Make the next db.insert(...).values() reject (best-effort writes must not stop the call). */
function failNextInsert() {
  vi.mocked(db.insert).mockImplementationOnce(
    () => ({ values: vi.fn(async () => Promise.reject(new Error("db write"))) }) as never,
  );
}

/** Settings row with the KVKK notice off unless a test turns it on. */
function setSettings(data: Record<string, unknown> = {}) {
  dbState.tables.settings = [{ data: { kvkkAnnouncementEnabled: false, ...data } }];
}

beforeEach(() => {
  clearPendingTransfers();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(ari.playAndWait).mockResolvedValue(true as never);
  vi.mocked(promptMediaUri).mockReturnValue("sound:monosip/p1");
  vi.mocked(ensureSpeechMedia).mockResolvedValue({ media: "sound:monosip/cached", cached: false, ms: 1 } as never);
  vi.mocked(loadSettings).mockReturnValue({} as never);
  vi.mocked(isAnonymousCaller).mockReturnValue(false);
  vi.mocked(resolveInbound).mockResolvedValue({ kind: "hangup", reason: "test" } as never);
  vi.mocked(resolveDestination).mockResolvedValue({ kind: "hangup", reason: "test" } as never);
  setSettings();
});

// ---------------------------------------------------------------- regressions

describe("subflow node without a flow id", () => {
  it("does not load the default (Main IVR) flow into itself; it just returns", async () => {
    const flow = flowOf([node("sf", "subflow"), node("h", "hangup")], [edge("sf", "h", "return")]);
    const { result } = await runLoop(node("sf", "subflow"), flow);
    expect(loadPublishedFlow).not.toHaveBeenCalled();
    expect(result).toBe("left");
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
  });

  it("runs a real subflow and continues on return", async () => {
    vi.mocked(loadPublishedFlow).mockResolvedValue(
      flowOf([node("s2", "start"), node("x", "set_var", { name: "fromSub", value: "yes" })], [edge("s2", "x")]),
    );
    const flow = flowOf([node("sf", "subflow", { flowId: "f2" }), node("h", "hangup")], [edge("sf", "h", "return")]);
    const { vars } = await runLoop(node("sf", "subflow", { flowId: "f2" }), flow);
    expect(loadPublishedFlow).toHaveBeenCalledWith("f2");
    expect(vars.fromSub).toBe("yes");
    expect(ari.answer).not.toHaveBeenCalled();
  });

  it("stops when the subflow leaves the call", async () => {
    vi.mocked(loadPublishedFlow).mockResolvedValue(
      flowOf([node("s2", "start"), node("hh", "hangup")], [edge("s2", "hh")]),
    );
    const flow = flowOf([node("sf", "subflow", { flowId: "f2" }), node("x", "set_var", { name: "after" })], [
      edge("sf", "x", "return"),
    ]);
    const { result, vars } = await runLoop(node("sf", "subflow", { flowId: "f2" }), flow);
    expect(result).toBe("left");
    expect(vars.after).toBeUndefined();
  });
});

describe("transfer into a flow", () => {
  it("a flow that transfers to itself stops at the depth cap instead of looping forever", async () => {
    const self = flowOf(
      [node("s", "start"), node("t", "transfer", { destType: "flow", destId: "self" })],
      [edge("s", "t")],
    );
    vi.mocked(resolveDestination).mockResolvedValue({ kind: "flow", flow: self } as never);
    const result = await runFlowOnChannel("ch-loop", self, { caller: "" });
    expect(result).toBe("left");
    // depth 0..5 run the flow; the 7th nesting is refused and hangs up
    expect(vi.mocked(resolveDestination).mock.calls.length).toBe(6);
    expect(ari.hangup).toHaveBeenCalledWith("ch-loop");
  });

  it("records the call once, not again in the flow it is transferred to", async () => {
    vi.mocked(ari.record).mockResolvedValue("rec-a" as never);
    const target = flowOf([node("s2", "start"), node("h2", "hangup")], [edge("s2", "h2")]);
    vi.mocked(resolveDestination).mockResolvedValue({ kind: "flow", flow: target } as never);
    const first = flowOf(
      [node("s", "start"), node("t", "transfer", { destType: "flow", destId: "f2" })],
      [edge("s", "t")],
    );
    await runFlowOnChannel("ch-rec", first, { caller: "" });
    expect(ari.record).toHaveBeenCalledTimes(1);
    expect(inserted().filter((r) => "filePath" in r)).toHaveLength(1);
  });
});

describe("pending transfers", () => {
  it("are dropped when the channel is destroyed after an answered transfer", async () => {
    attachFlowRuntime();
    const flow = flowOf([node("t", "transfer", { destType: "extension", destId: "102" })]);
    await executeFlowLoop("ch-pt", flow, { caller: "101" }, 0, node("t", "transfer", { destType: "extension", destId: "102" }) as never, new Set(), async () => undefined);
    expect(pendingTransferSnapshot().channelIds).toContain("ch-pt");
    handlers.get("channelDestroyed")!("ch-pt" as never);
    await vi.advanceTimersByTimeAsync(1600);
    expect(pendingTransferSnapshot().channelIds).not.toContain("ch-pt");
  });
});

describe("menu / get_key timeouts", () => {
  it("a blank menu timeout uses the 12s default, not an instant timeout", async () => {
    vi.mocked(ari.playCollectDtmf).mockResolvedValue("1");
    const flow = flowOf([node("m", "menu", { prompt: "Press one now please.", timeoutMs: "" }), node("h", "hangup")], [
      edge("m", "h", "1"),
    ]);
    await runLoop(node("m", "menu", { prompt: "Press one now please.", timeoutMs: "" }), flow);
    expect(vi.mocked(ari.playCollectDtmf).mock.calls[0]?.[2]).toBe(12000);
  });

  it("a zero get_key timeout uses the default", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("42");
    const flow = flowOf([node("g", "get_key", { name: "pin", timeoutMs: 0 }), node("h", "hangup")], [edge("g", "h", "next")]);
    await runLoop(node("g", "get_key", { name: "pin", timeoutMs: 0 }), flow);
    expect(vi.mocked(ari.waitDtmfDigits).mock.calls[0]?.[1]).toMatchObject({ firstTimeoutMs: 12000 });
  });
});

// ---------------------------------------------------------------- node paths

describe("announce / tts prompts", () => {
  const ann = (data: Record<string, unknown>) => node("a", "announce", data);

  it("plays a recorded prompt and skips TTS", async () => {
    await runLoop(ann({ promptId: "p1", text: "fallback" }), flowOf([ann({ promptId: "p1" })]));
    expect(ari.playAndWait).toHaveBeenCalledWith("ch-n", "sound:monosip/p1", 60_000);
    expect(ensureSpeechMedia).not.toHaveBeenCalled();
  });

  it("speaks the text when the prompt file cannot play", async () => {
    vi.mocked(ari.playAndWait).mockResolvedValueOnce(false as never);
    await runLoop(ann({ promptId: "p1", text: "Spoken fallback text here." }), flowOf([ann({})]));
    expect(ensureSpeechMedia).toHaveBeenCalledWith("Spoken fallback text here.", "en", 1.05, "female");
  });

  it("speaks the text when the prompt has no file, or the lookup throws", async () => {
    vi.mocked(promptMediaUri).mockReturnValueOnce(null);
    await runLoop(ann({ promptId: "p1", text: "First text spoken right here." }), flowOf([ann({})]));
    expect(ensureSpeechMedia).toHaveBeenCalledTimes(1);
    vi.mocked(promptMediaUri).mockImplementationOnce(() => {
      throw new Error("bad path");
    });
    await runLoop(ann({ promptId: "p1", text: "Second text spoken right here." }), flowOf([ann({})]));
    expect(ensureSpeechMedia).toHaveBeenCalledTimes(2);
  });

  it("beeps when live TTS throws, and survives the beep failing too", async () => {
    vi.mocked(ari.playAndWait).mockRejectedValue(new Error("gone"));
    const { result } = await runLoopTimed(ann({ text: "Some words to say now." }), flowOf([ann({})]), {}, 3000);
    // the hangup still follows the (slept) tail
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
    expect(result).toBe("left");
    expect(ari.playAndWait).toHaveBeenCalledWith("ch-n", "sound:beep", 2000);
  });

  it("uses the settings voice for a system-default node, and the node's own voice when set", async () => {
    await runLoop(ann({ text: "Hello caller and welcome." }), flowOf([ann({})]), { __ttsVoice: "male", __ttsApplyAll: "1" });
    expect(vi.mocked(ensureSpeechMedia).mock.calls[0]?.[3]).toBe("male");
    await runLoop(ann({ text: "Hello caller and welcome.", voice: "ema" }), flowOf([ann({})]), { __ttsVoice: "male" });
    expect(vi.mocked(ensureSpeechMedia).mock.calls[1]?.[3]).toBe("ema");
    await runLoop(ann({ text: "Hello caller and welcome." }), flowOf([ann({})]), { __ttsVoice: "male", __ttsApplyAll: "0" });
    expect(vi.mocked(ensureSpeechMedia).mock.calls[2]?.[3]).toBe("female");
  });

  it("keeps going when the flow.node event cannot be written", async () => {
    failNextInsert();
    const { result } = await runLoop(ann({ text: "Words to say now please." }), flowOf([ann({})]));
    expect(result).toBe("left");
    expect(ensureSpeechMedia).toHaveBeenCalled();
  });
});

describe("menu collect failures", () => {
  it("single-digit menu falls back to waitDtmf when the prompt throws", async () => {
    vi.mocked(ari.playCollectDtmf).mockRejectedValue(new Error("play broke"));
    vi.mocked(ari.waitDtmf).mockResolvedValue("1");
    const m = node("m", "menu", { prompt: "Press one for sales now." });
    const flow = flowOf([m, node("h", "hangup")], [edge("m", "h", "1")]);
    const { vars } = await runLoop(m, flow);
    expect(vars.dtmf).toBe("1");
  });

  it("single-digit fallback treats no key as timeout", async () => {
    vi.mocked(ari.playCollectDtmf).mockRejectedValue(new Error("play broke"));
    vi.mocked(ari.waitDtmf).mockResolvedValue(null);
    const m = node("m", "menu", { prompt: "Press one for sales now." });
    const flow = flowOf([m, node("h", "hangup")], [edge("m", "h", "timeout")]);
    const { vars } = await runLoop(m, flow);
    expect(vars.dtmf).toBe("timeout");
  });

  it("multi-digit menu falls back to waitDtmfDigits when the prompt throws", async () => {
    vi.mocked(ari.playAndWait).mockRejectedValue(new Error("gone"));
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("12");
    const m = node("m", "menu", { prompt: "Enter the two digit code.", maxDigits: 2 });
    const flow = flowOf([m, node("h", "hangup")], [edge("m", "h", "12")]);
    const { vars } = await runLoopTimed(m, flow, {}, 3000);
    expect(vars.dtmf).toBe("12");
    expect(vi.mocked(ari.waitDtmfDigits).mock.calls.at(-1)?.[1]).toEqual({ maxDigits: 2, firstTimeoutMs: 12000 });
  });

  it("a wrong key retries with the Turkish notice, then takes the invalid exit", async () => {
    vi.mocked(ari.playCollectDtmf).mockResolvedValue("9");
    const m = node("m", "menu", { prompt: "Bir için satış, lütfen.", retries: 1, language: "tr" });
    const flow = flowOf([m, node("x", "hangup"), node("inv", "voicemail", { extension: "100" })], [
      edge("m", "x", "1"),
      edge("m", "inv", "invalid"),
    ]);
    const { vars } = await runLoop(m, flow);
    expect(vars.dtmf).toBe("invalid");
    expect(ensureSpeechMedia).toHaveBeenCalledWith("Geçersiz tuş. Lütfen tekrar deneyin.", "tr", 1.05, "female");
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "*100", "monosip-voicemail");
  });

  it("hangs up when the chosen handle has no edge, and survives the dtmf event write failing", async () => {
    vi.mocked(ari.playCollectDtmf).mockResolvedValue("");
    const m = node("m", "menu", { prompt: "Press a key now please." });
    const flow = flowOf([m, node("x", "hangup")], [edge("m", "x", "1")]);
    // first insert = flow.node, second = ivr.dtmf
    vi.mocked(db.insert).mockImplementationOnce(() => ({ values: vi.fn(async () => undefined) }) as never);
    failNextInsert();
    const { result } = await runLoop(m, flow);
    expect(result).toBe("left");
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
  });

  it("returning to the menu starts a fresh pass (the same key may be chosen twice)", async () => {
    vi.mocked(ari.playCollectDtmf).mockResolvedValueOnce("1").mockResolvedValueOnce("1").mockResolvedValueOnce("2");
    const m = node("m", "menu", { prompt: "Press one or two now." });
    const flow = flowOf(
      [m, node("v", "set_var", { name: "n", value: "x$n" }), node("h", "hangup")],
      [edge("m", "v", "1"), edge("v", "m"), edge("m", "h", "2")],
    );
    const { vars } = await runLoop(m, flow);
    expect(vars.n).toBe("xx");
    expect(ari.playCollectDtmf).toHaveBeenCalledTimes(3);
  });
});

describe("get_key paths", () => {
  it("logs and continues when the prompt fails, and when the event write fails", async () => {
    vi.mocked(ari.playAndWait).mockRejectedValue(new Error("gone"));
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("77");
    const g = node("g", "get_key", { variable: "code", prompt: "Enter your code now please." });
    const flow = flowOf([g, node("h", "hangup")], [edge("g", "h", "next")]);
    vi.mocked(db.insert).mockImplementationOnce(() => ({ values: vi.fn(async () => undefined) }) as never);
    failNextInsert();
    const { vars } = await runLoopTimed(g, flow, {}, 1000);
    expect(vars.code).toBe("77");
  });

  it("too few digits is a timeout that keeps what was typed", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("1");
    const g = node("g", "get_key", { name: "pin", minDigits: 3 });
    const flow = flowOf([g, node("h", "hangup"), node("t", "voicemail", { extension: "1" })], [
      edge("g", "h", "next"),
      edge("g", "t", "timeout"),
    ]);
    const { vars } = await runLoop(g, flow);
    expect(vars).toMatchObject({ pin: "1", dtmf: "" });
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "*1", "monosip-voicemail");
  });

  it("a get_key loop that never ends is cut at the step limit", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("1");
    const g = node("g", "get_key", { name: "pin" });
    const flow = flowOf([g, node("v", "set_var", { name: "x", value: "1" })], [edge("g", "v", "next"), edge("v", "g")]);
    const { result } = await runLoop(g, flow);
    expect(result).toBe("left");
    expect(vi.mocked(ari.waitDtmfDigits).mock.calls.length).toBe(150);
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
  });
});

describe("api node — wait audio and retries", () => {
  const api = (data: Record<string, unknown>) => node("a", "api", { url: "https://api.test/x", ...data });
  const apiFlow = (data: Record<string, unknown>) =>
    flowOf([api(data), node("ok", "set_var", { name: "branch", value: "ok" }), node("err", "set_var", { name: "branch", value: "err" })], [
      edge("a", "ok", "success"),
      edge("a", "err", "error"),
    ]);

  afterEach(() => vi.unstubAllGlobals());

  it("plays a wait prompt during the request and stops it afterwards", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    vi.mocked(ari.play).mockResolvedValue("pb-wait" as never);
    const { vars } = await runLoop(api({ waitPromptId: "w1" }), apiFlow({}));
    expect(ari.play).toHaveBeenCalledWith("ch-n", "sound:monosip/p1");
    expect(ari.stopPlayback).toHaveBeenCalledWith("pb-wait");
    expect(vars.branch).toBe("ok");
  });

  it("ignores a wait prompt with no file or a failing lookup", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    vi.mocked(promptMediaUri).mockReturnValueOnce(null);
    await runLoop(api({ waitPromptId: "w1" }), apiFlow({}));
    vi.mocked(promptMediaUri).mockImplementationOnce(() => {
      throw new Error("x");
    });
    const { vars } = await runLoop(api({ waitPromptId: "w1" }), apiFlow({}));
    expect(ari.play).not.toHaveBeenCalled();
    expect(vars.branch).toBe("ok");
  });

  it("plays wait media (adding sound:), and survives play throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    await runLoop(api({ waitMedia: "hold-on" }), apiFlow({}));
    expect(ari.play).toHaveBeenCalledWith("ch-n", "sound:hold-on");
    await runLoop(api({ waitMedia: "sound:custom" }), apiFlow({}));
    expect(ari.play).toHaveBeenCalledWith("ch-n", "sound:custom");
    vi.mocked(ari.play).mockRejectedValueOnce(new Error("gone"));
    const { vars } = await runLoop(api({ waitMedia: "x" }), apiFlow({}));
    expect(vars.branch).toBe("ok");
  });

  it("sets the hold class and beeps for waitMoh, and survives that failing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    await runLoop(api({ waitMoh: "jazz" }), apiFlow({}));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "CHANNEL(musicclass)", "jazz");
    expect(ari.play).toHaveBeenCalledWith("ch-n", "sound:beep");
    vi.mocked(ari.setChannelVar).mockRejectedValueOnce(new Error("gone"));
    const { vars } = await runLoop(api({ waitMoh: "jazz" }), apiFlow({}));
    expect(vars.branch).toBe("ok");
  });

  it("retries once after a non-2xx and maps the second answer", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response("x", { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ a: { b: "v" } }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    const d = { retry: 1, mappings: [{ path: "$.a.b", var: "got" }, { path: "missing", var: "none" }] };
    const { vars } = await runLoopTimed(api(d), apiFlow(d), {}, 1000);
    expect(f).toHaveBeenCalledTimes(2);
    expect(vars).toMatchObject({ http_status: "200", got: "v", none: "", branch: "ok" });
  });

  it("retries once after a network error: success maps, error and second throw take the error exit", async () => {
    const d = { retry: 1, mappings: [{ path: "id", var: "id" }] };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValueOnce(new Error("reset")).mockResolvedValueOnce(new Response("not json", { status: 200 })),
    );
    const r1 = await runLoopTimed(api(d), apiFlow(d), {}, 1000);
    expect(r1.vars).toMatchObject({ id: "", branch: "ok" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValueOnce(new Error("reset")).mockResolvedValueOnce(new Response(JSON.stringify({ id: 7 }), { status: 200 })),
    );
    const r2 = await runLoopTimed(api(d), apiFlow(d), {}, 1000);
    expect(r2.vars).toMatchObject({ id: "7", branch: "ok" });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("reset")).mockResolvedValueOnce(new Response("x", { status: 500 })));
    const r3 = await runLoopTimed(api(d), apiFlow(d), {}, 1000);
    expect(r3.vars).toMatchObject({ http_status: "500", branch: "err" });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    const r4 = await runLoopTimed(api(d), apiFlow(d), {}, 1000);
    expect(r4.vars.branch).toBe("err");
  });

  it("a 2xx with no mappings configured still succeeds", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    const { vars } = await runLoop(api({}), apiFlow({}));
    expect(vars.branch).toBe("ok");
  });

  it("sends the secret from the secrets table", async () => {
    dbState.tables.secrets = [{ id: "s1", valueEnc: "enc" }];
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", f);
    await runLoop(api({ authType: "bearer", secretId: "s1" }), apiFlow({}));
    expect(decrypt).toHaveBeenCalledWith("enc");
    expect((f.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: "Bearer tok-123" });
  });
});

describe("wait, language, condition, time_condition", () => {
  it("wait with hold music sleeps then stops MOH; default class passes none", async () => {
    const w = node("w", "wait", { seconds: 2, moh: "default" });
    const running = runLoop(w, flowOf([w]));
    await vi.advanceTimersByTimeAsync(2100);
    await running;
    expect(ari.startMoh).toHaveBeenCalledWith("ch-n", undefined);
    expect(ari.stopMoh).toHaveBeenCalledWith("ch-n");
  });

  it("wait falls back to silence when MOH cannot start", async () => {
    vi.mocked(ari.startMoh).mockResolvedValueOnce(false);
    const w = node("w", "wait", { seconds: 1, moh: "jazz" });
    await runLoop(w, flowOf([w]));
    expect(ari.startMoh).toHaveBeenCalledWith("ch-n", "jazz");
    expect(ari.stopMoh).not.toHaveBeenCalled();
    expect(ari.playAndWait).toHaveBeenCalledWith("ch-n", "sound:monosip/silence-1000", 4000);
  });

  it("silence that cannot play is slept instead", async () => {
    vi.mocked(ari.playAndWait).mockResolvedValue(false as never);
    const w = node("w", "wait", { seconds: 2 });
    const running = runLoop(w, flowOf([w]));
    await vi.advanceTimersByTimeAsync(3000);
    const { result } = await running;
    expect(result).toBe("left");
  });

  it("language without a value is English; a time_condition without schedule is closed", async () => {
    const l = node("l", "language");
    const t = node("t", "time_condition");
    const flow = flowOf([l, t, node("c", "set_var", { name: "branch", value: "closed" }), node("o", "hangup")], [
      edge("l", "t"),
      edge("t", "c", "closed"),
      edge("t", "o", "open"),
    ]);
    const { vars } = await runLoop(l, flow);
    expect(vars).toMatchObject({ language: "en", branch: "closed" });
    expect(evaluateScheduleStatus).not.toHaveBeenCalled();
  });

  it("condition with an invalid regex takes the false exit instead of failing the call", async () => {
    const c = node("c", "condition", { op: "regex", variable: "caller", value: "([" });
    const flow = flowOf([c, node("t", "set_var", { name: "b", value: "t" }), node("f", "set_var", { name: "b", value: "f" })], [
      edge("c", "t", "true"),
      edge("c", "f", "false"),
    ]);
    const { vars, result } = await runLoop(c, flow, { caller: "0312" });
    expect(result).toBe("left");
    expect(vars.b).toBe("f");
  });

  it("an unknown node type is skipped", async () => {
    const x = node("x", "mystery");
    const flow = flowOf([x, node("v", "set_var", { name: "after", value: "1" })], [edge("x", "v")]);
    const { vars } = await runLoop(x, flow);
    expect(vars.after).toBe("1");
  });

  it("as a subflow, running out of nodes returns ok without hanging up", async () => {
    const v = node("v", "set_var", { name: "a", value: "1" });
    const { result } = await runLoop(v, flowOf([v]), {}, true);
    expect(result).toBe("ok");
    expect(ari.hangup).not.toHaveBeenCalled();
    // a loop without input ends the same way
    const a = node("a", "set_var");
    const b = node("b", "set_var");
    const loop = await runLoop(a, flowOf([a, b], [edge("a", "b"), edge("b", "a")]), {}, true);
    expect(loop.result).toBe("ok");
  });
});

describe("directory node", () => {
  it("speaks Turkish when the node says so and connects a surname match", async () => {
    dbState.tables.extensions = [{ id: "e1", number: "101", name: "Ali Kaya" }];
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("5292");
    const d = node("d", "directory", { language: "tr" });
    const { result, vars } = await runLoop(d, flowOf([d]));
    expect(result).toBe("left");
    expect(vars.directory_ext).toBe("101");
    expect(ensureSpeechMedia).toHaveBeenCalledWith("Ali Kaya, bağlanıyor.", "tr", 1.05, "female");
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "101", "from-internal");
  });

  it("uses the flow language, bounds the timeout, and says no match", async () => {
    dbState.tables.extensions = [{ id: "e1", number: "101", name: "Ali Kaya" }];
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("9999");
    const d = node("d", "directory", { timeoutMs: 1 });
    const flow = flowOf([d, node("h", "hangup")], [edge("d", "h", "not_found")]);
    await runLoop(d, flow, { language: "tr" });
    expect(vi.mocked(ari.waitDtmfDigits).mock.calls[0]?.[1]).toMatchObject({ firstTimeoutMs: 3000, maxDigits: 8 });
    expect(ensureSpeechMedia).toHaveBeenCalledWith("Eşleşme bulunamadı.", "tr", 1.05, "female");
  });

  it("English prompt and no-match without any digits", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("");
    const d = node("d", "directory", { language: "en" });
    await runLoop(d, flowOf([d]));
    expect(ensureSpeechMedia).toHaveBeenCalledWith("No match found.", "en", 1.05, "female");
  });

  it("beeps when the spoken prompt fails outright", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("");
    vi.mocked(ari.playAndWait).mockRejectedValue(new Error("gone"));
    const d = node("d", "directory");
    const { result } = await runLoopTimed(d, flowOf([d]), {}, 3000);
    expect(result).toBe("left");
    expect(ari.playAndWait).toHaveBeenCalledWith("ch-n", "sound:beep", 2000);
  });
});

describe("transfer node — dial status exits", () => {
  const t = (data: Record<string, unknown>) => node("t", "transfer", { destType: "extension", ...data });

  it("a self-transfer with no exit and no menu hangs up", async () => {
    const { result } = await runLoop(t({ destId: "101" }), flowOf([t({ destId: "101" })]), { caller: "101" });
    expect(result).toBe("left");
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
    expect(ari.redirect).not.toHaveBeenCalled();
  });

  it("a self-transfer follows the chanunavail exit", async () => {
    const flow = flowOf([t({ destId: "101" }), node("v", "voicemail", { extension: "101" })], [edge("t", "v", "chanunavail")]);
    await runLoop(t({ destId: "101" }), flow, { caller: "101" });
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "*101", "monosip-voicemail");
  });

  it("an offline target follows chanunavail, or hangs up without one", async () => {
    vi.mocked(ari.endpointState).mockResolvedValue({ online: false, busy: false });
    const flow = flowOf([t({ destId: "102" }), node("v", "voicemail", { extension: "102" })], [edge("t", "v", "chanunavail")]);
    await runLoop(t({ destId: "102" }), flow);
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "*102", "monosip-voicemail");
    vi.mocked(ari.redirect).mockClear();
    const r = await runLoop(t({ destId: "102" }), flowOf([t({ destId: "102" })]));
    expect(r.result).toBe("left");
    expect(ari.redirect).not.toHaveBeenCalled();
  });

  it("a busy target takes the busy exit, or hangs up without one or a menu", async () => {
    vi.mocked(ari.endpointState).mockResolvedValue({ online: true, busy: true });
    const flow = flowOf([t({ destId: "102" }), node("v", "voicemail", { extension: "102" })], [edge("t", "v", "busy")]);
    await runLoop(t({ destId: "102" }), flow);
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "*102", "monosip-voicemail");
    vi.mocked(ari.redirect).mockClear();
    await runLoop(t({ destId: "102" }), flowOf([t({ destId: "102" })]));
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
    expect(ari.redirect).not.toHaveBeenCalled();
  });

  it("a busy target with no busy exit goes back to the menu", async () => {
    vi.mocked(ari.endpointState).mockResolvedValue({ online: true, busy: true });
    vi.mocked(ari.playCollectDtmf).mockResolvedValueOnce("1").mockResolvedValueOnce("");
    const m = node("m", "menu", { prompt: "Press one for support." });
    const flow = flowOf([m, t({ destId: "102" }), node("h", "hangup")], [edge("m", "t", "1"), edge("m", "h", "timeout")]);
    await runLoop(m, flow);
    expect(ari.playCollectDtmf).toHaveBeenCalledTimes(2);
  });

  it("dials with ring timeout bounds and the chosen hold class", async () => {
    dbState.tables.moh_classes = [
      { name: "bad;name", files: ["a"] },
      { name: "default", files: ["a"] },
      { name: "jazz", files: ["b"] },
      { name: "empty", files: [] },
    ];
    setSettings({ holdMusicClass: "jazz" });
    await runLoop(t({ destId: "102", timeout: 500 }), flowOf([t({ destId: "102", timeout: 500 })]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_TIMEOUT", "120");
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_MOH", "jazz");
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "s", "monosip-flow-dial");
  });

  it("falls back to the default class, then the first usable, then 'default'", async () => {
    dbState.tables.moh_classes = [{ name: "rock", files: ["a"] }, { name: "default", files: ["a"] }];
    setSettings({ holdMusicClass: "missing" });
    await runLoop(t({ destId: "102" }), flowOf([t({ destId: "102" })]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_MOH", "default");
    vi.mocked(ari.setChannelVar).mockClear();
    dbState.tables.moh_classes = [{ name: "rock", files: ["a"] }];
    await runLoop(t({ destId: "102" }), flowOf([t({ destId: "102" })]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_MOH", "rock");
    vi.mocked(ari.setChannelVar).mockClear();
    dbState.tables.moh_classes = [{ name: "x", files: null }];
    await runLoop(t({ destId: "102" }), flowOf([t({ destId: "102" })]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_MOH", "default");
  });

  it("hold class lookup failing falls back to 'default'", async () => {
    dbState.tables.moh_classes = {
      filter: () => {
        throw new Error("bad rows");
      },
    } as never;
    await runLoop(t({ destId: "102" }), flowOf([t({ destId: "102" })]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_MOH", "default");
  });

  it("an empty destination hangs up", async () => {
    const x = node("t", "transfer", { destType: "queue" });
    const { result } = await runLoop(x, flowOf([x]));
    expect(result).toBe("left");
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
  });
});

describe("queue, voicemail, hangup", () => {
  it("queue VIP via vars sets QUEUE_PRIO 10; explicit priority wins", async () => {
    vi.mocked(resolveDestination).mockResolvedValue({ kind: "queue", number: "300" } as never);
    const q = node("q", "queue", { queueNumber: "300" });
    await runLoop(q, flowOf([q]), { vip: "1" });
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "QUEUE_PRIO", "10");
    vi.mocked(ari.setChannelVar).mockClear();
    const q2 = node("q", "queue", { queueNumber: "300", priority: 5 });
    await runLoop(q2, flowOf([q2]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "QUEUE_PRIO", "5");
    vi.mocked(ari.setChannelVar).mockClear();
    const q3 = node("q", "queue", { queueId: "300", vip: true });
    await runLoop(q3, flowOf([q3]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "QUEUE_PRIO", "10");
  });

  it("queue without a number hangs up", async () => {
    const q = node("q", "queue");
    await runLoop(q, flowOf([q]));
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
  });

  it("voicemail: Turkish default greeting, a blank custom greeting plays nothing, no box hangs up", async () => {
    const v = node("v", "voicemail", { extension: "101", language: "tr" });
    await runLoop(v, flowOf([v]));
    expect(ensureSpeechMedia).toHaveBeenCalledWith("Mesajınızı bip sesinden sonra bırakabilirsiniz.", "tr", 1.05, "female");
    vi.mocked(ensureSpeechMedia).mockClear();
    const v2 = node("v", "voicemail", { extensionId: "102", prompt: "  " });
    await runLoop(v2, flowOf([v2]));
    expect(ensureSpeechMedia).not.toHaveBeenCalled();
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "*102", "monosip-voicemail");
    const v3 = node("v", "voicemail");
    const r = await runLoop(v3, flowOf([v3]));
    expect(r.result).toBe("left");
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
  });

  it("hangup still happens when the flow.exit event cannot be written", async () => {
    const h = node("h", "hangup");
    vi.mocked(db.insert).mockImplementationOnce(() => ({ values: vi.fn(async () => undefined) }) as never);
    failNextInsert();
    await runLoop(h, flowOf([h]));
    expect(ari.hangup).toHaveBeenCalledWith("ch-n");
  });
});

describe("KVKK notice before a person is rung", () => {
  const t = node("t", "transfer", { destType: "extension", destId: "102" });

  it("plays the configured prompt once and marks the channel", async () => {
    setSettings({ kvkkAnnouncementEnabled: true, kvkkPromptId: KVKK_ID });
    const vars: Record<string, string> = {};
    await runLoop(t, flowOf([t]), vars);
    expect(ari.playAndWait).toHaveBeenCalledWith("ch-n", "sound:monosip/p1", 60_000);
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "KVKK_DONE", "1");
    expect(vars.__kvkkPlayed).toBe("1");
    vi.mocked(ari.playAndWait).mockClear();
    await runLoop(t, flowOf([t]), vars);
    expect(ari.playAndWait).not.toHaveBeenCalledWith("ch-n", "sound:monosip/p1", 60_000);
  });

  it("falls back to TTS when the prompt has no file, in English for English callers", async () => {
    setSettings({ kvkkAnnouncementEnabled: true, kvkkPromptId: KVKK_ID });
    vi.mocked(promptMediaUri).mockReturnValueOnce(null);
    await runLoop(t, flowOf([t]), { language: "en" });
    expect(ensureSpeechMedia).toHaveBeenCalledWith("This call may be recorded.", "en", 1.05, "female");
  });

  it("falls back to Turkish TTS when the prompt lookup throws", async () => {
    setSettings({ kvkkAnnouncementEnabled: true, kvkkPromptId: KVKK_ID });
    vi.mocked(promptMediaUri).mockImplementationOnce(() => {
      throw new Error("x");
    });
    vi.mocked(ensureSpeechMedia).mockResolvedValueOnce({ media: "m", cached: true, ms: 0 } as never);
    await runLoop(t, flowOf([t]));
    expect(ensureSpeechMedia).toHaveBeenCalledWith(
      "Aramanız kalite standartları gereği kayıt altına alınmaktadır.",
      "tr",
      1.05,
      "female",
    );
  });

  it("does not mark the channel when nothing could be played", async () => {
    setSettings({ kvkkAnnouncementEnabled: true });
    vi.mocked(ensureSpeechMedia).mockRejectedValueOnce(new Error("tts down"));
    await runLoop(t, flowOf([t]));
    expect(ari.setChannelVar).not.toHaveBeenCalledWith("ch-n", "KVKK_DONE", "1");
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "s", "monosip-flow-dial");
  });

  it("an unreadable settings row skips the notice but still transfers", async () => {
    dbState.tables.settings = [{ data: { kvkkAnnouncementEnabled: "not-a-bool" } }];
    await runLoop(t, flowOf([t]));
    expect(ari.redirect).toHaveBeenCalledWith("ch-n", "s", "monosip-flow-dial");
  });
});

describe("applyResolved / runFlowOnChannel entry", () => {
  it("runs a resolved flow on the channel", async () => {
    const f = flowOf([node("s", "start"), node("h", "hangup")], [edge("s", "h")]);
    await applyResolved("ch-f", { kind: "flow", flow: f } as never, { caller: "" });
    expect(ari.answer).toHaveBeenCalledWith("ch-f");
    expect(ari.hangup).toHaveBeenCalledWith("ch-f");
  });

  it("an external destination plays KVKK then goes outbound", async () => {
    await applyResolved("ch-x", { kind: "external", number: "05321112233" } as never, { extension: "101" });
    expect(cdrStart).toHaveBeenCalledWith(expect.objectContaining({ callee: "05321112233", caller: "101" }));
    expect(ari.redirect).toHaveBeenCalledWith("ch-x", "trunk_abcdef12_05321112233", "monosip-trunk-dial");
  });

  it("keeps going when the CDR or settings cannot be read", async () => {
    vi.mocked(cdrAnswered).mockRejectedValueOnce(new Error("no cdr"));
    vi.mocked(db.select).mockImplementationOnce(() => {
      throw new Error("db down");
    });
    const vars: Record<string, string> = { caller: "" };
    const f = flowOf([node("s", "start"), node("h", "hangup")], [edge("s", "h")]);
    await expect(runFlowOnChannel("ch-e", f, vars)).resolves.toBe("left");
    expect(vars).toMatchObject({ __ttsVoice: "female", __ttsApplyAll: "1" });
  });

  it("reads the IVR voice from settings", async () => {
    setSettings({ ttsVoice: " male ", ttsVoiceApplyAll: false });
    const vars: Record<string, string> = { caller: "" };
    await runFlowOnChannel("ch-v", flowOf([node("s", "start")]), vars);
    expect(vars).toMatchObject({ __ttsVoice: "male", __ttsApplyAll: "0" });
  });

  it("does not record when the caller's extension has recording off or forbidden", async () => {
    dbState.tables.extensions = [{ number: "101", recordingMode: "off", callPermissions: {} }];
    await runFlowOnChannel("ch-r1", flowOf([node("s", "start")]), { caller: "101" });
    dbState.tables.extensions = [{ number: "101", recordingMode: "always", callPermissions: { recording: false } }];
    await runFlowOnChannel("ch-r2", flowOf([node("s", "start")]), { caller: "101" });
    expect(ari.record).not.toHaveBeenCalled();
  });

  it("records an allowed caller and stores the file row", async () => {
    dbState.tables.extensions = [{ number: "101", recordingMode: "always", callPermissions: null }];
    vi.mocked(ari.record).mockResolvedValue("rec-ch" as never);
    await runFlowOnChannel("ch.r3", flowOf([node("s", "start")]), { caller: "101" });
    expect(ari.record).toHaveBeenCalledWith("ch.r3", "rec-chr3");
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch.r3", "MONOSIP_FLOWREC", "1");
    expect(inserted().find((r) => "filePath" in r)).toMatchObject({ callId: "ch.r3", duration: 0 });
  });

  it("a recording failure does not stop the flow", async () => {
    vi.mocked(ari.record).mockRejectedValueOnce(new Error("snoop failed"));
    await expect(runFlowOnChannel("ch-r4", flowOf([node("s", "start")]), { caller: "" })).resolves.toBe("left");
  });

  it("too deep as a subflow returns without hanging up", async () => {
    await expect(runFlowOnChannel("ch-d", flowOf([node("s", "start")]), {}, 6, true)).resolves.toBe("left");
    expect(ari.hangup).not.toHaveBeenCalled();
  });
});

describe("handleOutbound edge cases", () => {
  it("continues when the policy check throws", async () => {
    vi.mocked(checkExtensionOutbound).mockRejectedValueOnce(new Error("policy db down"));
    await handleOutbound("ch-o", "05321112233", "101");
    expect(ari.redirect).toHaveBeenCalledWith("ch-o", "trunk_abcdef12_05321112233", "monosip-trunk-dial");
  });

  it("sets the per-extension caller ID and trunk fallbacks", async () => {
    dbState.tables.extensions = [{ number: "101", name: "", outboundCli: "02121234567" }];
    vi.mocked(resolveOutboundDial).mockResolvedValueOnce({
      trunkEndpoint: "t1",
      dialNumber: "0532",
      routeId: "r",
      fallbackEndpoints: ["t2", "t3"],
    } as never);
    await handleOutbound("ch-o", "05321112233", "101");
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-o", "CALLERID(num)", "02121234567");
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-o", "CALLERID(name)", "02121234567");
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-o", "MONOSIP_TRUNK_FALLBACK", "t2&t3");
  });

  it("still dials when the caller-ID lookup or the last-dial write fails", async () => {
    vi.mocked(db.select).mockImplementationOnce(() => {
      throw new Error("db down");
    });
    // insert #1 is the last-dial stamp
    failNextInsert();
    // settings select must still work for the policy path: the throw hits it, policy is skipped
    await handleOutbound("ch-o", "05321112233", "");
    expect(ari.redirect).toHaveBeenCalledWith("ch-o", "trunk_abcdef12_05321112233", "monosip-trunk-dial");
  });

  it("a caller-ID lookup error alone is logged and the call still goes out", async () => {
    vi.mocked(isEmergencyNumber).mockReturnValue(true);
    vi.mocked(db.select).mockImplementationOnce(() => {
      throw new Error("db down");
    });
    await handleOutbound("ch-o", "112", "101");
    expect(ari.redirect).toHaveBeenCalledWith("ch-o", "trunk_abcdef12_05321112233", "monosip-trunk-dial");
  });
});

describe("channelDestroyed", () => {
  it("swallows a failure while discarding empty recordings", async () => {
    attachFlowRuntime();
    vi.mocked(discardEmptyRecordingsForCall).mockRejectedValueOnce(new Error("fs"));
    vi.mocked(cdrIsOpen).mockReturnValue(true);
    handlers.get("channelDestroyed")!("ch-z" as never);
    await vi.advanceTimersByTimeAsync(1600);
    expect(cdrEnd).toHaveBeenCalledWith("ch-z");
  });
});

describe("stasisStart tails", () => {
  beforeEach(() => attachFlowRuntime());

  it("hands an announce call to the announce runner", async () => {
    await stasis({ application: "monosip-flow", channel: { id: "ch-a" }, args: ["announce", "job-1"] });
    expect(runAnnounceOnChannel).toHaveBeenCalledWith("ch-a", "job-1");
  });

  it("dial-failed for a node no longer in the flow hangs up", async () => {
    const t = node("t", "transfer", { destType: "extension", destId: "102" });
    const flow = flowOf([t]);
    await executeFlowLoop("ch-df", flow, {}, 0, t as never, new Set(), async () => undefined);
    // the saved transfer holds this flow object: drop the node from it
    (flow as { nodes: unknown[] }).nodes.length = 0;
    await stasis({ application: "monosip-flow", channel: { id: "ch-df" }, args: ["dial-failed", "BUSY"] });
    expect(ari.hangup).toHaveBeenCalledWith("ch-df");
  });

  it("dial-failed with no exit and no menu hangs up; a too-deep resume hangs up", async () => {
    const t = node("t", "transfer", { destType: "extension", destId: "102" });
    await executeFlowLoop("ch-nx", flowOf([t]), {}, 0, t as never, new Set(), async () => undefined);
    await stasis({ application: "monosip-flow", channel: { id: "ch-nx" }, args: ["dial-failed"] });
    expect(ari.hangup).toHaveBeenCalledWith("ch-nx");

    const flow = flowOf([t, node("v", "set_var", { name: "x" })], [edge("t", "v", "noanswer")]);
    await executeFlowLoop("ch-deep", flow, {}, 6, t as never, new Set(), async () => undefined);
    await stasis({ application: "monosip-flow", channel: { id: "ch-deep" }, args: ["dial-failed", "NOANSWER"] });
    expect(ari.hangup).toHaveBeenCalledWith("ch-deep");
  });

  it("dial-failed resumes on the matching exit with the saved variables", async () => {
    const t = node("t", "transfer", { destType: "extension", destId: "102" });
    const flow = flowOf([t, node("v", "voicemail", { extension: "102" })], [edge("t", "v", "busy")]);
    await executeFlowLoop("ch-res", flow, { caller: "101" }, 0, t as never, new Set(), async () => undefined);
    await stasis({ application: "monosip-flow", channel: { id: "ch-res" }, args: ["dial-failed", "BUSY"] });
    await vi.advanceTimersByTimeAsync(10);
    expect(ari.answer).toHaveBeenCalledWith("ch-res");
    expect(ari.redirect).toHaveBeenCalledWith("ch-res", "*102", "monosip-voicemail");
  });

  it("dial-failed can resume into a queue without starting a second recording", async () => {
    vi.mocked(resolveDestination).mockResolvedValue({ kind: "queue", number: "300" } as never);
    const t = node("t", "transfer", { destType: "extension", destId: "102" });
    const flow = flowOf([t, node("q", "queue", { queueNumber: "300" })], [edge("t", "q", "chanunavail")]);
    await executeFlowLoop("ch-rq", flow, {}, 0, t as never, new Set(), async () => undefined);
    await stasis({ application: "monosip-flow", channel: { id: "ch-rq" }, args: ["dial-failed", "CHANUNAVAIL"] });
    await vi.advanceTimersByTimeAsync(10);
    expect(ari.redirect).toHaveBeenCalledWith("ch-rq", "300", "from-internal");
    expect(ari.record).not.toHaveBeenCalled();
  });

  it("inbound: the anonymous check failing is ignored", async () => {
    vi.mocked(loadSettings).mockImplementationOnce(() => {
      throw new Error("bad settings");
    });
    await stasis({ application: "monosip-inbound", channel: { id: "ch-in", caller: { number: "0532" } }, args: ["850"] });
    expect(resolveInbound).toHaveBeenCalledWith("850", "0532");
  });

  it("inbound missed call: emails when SMTP is set, and tolerates mail failing", async () => {
    setSettings({ smtpHost: "smtp.test", smtpTo: "ops@test", smtpPort: 25, emailFrom: "pbx@test" });
    await stasis({ application: "monosip-inbound", channel: { id: "ch-m", caller: { number: "0532" } }, args: ["850"] });
    await vi.advanceTimersByTimeAsync(10);
    expect(sendSmtpMail).toHaveBeenCalledWith(
      expect.objectContaining({ host: "smtp.test", to: "ops@test" }),
      "MonoSIP missed call from 0532",
      expect.stringContaining("DID: 850"),
    );
    vi.mocked(sendSmtpMail).mockRejectedValueOnce(new Error("smtp down"));
    await stasis({ application: "monosip-inbound", channel: { id: "ch-m2", caller: { number: "0532" } }, args: ["850"] });
    await vi.advanceTimersByTimeAsync(10);
    expect(cdrEnd).toHaveBeenCalledWith("ch-m2", "NOANSWER");
  });

  it("inbound missed call: no mail without SMTP, and a failed missed-call insert still ends the call", async () => {
    // inserts: missed_calls (fails)
    failNextInsert();
    await stasis({ application: "monosip-inbound", channel: { id: "ch-m3", caller: { number: "0532" } }, args: ["850"] });
    await vi.advanceTimersByTimeAsync(10);
    expect(sendSmtpMail).not.toHaveBeenCalled();
    expect(ari.hangup).toHaveBeenCalledWith("ch-m3");
    expect(cdrEnd).toHaveBeenCalledWith("ch-m3", "NOANSWER");
  });

  it("monosip-flow with a flow id: callee from the flow row, name, or IVR when the lookup fails", async () => {
    const f = flowOf([node("s", "start")]);
    vi.mocked(loadPublishedFlow).mockResolvedValue(f);
    dbState.tables.flows = [{ id: "f1", extensionNumber: null, name: "Sales IVR" }];
    await stasis({ application: "monosip-flow", channel: { id: "ch-k1", caller: { number: "101" } }, args: ["f1"] });
    expect(cdrStart).toHaveBeenCalledWith(expect.objectContaining({ callee: "Sales IVR", extensionNumber: "101" }));

    dbState.tables.flows = [{ id: "f1", extensionNumber: null, name: "" }];
    await stasis({ application: "monosip-flow", channel: { id: "ch-k2" }, args: ["f1"] });
    expect(cdrStart).toHaveBeenCalledWith(expect.objectContaining({ callId: "ch-k2", callee: "IVR", extensionNumber: undefined }));

    vi.mocked(db.select).mockImplementationOnce(() => {
      throw new Error("db down");
    });
    await stasis({ application: "monosip-flow", channel: { id: "ch-k3" }, args: ["f1"] });
    expect(cdrStart).toHaveBeenCalledWith(expect.objectContaining({ callId: "ch-k3", callee: "IVR" }));
  });

  it("monosip-flow: a crash in the flow ends the CDR as FAILED and hangs up", async () => {
    vi.mocked(loadPublishedFlow).mockResolvedValue(flowOf([node("s", "start")]));
    vi.mocked(ari.answer).mockRejectedValueOnce(new Error("ari down"));
    await stasis({ application: "monosip-flow", channel: { id: "ch-crash" }, args: [] });
    expect(cdrEnd).toHaveBeenCalledWith("ch-crash", "FAILED");
    expect(ari.hangup).toHaveBeenCalledWith("ch-crash");
  });

  it("the error tail survives the hangup itself failing", async () => {
    vi.mocked(resolveInbound).mockRejectedValueOnce(new Error("routing exploded"));
    vi.mocked(ari.hangup).mockRejectedValueOnce(new Error("ari down"));
    await stasis({ application: "monosip-inbound", channel: { id: "ch-t" }, args: [] });
    expect(cdrEnd).toHaveBeenCalledWith("ch-t", "FAILED");
  });
});

describe("get_key minDigits 0 (beep only)", () => {
  const flowFor = (g: Nd) =>
    flowOf([g, node("ok", "set_var", { name: "branch", value: "next" }), node("to", "set_var", { name: "branch", value: "timeout" })], [
      edge("g", "ok", "next"),
      edge("g", "to", "timeout"),
    ]);

  it("no digits continues on next when the minimum is 0", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("");
    for (const minDigits of [0, "0"]) {
      const g = node("g", "get_key", { name: "pin", minDigits });
      const { vars } = await runLoop(g, flowFor(g));
      expect(vars, `minDigits=${String(minDigits)}`).toMatchObject({ branch: "next", pin: "", dtmf: "" });
    }
  });

  it("unset or blank minimum still times out on no digits", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValue("");
    for (const minDigits of [undefined, "", "x"]) {
      const g = node("g", "get_key", { name: "pin", minDigits });
      const { vars } = await runLoop(g, flowFor(g));
      expect(vars.branch, `minDigits=${String(minDigits)}`).toBe("timeout");
    }
  });
});

describe("return-to-caller only targets real extensions", () => {
  beforeEach(() => attachFlowRuntime());

  it("a missed call stored against a short DID is not dialled as an extension", async () => {
    dbState.tables.missed_calls = [{ number: "0532", target: "850", status: "pending", at: new Date() }];
    dbState.tables.last_dial_attempts = [];
    dbState.tables.extensions = [{ number: "101" }];
    await stasis({ application: "monosip-inbound", channel: { id: "ch-did", caller: { number: "0532" } }, args: ["850"] });
    expect(ari.redirect).not.toHaveBeenCalledWith("ch-did", "850", "from-internal");
    expect(resolveInbound).toHaveBeenCalledWith("850", "0532");
  });

  it("an 'unknown' last dialer is never a target", async () => {
    dbState.tables.missed_calls = [];
    dbState.tables.last_dial_attempts = [{ number: "0532", extensionNumber: "unknown", at: new Date() }];
    await stasis({ application: "monosip-inbound", channel: { id: "ch-unk", caller: { number: "0532" } }, args: ["850"] });
    expect(ari.redirect).not.toHaveBeenCalledWith("ch-unk", "unknown", "from-internal");
    expect(resolveInbound).toHaveBeenCalled();
  });

  it("a real extension target is still returned to and its rows marked", async () => {
    dbState.tables.missed_calls = [{ number: "0532", target: "101", status: "pending", at: new Date() }];
    dbState.tables.extensions = [{ number: "101" }];
    await stasis({ application: "monosip-inbound", channel: { id: "ch-ok", caller: { number: "0532" } }, args: ["850"] });
    expect(ari.redirect).toHaveBeenCalledWith("ch-ok", "101", "from-internal");
    expect(dbState.updates).toContainEqual({ status: "returned" });
  });
});
