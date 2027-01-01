import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { ari } from "../asterisk/ari.js";
import { liveEvents } from "../lib/live-events.js";

// Boundaries: the session lookup, the DB snapshot read, and AMI.
vi.mock("../lib/auth.js", () => ({
  getSessionToken: () => "tok",
  resolveActor: vi.fn(),
}));

const dbState: { trunks: unknown[]; queues: unknown[]; fail: boolean } = { trunks: [], queues: [], fail: false };
vi.mock("../db/schema.js", () => ({ trunks: { t: "trunks" }, queues: { t: "queues" } }));
vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: async (table: { t: string }) => {
        if (dbState.fail) throw new Error("db down");
        return table.t === "trunks" ? dbState.trunks : dbState.queues;
      },
    }),
  },
}));
vi.mock("../lib/ami.js", () => ({
  fetchTrunkEndpointStatus: vi.fn(async () => ({ status: "registered" })),
  fetchQueueWaiting: vi.fn(async () => 3),
}));

const { resolveActor } = await import("../lib/auth.js");
const { fetchTrunkEndpointStatus } = await import("../lib/ami.js");
const { closeSocketsForSession, wsRoutes } = await import("./ws.js");

type Msg = { type: string; payload: unknown; at: string };
type FakeSocket = EventEmitter & { sent: Msg[]; closed: number; send: (s: string) => void; close: () => void };

function fakeSocket(): FakeSocket {
  const s = new EventEmitter() as FakeSocket;
  s.sent = [];
  s.closed = 0;
  s.send = (raw: string) => {
    s.sent.push(JSON.parse(raw) as Msg);
  };
  s.close = () => {
    s.closed++;
  };
  return s;
}

/** Captures the real /ws handler so a test can drive it with a fake socket. */
async function handler(): Promise<(socket: unknown, req: unknown) => void> {
  const captured: Array<(socket: unknown, req: unknown) => void> = [];
  await wsRoutes({
    get: (_p: unknown, _o: unknown, h: (socket: unknown, req: unknown) => void) => captured.push(h),
  } as never);
  return captured[0]!;
}

async function connect(actor: unknown) {
  vi.mocked(resolveActor).mockResolvedValue(actor as never);
  const socket = fakeSocket();
  (await handler())(socket, { headers: {}, cookies: {} });
  await vi.waitFor(() => expect(socket.sent.length + socket.closed).toBeGreaterThan(0));
  return socket;
}

const types = (s: FakeSocket) => s.sent.map((m) => m.type);
const flush = () => new Promise((r) => setImmediate(r));

const ADMIN = { type: "admin", id: "a1", email: "a@x" };
const EXT = { type: "extension", id: "e1", number: "101", name: "Desk" };

