import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fallback/default branches of flow-runtime.ts (node data left empty or junk,
 * empty settings, missing rows). Same boundary doubles as flow-runtime.paths.test.ts.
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
import { cdrIsOpen, cdrStart } from "../lib/cdr.js";
import {
  applyResolved,
  attachFlowRuntime,
  executeFlowLoop,
  runFlowOnChannel,
} from "./flow-runtime.js";
import {
  checkExtensionOutbound,
  isAnonymousCaller,
  isEmergencyNumber,
  loadSettings,
  resolveOutboundDial,
} from "../lib/call-policy.js";
import { ensureSpeechMedia, promptMediaUri } from "../lib/tts.js";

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

import { clearPendingTransfers } from "./flow-runtime.js";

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

import { silenceMedia } from "../lib/silence.js";

/** Voice handed to the TTS cache for the n-th synthesized chunk. */
const voiceOf = (n = 0) => vi.mocked(ensureSpeechMedia).mock.calls[n]?.[3];
const textOf = (n = 0) => vi.mocked(ensureSpeechMedia).mock.calls[n]?.[0];

describe("playSilence fallback", () => {
  it("sleeps instead of playing when the silence clip cannot be made", async () => {
    vi.mocked(silenceMedia).mockRejectedValueOnce(new Error("no ffmpeg"));
    const w = node("w", "wait", { seconds: 1 });
    const done = vi.fn();
    const running = runLoop(w, flowOf([w])).then(done);
    await vi.advanceTimersByTimeAsync(500);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await running;
    expect(done).toHaveBeenCalled();
    // the 1 s wait slept; only the hangup tail clip was played
    const played = vi.mocked(ari.playAndWait).mock.calls.map((c) => c[1]);
    expect(played).not.toContain("sound:monosip/silence-1000");
  });
});

describe("tts voice / text defaults", () => {
  it("a blank settings voice falls back to female", async () => {
    const a = node("a", "announce", { text: "Hi" });
    await runLoop(a, flowOf([a]), { __ttsVoice: "   " });
    expect(voiceOf()).toBe("female");
  });

  it("speaks prompt, then ttsText, then 'Welcome' when text is missing", async () => {
    const a = node("a", "announce", { prompt: "From prompt" });
    await runLoop(a, flowOf([a]));
    expect(textOf()).toBe("From prompt");
    vi.mocked(ensureSpeechMedia).mockClear();
    const b = node("b", "tts", { ttsText: "From ttsText" });
    await runLoop(b, flowOf([b]));
    expect(textOf()).toBe("From ttsText");
    vi.mocked(ensureSpeechMedia).mockClear();
    const c = node("c", "tts", {});
    await runLoop(c, flowOf([c]));
    expect(textOf()).toBe("Welcome");
  });

  it("a prompt id with no row still asks for its media by id", async () => {
    const a = node("a", "announce", { promptId: "p-missing", text: "x" });
    await runLoop(a, flowOf([a]));
    expect(promptMediaUri).toHaveBeenCalledWith(undefined, "p-missing");
    expect(ari.playAndWait).toHaveBeenCalledWith("ch-n", "sound:monosip/p1", 60_000);
  });

  it("a stored prompt plays from its file path", async () => {
    dbState.tables.prompts = [{ id: "p-1", filePath: "/data/prompts/p-1.wav" }];
    const a = node("a", "announce", { promptId: "p-1", text: "x" });
    await runLoop(a, flowOf([a]));
    expect(promptMediaUri).toHaveBeenCalledWith("/data/prompts/p-1.wav", "p-1");
    expect(ensureSpeechMedia).not.toHaveBeenCalled();
  });

  it.each([[""], ["   "]])("settings ttsVoice %j becomes female", async (ttsVoice) => {
    setSettings({ ttsVoice });
    const vars: Record<string, string> = {};
    await runFlowOnChannel("ch-s", flowOf([node("s", "start")]), vars, 0, true);
    expect(vars.__ttsVoice).toBe("female");
    expect(vars.__ttsApplyAll).toBe("1");
  });
});

describe("applyResolved external without a caller", () => {
  it("dials out with an empty caller", async () => {
    await applyResolved("ch-x", { kind: "external", number: "05551112233" } as never, {});
    expect(cdrStart).toHaveBeenCalledWith(expect.objectContaining({ caller: "", callee: "05551112233" }));
  });
});

