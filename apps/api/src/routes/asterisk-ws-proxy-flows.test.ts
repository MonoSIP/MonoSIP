import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { EventEmitter } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { UPSTREAM_OPEN_TIMEOUT_MS, asteriskWsProxyRoutes, proxyStats } from "./asterisk-ws-proxy.js";

const savedAri = config.asterisk.ariUrl;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0).reverse()) await c();
  config.asterisk.ariUrl = savedAri;
});

/** Fake Asterisk /ws: echoes every frame back with its binary flag and records the path/protocol. */
async function fakeAsterisk() {
  const seen: { path?: string; protocol?: string; frames: Array<{ data: string; binary: boolean }> } = { frames: [] };
  const sockets: WebSocket[] = [];
  const wss = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    handleProtocols: (protocols) => (protocols.has("sip") ? "sip" : false),
  });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  wss.on("connection", (ws, req) => {
    sockets.push(ws);
    seen.path = req.url;
    seen.protocol = ws.protocol;
    ws.on("message", (d, isBinary) => {
      seen.frames.push({ data: String(d), binary: isBinary });
      ws.send(d, { binary: isBinary });
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        for (const ws of sockets) ws.terminate();
        wss.close(() => r());
      }),
  );
  const port = (wss.address() as AddressInfo).port;
  config.asterisk.ariUrl = `http://127.0.0.1:${port}/`;
  return { wss, seen, sockets, port };
}

/** TCP listener that accepts but never answers the WebSocket handshake. */
async function silentServer() {
  const conns: Socket[] = [];
  const srv: Server = createServer((c) => conns.push(c));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        for (const c of conns) c.destroy();
        srv.close(() => r());
      }),
  );
  config.asterisk.ariUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

async function startProxy(): Promise<number> {
  const app: FastifyInstance = Fastify({ logger: false });
  await app.register(websocket);
  await app.register(asteriskWsProxyRoutes);
  await app.listen({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => app.close());
  return (app.server.address() as AddressInfo).port;
}

type FakeClient = EventEmitter & {
  readyState: number;
  closes: Array<[number | undefined, string | undefined]>;
  sent: Array<{ data: unknown; binary: boolean }>;
  send: (d: unknown, o: { binary: boolean }) => void;
  close: (code?: number, reason?: string) => void;
};

function fakeClient(): FakeClient {
  const c = new EventEmitter() as FakeClient;
  c.readyState = WebSocket.OPEN;
  c.closes = [];
  c.sent = [];
  c.send = (data, o) => {
    c.sent.push({ data, binary: o.binary });
  };
  c.close = (code, reason) => {
    c.closes.push([code, reason]);
    c.readyState = WebSocket.CLOSED;
  };
  return c;
}

/** Runs the real route handler against a fake browser socket. */
async function drive(client: FakeClient, headers: Record<string, unknown> = { "sec-websocket-protocol": "sip" }) {
  const captured: Array<(c: unknown, r: unknown) => void> = [];
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  await asteriskWsProxyRoutes({
    get: (_p: unknown, _o: unknown, h: (c: unknown, r: unknown) => void) => captured.push(h),
    log,
  } as never);
  captured[0]!(client, { headers });
  return log;
}

describe("asterisk-ws proxy relay", () => {
  it("relays text and binary frames both ways on /ws with the sip subprotocol", async () => {
    const ast = await fakeAsterisk();
    const port = await startProxy();
    const before = { ...proxyStats };
    const client = new WebSocket(`ws://127.0.0.1:${port}/asterisk-ws`, "sip");
    cleanups.push(() => client.terminate());
    await new Promise<void>((r, j) => {
      client.once("open", () => r());
      client.once("error", j);
    });
    const got: Array<{ data: string; binary: boolean }> = [];
    client.on("message", (d, isBinary) => got.push({ data: String(d), binary: isBinary }));
    // Wait for the upstream leg so these frames go through the direct path.
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    await vi.waitFor(() => expect(proxyStats.upstreamOpened).toBe(before.upstreamOpened + 1));
    client.send("OPTIONS sip:x SIP/2.0");
    client.send(Buffer.from([1, 2, 3]), { binary: true });
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got).toEqual([
      { data: "OPTIONS sip:x SIP/2.0", binary: false },
      { data: "\u0001\u0002\u0003", binary: true },
    ]);
    expect(ast.seen.path).toBe("/ws");
    expect(ast.seen.protocol).toBe("sip");
    expect(proxyStats.clientFrames).toBe(before.clientFrames + 2);
    expect(proxyStats.upstreamFrames).toBe(before.upstreamFrames + 2);
    expect(proxyStats.active).toBe(before.active + 1);
    expect(proxyStats.opened).toBe(before.opened + 1);

    // Asterisk hanging up closes the browser leg too and releases the slot.
    const closed = new Promise<void>((r) => client.once("close", () => r()));
    ast.sockets[0]!.close();
    await closed;
    await vi.waitFor(() => expect(proxyStats.active).toBe(before.active));
  });

  it("closing the browser leg closes the upstream leg", async () => {
    const ast = await fakeAsterisk();
    const port = await startProxy();
    const client = new WebSocket(`ws://127.0.0.1:${port}/asterisk-ws`, "sip");
    await new Promise<void>((r) => client.once("open", () => r()));
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    const upClosed = new Promise<void>((r) => ast.sockets[0]!.once("close", () => r()));
    client.close();
    await upClosed;
  });
});

