import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  config: { asterisk: { configDir: "" } },
  row: undefined as { data: unknown } | undefined,
  dbFail: false,
}));
vi.mock("../config.js", () => ({ config: h.config }));
vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => {
          if (h.dbFail) throw new Error("db down");
          return h.row ? [h.row] : [];
        },
      }),
    }),
  },
}));

const st = await import("./system-time.js");

const NTP_EPOCH = 2208988800;
function ntpTs(ms: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt32BE(Math.floor(ms / 1000) + NTP_EPOCH, 0);
  b.writeUInt32BE(Math.floor(((ms % 1000) / 1000) * 2 ** 32), 4);
  return b;
}

/** Fake NTP server answering with its clock shifted by `skewMs`, or a custom reply. */
let sockets: dgram.Socket[] = [];
async function ntpServer(opts: { skewMs?: number; reply?: (req: Buffer) => Buffer | null }): Promise<string> {
  const s = dgram.createSocket("udp4");
  s.on("message", (req, rinfo) => {
    let out: Buffer | null;
    if (opts.reply) out = opts.reply(req);
    else {
      out = Buffer.alloc(48);
      out[0] = 0x24; // LI 0, v4, mode 4 (server)
      const now = Date.now() + (opts.skewMs ?? 0);
      ntpTs(now).copy(out, 32);
      ntpTs(now).copy(out, 40);
    }
    if (out) s.send(out, rinfo.port, rinfo.address);
  });
  await new Promise<void>((r) => s.bind(0, "127.0.0.1", () => r()));
  sockets.push(s);
  return `127.0.0.1:${(s.address() as AddressInfo).port}`;
}

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "monosip-time-"));
  h.config.asterisk.configDir = dir;
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  for (const s of sockets) s.close();
  sockets = [];
  h.row = undefined;
  h.dbFail = false;
  vi.restoreAllMocks();
});