beforeEach(() => {
  dbState.trunks = [];
  dbState.queues = [];
  dbState.fail = false;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("/ws admin session", () => {
  it("greets, forwards admin-only events, and suppresses portal events", async () => {
    const s = await connect(ADMIN);
    expect(s.sent[0]).toMatchObject({ type: "hello", payload: { role: "admin" } });
    expect(typeof s.sent[0].at).toBe("string");
    s.sent.length = 0;

    ari.emit("calls", [{ id: "c1" }]);
    ari.emit("extension.state", { number: "101", state: "busy" });
    ari.emit("trunk.state", { id: "t1" });
    ari.emit("queue.update", { number: "600" });
    ari.emit("alert", { level: "warn" });
    liveEvents.emit("voicemail.new", { extension: "101" });
    liveEvents.emit("missed.new", { target: "101" });

    expect(s.sent.map((m) => [m.type, m.payload])).toEqual([
      ["call.update", [{ id: "c1" }]],
      ["extension.state", { number: "101", state: "busy" }],
      ["trunk.state", { id: "t1" }],
      ["queue.update", { number: "600" }],
      ["alert", { level: "warn" }],
    ]);
    s.emit("close");
  });

  it("pushes a trunk/queue live snapshot on connect and every 20s; pings every 15s", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    dbState.trunks = Array.from({ length: 10 }, (_, i) => ({ id: `abcdef12-${i}`, name: `T${i}` }));
    dbState.queues = Array.from({ length: 13 }, (_, i) => ({ number: `6${i}`, name: `Q${i}` }));
    const s = await connect(ADMIN);
    await vi.waitFor(() => expect(types(s).filter((t) => t === "queue.update")).toHaveLength(12));
    // Capped: 8 trunks, 12 queues.
    expect(types(s).filter((t) => t === "trunk.state")).toHaveLength(8);
    expect(s.sent.find((m) => m.type === "trunk.state")?.payload).toEqual({
      id: "abcdef12-0",
      name: "T0",
      status: "registered",
    });
    expect(fetchTrunkEndpointStatus).toHaveBeenCalledWith("trunk_abcdef12");
    expect(s.sent.find((m) => m.type === "queue.update")?.payload).toEqual({ number: "60", name: "Q0", waiting: 3 });

    s.sent.length = 0;
    vi.advanceTimersByTime(15_000);
    expect(types(s)).toEqual(["ping"]);
    vi.advanceTimersByTime(5_000);
    await vi.waitFor(() => expect(types(s).filter((t) => t === "trunk.state")).toHaveLength(8));

    s.emit("close");
    s.sent.length = 0;
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(s.sent).toEqual([]);
  });

  it("a snapshot still in flight when the socket closes sends nothing", async () => {
    let release!: () => void;
    vi.mocked(fetchTrunkEndpointStatus).mockImplementationOnce(
      () => new Promise((r) => (release = () => r({ status: "unreachable" } as never))),
    );
    dbState.trunks = [{ id: "deadbeef-1", name: "T" }];
    const s = await connect(ADMIN);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    s.emit("close");
    s.sent.length = 0;
    release();
    await flush();
    expect(s.sent).toEqual([]);
  });

  it("a failing snapshot read is swallowed and the session stays up", async () => {
    dbState.fail = true;
    const s = await connect(ADMIN);
    await flush();
    expect(types(s)).toEqual(["hello"]);
    ari.emit("alert", { x: 1 });
    expect(types(s)).toEqual(["hello", "alert"]);
    s.emit("close");
  });
});

describe("/ws extension session", () => {
  it("gets presence + own voicemail/missed events only", async () => {
    const s = await connect(EXT);
    expect(s.sent[0]).toMatchObject({ type: "hello", payload: { role: "extension" } });
    s.sent.length = 0;

    ari.emit("calls", []);
    ari.emit("trunk.state", {});
    ari.emit("queue.update", {});
    ari.emit("alert", {});
    ari.emit("extension.state", { number: "102" });
    liveEvents.emit("voicemail.new", { extension: "102" });
    liveEvents.emit("voicemail.new", { extension: "101", id: "v1" });
    liveEvents.emit("missed.new", { target: "999" });
    liveEvents.emit("missed.new", { target: "101", id: "m1" });

    expect(s.sent.map((m) => [m.type, m.payload])).toEqual([
      ["extension.state", { number: "102" }],
      ["presence.update", { number: "102" }],
      ["voicemail.new", { extension: "101", id: "v1" }],
      ["missed.new", { target: "101", id: "m1" }],
    ]);
    s.emit("close");
  });

  it("an actor without a number never matches voicemail/missed events", async () => {
    const s = await connect({ type: "extension", id: "e2", name: "x" });
    s.sent.length = 0;
    liveEvents.emit("voicemail.new", { extension: undefined });
    liveEvents.emit("missed.new", { target: undefined });
    expect(s.sent).toEqual([]);
    s.emit("close");
  });

  it("stops sending after close and removes every listener", async () => {
    const before = ari.listenerCount("calls") + liveEvents.listenerCount("missed.new");
    const s = await connect(EXT);
    expect(ari.listenerCount("calls") + liveEvents.listenerCount("missed.new")).toBe(before + 2);
    s.emit("close");
    expect(ari.listenerCount("calls") + liveEvents.listenerCount("missed.new")).toBe(before);
    s.sent.length = 0;
    liveEvents.emit("missed.new", { target: "101" });
    expect(s.sent).toEqual([]);
  });

  it("a socket whose send throws does not break event fan-out", async () => {
    const s = await connect(EXT);
    s.send = () => {
      throw new Error("EPIPE");
    };
    expect(() => ari.emit("extension.state", { n: 1 })).not.toThrow();
    s.emit("close");
  });
});

describe("/ws auth failures", () => {
  it("rejects an unauthenticated socket with an error frame and closes it", async () => {
    const s = await connect(null);
    expect(types(s)).toEqual(["error"]);
    expect(s.sent[0].payload).toEqual({ message: "Unauthorized" });
    expect(s.closed).toBe(1);
  });

  it("a failing session lookup closes the socket instead of crashing the process", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(resolveActor).mockRejectedValue(new Error("db unreachable"));
    const s = fakeSocket();
    (await handler())(s, { headers: {} });
    await vi.waitFor(() => expect(s.closed).toBe(1));
    expect(warn).toHaveBeenCalledWith("[ws] handler failed:", "db unreachable");
    expect(s.sent).toEqual([]);
  });

  it("tolerates close() throwing on an already-dead socket", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(resolveActor).mockRejectedValue(new Error("boom"));
    const s = fakeSocket();
    s.close = () => {
      throw new Error("already closed");
    };
    (await handler())(s, { headers: {} });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  });
});