describe("asterisk-ws proxy handler (fake browser socket)", () => {
  it("forwards several subprotocols, and none when the header is absent", async () => {
    const ast = await fakeAsterisk();
    const c1 = fakeClient();
    await drive(c1, { "sec-websocket-protocol": ["sip, other", ""] });
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    expect(ast.seen.protocol).toBe("sip");
    c1.emit("close");

    const c2 = fakeClient();
    await drive(c2, {});
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(2));
    expect(ast.seen.protocol).toBe("");
    c2.emit("close");
  });

  it("buffers frames sent before upstream opens and flushes them in order", async () => {
    const ast = await fakeAsterisk();
    const c = fakeClient();
    const before = proxyStats.bufferedFrames;
    await drive(c);
    c.emit("message", Buffer.from("A"), false);
    c.emit("message", Buffer.from("B"), true);
    expect(proxyStats.bufferedFrames).toBe(before + 2);
    await vi.waitFor(() => expect(ast.seen.frames).toHaveLength(2));
    expect(ast.seen.frames).toEqual([
      { data: "A", binary: false },
      { data: "B", binary: true },
    ]);
    await vi.waitFor(() => expect(c.sent).toHaveLength(2));
    c.emit("close");
  });

  it("drops upstream frames once the browser socket is no longer open", async () => {
    const ast = await fakeAsterisk();
    const c = fakeClient();
    await drive(c);
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    c.readyState = WebSocket.CLOSING;
    const before = proxyStats.upstreamFrames;
    ast.sockets[0]!.send("late");
    await vi.waitFor(() => expect(proxyStats.upstreamFrames).toBe(before + 1));
    expect(c.sent).toEqual([]);
    c.emit("close");
  });

  it("ignores browser frames after the upstream leg has closed", async () => {
    const ast = await fakeAsterisk();
    const c = fakeClient();
    await drive(c);
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    ast.sockets[0]!.close();
    await vi.waitFor(() => expect(c.closes.length).toBeGreaterThan(0));
    const frames = ast.seen.frames.length;
    c.emit("message", Buffer.from("after"), false);
    await new Promise((r) => setTimeout(r, 20));
    expect(ast.seen.frames).toHaveLength(frames);
  });

  it("a browser send failure tears both legs down", async () => {
    const ast = await fakeAsterisk();
    const c = fakeClient();
    c.send = () => {
      throw new Error("EPIPE");
    };
    await drive(c);
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    const upClosed = new Promise<void>((r) => ast.sockets[0]!.once("close", () => r()));
    ast.sockets[0]!.send("hello");
    await upClosed;
    expect(c.closes).toHaveLength(1);
  });

  it("an upstream send failure (direct or while flushing) tears both legs down", async () => {
    const ast = await fakeAsterisk();
    const realSend = WebSocket.prototype.send;
    // Only the proxy's upstream socket (a client socket with a URL) fails.
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...args: unknown[]) {
      if (this.url) throw new Error("upstream send failed");
      return (realSend as (...a: unknown[]) => void).apply(this, args);
    });

    const flushing = fakeClient();
    await drive(flushing);
    flushing.emit("message", Buffer.from("early"), false);
    await vi.waitFor(() => expect(flushing.closes).toHaveLength(1));

    const direct = fakeClient();
    await drive(direct);
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 20));
    direct.emit("message", Buffer.from("now"), false);
    await vi.waitFor(() => expect(direct.closes).toHaveLength(1));
  });

  it("a browser socket error tears both legs down", async () => {
    const ast = await fakeAsterisk();
    const c = fakeClient();
    await drive(c);
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    const upClosed = new Promise<void>((r) => ast.sockets[0]!.once("close", () => r()));
    c.emit("error", new Error("reset"));
    await upClosed;
  });

  it("an unreachable Asterisk closes the browser leg with 1011 and records the error", async () => {
    // Bind then free a port so nothing is listening on it.
    const tmp = createServer();
    await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", () => r()));
    const port = (tmp.address() as AddressInfo).port;
    await new Promise<void>((r) => tmp.close(() => r()));
    config.asterisk.ariUrl = `http://127.0.0.1:${port}`;
    const before = proxyStats.upstreamErrors;
    const activeBefore = proxyStats.active;
    const c = fakeClient();
    const log = await drive(c);
    await vi.waitFor(() => expect(c.closes).toEqual([[1011, "upstream error"]]));
    expect(proxyStats.upstreamErrors).toBe(before + 1);
    expect(proxyStats.lastUpstreamError).toMatch(/ECONNREFUSED/);
    expect(log.warn).toHaveBeenCalled();
    expect(proxyStats.active).toBe(activeBefore);
  });

  it("a browser that leaves before the upstream opens is not counted as an upstream error", async () => {
    await silentServer();
    const before = proxyStats.upstreamErrors;
    const c = fakeClient();
    const log = await drive(c);
    c.emit("close");
    await new Promise((r) => setTimeout(r, 30));
    expect(proxyStats.upstreamErrors).toBe(before);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("an invalid upstream URL fails fast with 1011 (close errors are swallowed)", async () => {
    config.asterisk.ariUrl = "not a url";
    const activeBefore = proxyStats.active;
    const c = fakeClient();
    const log = await drive(c);
    expect(c.closes).toEqual([[1011, "upstream unavailable"]]);
    expect(log.error).toHaveBeenCalled();
    expect(proxyStats.active).toBe(activeBefore);

    const c2 = fakeClient();
    c2.close = () => {
      throw new Error("gone");
    };
    await expect(drive(c2)).resolves.toBeDefined();
    expect(proxyStats.active).toBe(activeBefore);
  });

  it("gives up after the open timeout when Asterisk never completes the handshake", async () => {
    await silentServer();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const before = proxyStats.upstreamTimeouts;
    const c = fakeClient();
    // close() throwing on the browser leg must not stop the upstream cleanup.
    c.close = (code, reason) => {
      c.closes.push([code, reason]);
      throw new Error("already gone");
    };
    const log = await drive(c);
    vi.advanceTimersByTime(UPSTREAM_OPEN_TIMEOUT_MS - 1);
    expect(c.closes).toEqual([]);
    proxyStats.lastUpstreamError = "earlier real error";
    const errorsBefore = proxyStats.upstreamErrors;
    vi.advanceTimersByTime(1);
    expect(c.closes[0]).toEqual([1011, "upstream timeout"]);
    expect(proxyStats.upstreamTimeouts).toBe(before + 1);
    expect(log.warn).toHaveBeenCalledWith("asterisk-ws upstream open timed out");
    // Regression: aborting the pending handshake emitted an "error" that was
    // counted as an upstream failure and replaced the real last error.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(proxyStats.upstreamErrors).toBe(errorsBefore);
    expect(proxyStats.lastUpstreamError).toBe("earlier real error");
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("the open timer is a no-op if the upstream is already open", async () => {
    await fakeAsterisk();
    const c = fakeClient();
    let fire: (() => void) | undefined;
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === UPSTREAM_OPEN_TIMEOUT_MS) {
        fire = fn;
        return 0 as never;
      }
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    const before = proxyStats.upstreamTimeouts;
    await drive(c);
    vi.mocked(globalThis.setTimeout).mockRestore();
    await vi.waitFor(() => expect(c.sent.length + 1).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 50));
    fire!();
    expect(proxyStats.upstreamTimeouts).toBe(before);
    expect(c.closes).toEqual([]);
    c.emit("close");
  });

  it("an upstream close() that throws during teardown is swallowed", async () => {
    const ast = await fakeAsterisk();
    const c = fakeClient();
    await drive(c);
    await vi.waitFor(() => expect(ast.sockets).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    vi.spyOn(WebSocket.prototype, "close").mockImplementation(function (this: WebSocket) {
      if (this.url) throw new Error("close failed");
    });
    expect(() => c.emit("close")).not.toThrow();
  });
});