describe("menu defaults", () => {
  it("non-numeric maxDigits means a single key", async () => {
    vi.mocked(ari.playCollectDtmf).mockResolvedValue("1");
    const m = node("m", "menu", { prompt: "Press one", maxDigits: "abc" });
    const v = node("v", "set_var", { name: "hit", value: "yes" });
    const { vars } = await runLoop(m, flowOf([m, v], [edge("m", "v", "1")]));
    expect(vars.hit).toBe("yes");
    expect(ari.waitDtmfDigits).not.toHaveBeenCalled();
  });

  it("multi-digit retry clears the buffer before asking again", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValueOnce("99").mockResolvedValueOnce("12");
    const m = node("m", "menu", { prompt: "Enter code", maxDigits: 3, retries: 1 });
    const v = node("v", "set_var", { name: "hit", value: "yes" });
    const { vars } = await runLoop(m, flowOf([m, v], [edge("m", "v", "12")]));
    expect(vars.hit).toBe("yes");
    expect(vars.dtmf).toBe("12");
    // once on entry, once before the retry
    expect(ari.clearDtmfBuffer).toHaveBeenCalledTimes(2);
    expect(ari.waitDtmfDigits).toHaveBeenCalledTimes(2);
  });
});

describe("get_key defaults", () => {
  it("uses `variable`, default maxDigits 4 and interDigitMs 3000 for junk values", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValueOnce("4321");
    const g = node("g", "get_key", { variable: "pin", maxDigits: "x", interDigitMs: "0" });
    const { vars } = await runLoop(g, flowOf([g]));
    expect(vars.pin).toBe("4321");
    expect(ari.waitDtmfDigits).toHaveBeenCalledWith("ch-n", expect.objectContaining({ maxDigits: 4, interDigitMs: 3000 }));
  });

  it("no name or variable stores into $digits", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValueOnce("55");
    const g = node("g", "get_key", {});
    const { vars } = await runLoop(g, flowOf([g]));
    expect(vars.digits).toBe("55");
  });

  it("a blank name stores into $digits", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValueOnce("77");
    const g = node("g", "get_key", { name: "  " });
    const { vars } = await runLoop(g, flowOf([g]));
    expect(vars.digits).toBe("77");
  });
});

describe("condition defaults", () => {
  it("no op/variable/value compares empty with empty using '='", async () => {
    const c = node("c", "condition", {});
    const t = node("t", "set_var", { name: "branch", value: "true" });
    const f = node("f", "set_var", { name: "branch", value: "false" });
    const { vars } = await runLoop(c, flowOf([c, t, f], [edge("c", "t", "true"), edge("c", "f", "false")]));
    expect(vars.branch).toBe("true");
  });
});

describe("wait defaults", () => {
  it.each([[{}], [{ seconds: "x" }]])("data %j waits 5 seconds", async (data) => {
    const w = node("w", "wait", data);
    await runLoopTimed(w, flowOf([w]), {}, 100);
    const clips = vi.mocked(silenceMedia).mock.calls.map((c) => c[0]);
    // five 1 s clips for the wait, then the hangup tail
    expect(clips.slice(0, 5)).toEqual([1000, 1000, 1000, 1000, 1000]);
    expect(clips.slice(5).every((ms) => ms < 1000)).toBe(true);
  });
});

describe("directory defaults", () => {
  it("junk timeout/maxDigits fall back to 10 s and 8 digits", async () => {
    vi.mocked(ari.waitDtmfDigits).mockResolvedValueOnce("");
    const d = node("d", "directory", { timeoutMs: "x", maxDigits: "x" });
    await runLoop(d, flowOf([d]));
    expect(ari.waitDtmfDigits).toHaveBeenCalledWith("ch-n", { maxDigits: 8, firstTimeoutMs: 10000, interDigitMs: 3000 });
  });
});

describe("transfer defaults", () => {
  it("no destType means extension; unknown id dialed as-is; junk timeout → 30 s", async () => {
    const t = node("t", "transfer", { destId: "front-desk", timeout: "x" });
    const { result } = await runLoop(t, flowOf([t]), { caller: "101" });
    expect(result).toBe("left");
    expect(ari.endpointState).toHaveBeenCalledWith("front-desk");
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_TARGET", "front-desk");
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "MONOSIP_DIAL_TIMEOUT", "30");
  });
});

describe("queue VIP with explicit zero priority", () => {
  it("still gets priority 10", async () => {
    const q = node("q", "queue", { queueNumber: "600", vip: true, priority: "0" });
    await runLoop(q, flowOf([q]));
    expect(ari.setChannelVar).toHaveBeenCalledWith("ch-n", "QUEUE_PRIO", "10");
  });
});

describe("outbound stasis without args", () => {
  beforeEach(() => attachFlowRuntime());
  it("dials an empty number", async () => {
    await stasis({ application: "monosip-outbound", channel: { id: "ch-o", caller: { number: "101" } } });
    expect(ari.answer).toHaveBeenCalledWith("ch-o");
    expect(cdrStart).toHaveBeenCalledWith(expect.objectContaining({ callee: "", caller: "101" }));
  });
});