describe("/ws session end", () => {
  const sessionListeners = () => ari.listenerCount("calls") + liveEvents.listenerCount("missed.new");

  it("closes the socket at the next re-check once the session is gone, and sends it nothing more", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const before = sessionListeners();
    const s = await connect(EXT);
    s.sent.length = 0;

    // Still valid at the first re-check: nothing happens.
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(s.closed).toBe(0);

    // Logged out (or expired) before the second one.
    vi.mocked(resolveActor).mockResolvedValue(null as never);
    vi.advanceTimersByTime(10_000);
    await flush();
    // (One keep-alive ping went out at 15 s, while the session was still live.)
    expect(s.sent.map((m) => [m.type, m.payload])).toEqual([
      ["ping", {}],
      ["error", { message: "Session ended" }],
    ]);
    expect(s.closed).toBe(1);
    expect(sessionListeners()).toBe(before);

    s.sent.length = 0;
    liveEvents.emit("missed.new", { target: "101" });
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(s.sent).toEqual([]);
    expect(s.closed).toBe(1);
  });

  it("keeps the socket when the re-check itself fails", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await connect(EXT);
    vi.mocked(resolveActor).mockRejectedValue(new Error("db down"));
    vi.advanceTimersByTime(10_000);
    await flush();
    expect(s.closed).toBe(0);
    liveEvents.emit("missed.new", { target: "101" });
    expect(types(s)).toContain("missed.new");
    s.emit("close");
  });

  it("a re-check that answers after the socket closed does nothing", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const s = await connect(EXT);
    let answer!: (actor: null) => void;
    vi.mocked(resolveActor).mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    vi.advanceTimersByTime(10_000);
    s.emit("close");
    s.sent.length = 0;
    answer(null);
    await flush();
    expect(s.sent).toEqual([]);
    expect(s.closed).toBe(0);
  });

  it("closeSocketsForSession drops every socket of that session at once", async () => {
    const before = sessionListeners();
    const a = await connect(EXT);
    const b = await connect(EXT);
    expect(closeSocketsForSession("another-session")).toBe(0);
    expect(a.closed + b.closed).toBe(0);

    expect(closeSocketsForSession("tok")).toBe(2);
    for (const s of [a, b]) {
      expect(s.sent.at(-1)).toMatchObject({ type: "error", payload: { message: "Session ended" } });
      expect(s.closed).toBe(1);
    }
    expect(sessionListeners()).toBe(before);
    expect(closeSocketsForSession("tok")).toBe(0);
  });

  it("a socket that closed on its own is no longer tracked", async () => {
    const a = await connect(EXT);
    const b = await connect(EXT);
    a.emit("close");
    expect(closeSocketsForSession("tok")).toBe(1);
    expect(a.closed).toBe(0);
    expect(b.closed).toBe(1);
  });
});