describe("time zone", () => {
  const savedTz = process.env.TZ;
  afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("applies a valid zone to the process and ignores unknown or empty ones", () => {
    expect(st.applyTimezone("Europe/Berlin")).toBe("Europe/Berlin");
    expect(process.env.TZ).toBe("Europe/Berlin");
    expect(st.systemTimezone()).toBe("Europe/Berlin");
    expect(st.applyTimezone("Mars/Olympus")).toBe("Europe/Berlin");
    expect(st.applyTimezone("  ")).toBe("Europe/Berlin");
    expect(st.applyTimezone(null)).toBe("Europe/Berlin");
    expect(st.applyTimezone(" UTC ")).toBe("UTC");
  });

  it("loads the zone from Settings, keeps the current one when Settings fail", async () => {
    h.row = { data: { timezone: "Asia/Tokyo" } };
    expect(await st.loadSystemTimezone()).toBe("Asia/Tokyo");
    h.row = undefined;
    expect(await st.loadSystemTimezone()).toBe(st.DEFAULT_TIMEZONE);
    h.dbFail = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await st.loadSystemTimezone()).toBe(st.DEFAULT_TIMEZONE);
    expect(warn).toHaveBeenCalled();
  });

  it("writes the zone file for Asterisk; a write failure only warns", async () => {
    await st.writeAsteriskTimezoneFile("Europe/Istanbul");
    expect(await readFile(path.join(dir, "timezone"), "utf8")).toBe("Europe/Istanbul\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.config.asterisk.configDir = path.join(dir, "missing", "dir");
    await expect(st.writeAsteriskTimezoneFile("UTC")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[time] timezone file", expect.stringContaining("ENOENT"));
    h.config.asterisk.configDir = dir;
  });

  it("labels UTC offsets", () => {
    expect(st.utcOffsetLabel("Asia/Kolkata", new Date("2026-01-01T00:00:00Z"))).toBe("+05:30");
    expect(st.utcOffsetLabel("America/New_York", new Date("2026-01-15T00:00:00Z"))).toBe("-05:00");
    expect(st.utcOffsetLabel("UTC")).toBe("+00:00");
  });
});

describe("SNTP", () => {
  it("sntpOffset follows RFC 4330", () => {
    // Server is 1000 ms behind, 20 ms each way.
    expect(st.sntpOffset(10_000, 9_020, 9_030, 10_050)).toEqual({ offsetMs: 1000, roundTripMs: 40 });
  });

  it("querySntp sends a v4 client request and measures the server offset", async () => {
    let req: Buffer | null = null;
    const server = await ntpServer({
      reply: (r) => {
        req = r;
        const out = Buffer.alloc(48);
        out[0] = 0x24;
        const now = Date.now() - 5000;
        ntpTs(now).copy(out, 32);
        ntpTs(now).copy(out, 40);
        return out;
      },
    });
    const r = await st.querySntp(`ntp://${server}`);
    expect(req!.length).toBe(48);
    expect(req![0]).toBe(0x23);
    expect(Math.abs(r.offsetMs - 5000)).toBeLessThan(500);
    expect(r.roundTripMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects short or non-server replies, silence and unresolvable hosts", async () => {
    const short = await ntpServer({ reply: () => Buffer.alloc(20) });
    await expect(st.querySntp(short)).rejects.toThrow(`bad NTP reply from ${short}`);
    const client = await ntpServer({ reply: () => Buffer.alloc(48, 0x23) });
    await expect(st.querySntp(client)).rejects.toThrow("bad NTP reply");
    const silent = await ntpServer({ reply: () => null });
    await expect(st.querySntp(silent, 150)).rejects.toThrow(`no answer from ${silent}`);
    await expect(st.querySntp("host.invalid", 3000)).rejects.toThrow();
  });

  it("a port dgram refuses fails at once instead of waiting for the timeout", async () => {
    const t = Date.now();
    await expect(st.querySntp("127.0.0.1:70000", 5000)).rejects.toThrow(/Port/);
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("a socket error rejects once; a late reply after settling is ignored", async () => {
    const real = dgram.createSocket;
    let sock: dgram.Socket | null = null;
    vi.spyOn(dgram, "createSocket").mockImplementation(((type: dgram.SocketType) => {
      sock = real(type);
      return sock;
    }) as typeof dgram.createSocket);
    const silent = await ntpServer({ reply: () => null });
    const p = st.querySntp(silent, 2000);
    sock!.emit("error", new Error("EHOSTUNREACH"));
    await expect(p).rejects.toThrow("EHOSTUNREACH");
    expect(() => sock!.emit("message", Buffer.alloc(48))).not.toThrow();
  });
});

describe("utcOffsetLabel", () => {
  it("an ICU that prints a zero offset as bare \"GMT\" still reads +00:00", () => {
    // CLDR's gmtZeroFormat: some ICU builds render UTC's longOffset as "GMT".
    vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockReturnValue([
      { type: "timeZoneName", value: "GMT" },
    ]);
    expect(st.utcOffsetLabel("UTC")).toBe("+00:00");
    vi.mocked(Intl.DateTimeFormat.prototype.formatToParts).mockReturnValue([]);
    expect(st.utcOffsetLabel("UTC")).toBe("+00:00");
  });
});

describe("checkClock", () => {
  it("no Settings row means the default NTP servers are queried", async () => {
    const { SettingsSchema } = await import("@monosip/shared");
    const defaults = SettingsSchema.parse({}).ntpServers;
    // Offline fake socket: every send fails at once, so no real NTP traffic.
    const hosts: string[] = [];
    vi.spyOn(dgram, "createSocket").mockImplementation((() => {
      const s = new EventEmitter() as EventEmitter & { send: unknown; close: () => void };
      s.send = (_b: Buffer, _p: number, host: string, cb: (e: Error) => void) => {
        hosts.push(host);
        cb(new Error("ENETUNREACH"));
      };
      s.close = () => undefined;
      return s;
    }) as unknown as typeof dgram.createSocket);
    h.row = undefined;
    const r = await st.checkClock();
    expect(hosts).toEqual(defaults.map((d) => d.replace(/^ntp:\/\//i, "").split(":")[0]));
    expect(r).toMatchObject({ ok: false, server: null, error: "ENETUNREACH" });
  });

  it("no servers (NTP off or Settings unreadable) is ok with nothing measured", async () => {
    h.row = { data: { ntpEnabled: false, ntpServers: ["x"] } };
    const off = await st.checkClock();
    expect(off).toMatchObject({ ok: true, server: null, offsetMs: null, error: null });
    h.dbFail = true;
    expect((await st.checkClock()).ok).toBe(true);
    expect(st.lastClockCheck()).toMatchObject({ ok: true, server: null });
  });

  it("uses Settings servers when enabled; drift above the limit is not ok", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ahead = await ntpServer({ skewMs: -10_000 });
    h.row = { data: { ntpEnabled: true, ntpServers: [ahead] } };
    const r = await st.checkClock();
    expect(r.server).toBe(ahead);
    expect(r.ok).toBe(false);
    expect(r.offsetMs!).toBeGreaterThan(st.MAX_DRIFT_MS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fix NTP on the host"));
  });

  it("tries servers in order and reports the first that answers", async () => {
    const bad = await ntpServer({ reply: () => Buffer.alloc(10) });
    const good = await ntpServer({ skewMs: 0 });
    const r = await st.checkClock([bad, good]);
    expect(r).toMatchObject({ ok: true, server: good, error: null });
    expect(Math.abs(r.offsetMs!)).toBeLessThan(st.MAX_DRIFT_MS);
    expect(st.lastClockCheck()).toBe(r);
  });

  it("all servers failing is not ok and carries the last error", async () => {
    const bad = await ntpServer({ reply: () => Buffer.alloc(10) });
    const r = await st.checkClock([bad]);
    expect(r).toMatchObject({ ok: false, server: null, offsetMs: null });
    expect(r.error).toContain("bad NTP reply");
  });
});
