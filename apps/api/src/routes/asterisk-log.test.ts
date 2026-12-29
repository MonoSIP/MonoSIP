import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Live Asterisk log SSE stream (routes/asterisk-log.ts): admin gate, tail +
 * follow, the "missing" poll until a log appears, and the error paths.
 *
 * Real HTTP (the route hijacks the socket, so inject cannot be used), real
 * files; only setInterval is faked so the 1 s poll and 15 s heartbeat can be
 * stepped deterministically while file I/O stays real.
 */

const h = vi.hoisted(() => ({ tailOverride: [] as Array<"null" | "throw"> }));

vi.mock("../lib/auth.js", () => ({
  requireAdmin: vi.fn(async (req: { headers: Record<string, string> }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (req.headers.authorization !== "Bearer admin") {
      reply.code(401).send({ error: "Unauthorized" });
      return null;
    }
    return { type: "admin", id: "a1", email: "a@test.local" };
  }),
}));

vi.mock("../lib/log-tail.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/log-tail.js")>();
  return {
    ...orig,
    readTail: vi.fn(async (...args: Parameters<typeof orig.readTail>) => {
      const next = h.tailOverride.shift();
      if (next === "null") return null;
      if (next === "throw") throw new Error("EACCES");
      return orig.readTail(...args);
    }),
  };
});

let dir: string;
let app: FastifyInstance | undefined;
const clients: http.ClientRequest[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "astlog-"));
  h.tailOverride.length = 0;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.destroy();
  await app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(dir, { recursive: true, force: true });
});

async function start(logFile: string | undefined): Promise<number> {
  // An empty value means "not set" to the module (it tests truthiness).
  vi.stubEnv("ASTERISK_LOG_FILE", logFile ?? "");
  vi.resetModules();
  const { asteriskLogRoutes } = await import("./asterisk-log.js");
  app = Fastify({ logger: false });
  asteriskLogRoutes(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  return (app.server.address() as AddressInfo).port;
}

type Stream = { status: number; text: () => string; close: () => void; ended: () => boolean };

function open(port: number, token = "admin"): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: "/api/v1/admin/reports/asterisk-log",
        headers: { authorization: `Bearer ${token}` },
      },
      (res) => {
        let buf = "";
        let ended = false;
        res.setEncoding("utf8");
        res.on("data", (d: string) => {
          buf += d;
        });
        res.on("end", () => {
          ended = true;
        });
        res.on("error", () => undefined);
        resolve({
          status: res.statusCode ?? 0,
          text: () => buf,
          close: () => req.destroy(),
          ended: () => ended,
        });
      },
    );
    req.on("error", reject);
    clients.push(req);
  });
}

async function until(fn: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for stream content");
    await new Promise((r) => setTimeout(r, 15));
  }
}

const count = (text: string, needle: string) => text.split(needle).length - 1;
const META_OPEN = 'event: meta\ndata: {"state":"open"}';
const META_MISSING = 'event: meta\ndata: {"state":"missing"}';

describe("GET /api/v1/admin/reports/asterisk-log", () => {
  it("401s a caller without an admin session", async () => {
    const port = await start(path.join(dir, "full"));
    const s = await open(port, "nobody");
    expect(s.status).toBe(401);
    await until(() => s.text().includes("Unauthorized"));
  });

  it("streams the tail, then appended lines, and pings to keep proxies open", async () => {
    const file = path.join(dir, "full");
    writeFileSync(
      file,
      "\x1b[1;32mfirst line\x1b[0m\r\nRemote UNIX connection noise\nsecond line\n",
    );
    const port = await start(file);
    const s = await open(port);
    expect(s.status).toBe(200);
    await until(() => s.text().includes("data: second line"));
    const t = s.text();
    expect(t.startsWith(":")).toBe(true); // padding comment that forces a flush
    expect(t).toContain(META_OPEN);
    expect(t).toContain("event: line\ndata: first line\n\n");
    expect(t).not.toContain("Remote UNIX connection");

    appendFileSync(file, "third ");
    appendFileSync(file, "line\r\n");
    await until(() => s.text().includes("data: third line"), 5000);

    vi.advanceTimersByTime(15_000);
    await until(() => s.text().includes(": ping"));
    s.close();
  });

  it("reports a missing log, keeps polling, and opens the log once it appears", async () => {
    const file = path.join(dir, "late.log");
    const port = await start(file);
    const s = await open(port);
    await until(() => s.text().includes(META_MISSING));

    vi.advanceTimersByTime(1000); // still absent
    await new Promise((r) => setTimeout(r, 50));
    expect(s.text()).not.toContain(META_OPEN);

    writeFileSync(file, "booted\n");
    // Two ticks back to back: only one follower may start.
    vi.advanceTimersByTime(2000);
    await until(() => s.text().includes("data: booted"));
    await new Promise((r) => setTimeout(r, 100));
    expect(count(s.text(), "data: booted")).toBe(1);
    expect(count(s.text(), META_OPEN)).toBe(1);

    appendFileSync(file, "next\n");
    await until(() => s.text().includes("data: next"), 5000);
    expect(count(s.text(), "data: next")).toBe(1);
  });

  it("an empty touched log counts as missing", async () => {
    const file = path.join(dir, "full");
    writeFileSync(file, "");
    const port = await start(file);
    const s = await open(port);
    await until(() => s.text().includes(META_MISSING));
  });

  it("falls back to waiting when the log vanishes between pick and read", async () => {
    const file = path.join(dir, "full");
    writeFileSync(file, "hello\n");
    h.tailOverride.push("null");
    const port = await start(file);
    const s = await open(port);
    await until(() => s.text().includes(META_MISSING));
    vi.advanceTimersByTime(1000);
    await until(() => s.text().includes("data: hello"));
  });

  it("reports missing when the log cannot be read at all", async () => {
    const file = path.join(dir, "full");
    writeFileSync(file, "secret\n");
    h.tailOverride.push("throw");
    const port = await start(file);
    const s = await open(port);
    await until(() => s.text().includes(META_MISSING));
    expect(s.text()).not.toContain("secret");
  });

  it("an unreadable log found by the poll is reported, not an unhandled rejection", async () => {
    const file = path.join(dir, "late.log");
    const port = await start(file);
    const s = await open(port);
    await until(() => s.text().includes(META_MISSING));
    writeFileSync(file, "x\n");
    h.tailOverride.push("throw");
    vi.advanceTimersByTime(1000);
    await until(() => count(s.text(), META_MISSING) === 2);
  });

  it("stops polling once the client goes away", async () => {
    const file = path.join(dir, "late.log");
    const port = await start(file);
    const s = await open(port);
    await until(() => s.text().includes(META_MISSING));
    s.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the stock Asterisk log locations when no override is set", async () => {
    const port = await start(undefined);
    const s = await open(port);
    // CI/dev hosts have no /var/log/asterisk, so this reports missing.
    await until(() => s.text().includes('"state"'));
    s.close();
  });
});

describe("chmod-protected log (real permission error)", () => {
  it("is reported as missing", async () => {
    if (process.getuid?.() === 0) return; // root ignores file modes
    const file = path.join(dir, "full");
    writeFileSync(file, "locked\n");
    chmodSync(file, 0o000);
    const port = await start(file);
    const s = await open(port);
    await until(() => s.text().includes(META_MISSING));
    chmodSync(file, 0o600);
  });
});
