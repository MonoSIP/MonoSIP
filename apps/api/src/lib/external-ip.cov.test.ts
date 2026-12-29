import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  rows: [] as Array<{ data: unknown }>,
  selectError: null as Error | null,
  stun: vi.fn(),
  dns: vi.fn(),
}));

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        limit: async () => {
          if (h.selectError) throw h.selectError;
          return h.rows;
        },
      }),
    }),
  },
}));

vi.mock("./stun-discover.js", async (importActual) => ({
  ...(await importActual<typeof import("./stun-discover.js")>()),
  discoverPublicIpv4ViaStun: h.stun,
}));

vi.mock("node:dns/promises", () => ({ lookup: h.dns }));

import { config } from "../config.js";
import {
  clearExternalIpCache,
  loadStunSettings,
  resolveExternalIp,
  resolveExternalIpDetailed,
} from "./external-ip.js";
import { DEFAULT_STUN_SERVERS } from "./stun-discover.js";

const saved = { externalIp: config.externalIp, publicHost: config.publicHost };

beforeEach(() => {
  clearExternalIpCache();
  h.rows = [];
  h.selectError = null;
  h.stun.mockReset();
  h.stun.mockResolvedValue(null);
  h.dns.mockReset();
  h.dns.mockRejectedValue(new Error("ENOTFOUND"));
  config.externalIp = "";
  config.publicHost = "localhost";
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  config.externalIp = saved.externalIp;
  config.publicHost = saved.publicHost;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("loadStunSettings", () => {
  it("uses defaults when there is no settings row", async () => {
    expect(await loadStunSettings()).toEqual({ enabled: true, servers: [...DEFAULT_STUN_SERVERS] });
  });

  it("reads stunEnabled=false and the configured servers", async () => {
    h.rows = [{ data: { stunEnabled: false, stunServers: ["stun.example.net:3478"] } }];
    expect(await loadStunSettings()).toEqual({ enabled: false, servers: ["stun.example.net:3478"] });
  });

  it("falls back to enabled defaults when the DB read fails", async () => {
    h.selectError = new Error("db down");
    expect(await loadStunSettings()).toEqual({ enabled: true, servers: [...DEFAULT_STUN_SERVERS] });
  });
});

describe("resolveExternalIpDetailed", () => {
  it("prefers a public EXTERNAL_IP without asking STUN", async () => {
    config.externalIp = " 203.0.113.7 ";
    const r = await resolveExternalIpDetailed();
    expect(r).toMatchObject({ ip: "203.0.113.7", source: "env", stunEnabled: true });
    expect(h.stun).not.toHaveBeenCalled();
  });

  it("uses STUN when enabled and logs the discovered address", async () => {
    h.stun.mockResolvedValue("198.51.100.4");
    const r = await resolveExternalIpDetailed();
    expect(r).toMatchObject({ ip: "198.51.100.4", source: "stun" });
    expect(h.stun).toHaveBeenCalledWith([...DEFAULT_STUN_SERVERS]);
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining("198.51.100.4"));
  });

  it("falls back to DNS of PUBLIC_HOST when STUN finds nothing", async () => {
    config.publicHost = " pbx.example.com ";
    h.dns.mockResolvedValue({ address: "192.0.2.50", family: 4 });
    const r = await resolveExternalIpDetailed();
    expect(r).toMatchObject({ ip: "192.0.2.50", source: "dns" });
    expect(h.dns).toHaveBeenCalledWith("pbx.example.com", { family: 4 });
  });

  it("skips STUN when disabled", async () => {
    h.rows = [{ data: { stunEnabled: false } }];
    config.publicHost = "pbx.example.com";
    h.dns.mockResolvedValue({ address: "192.0.2.51", family: 4 });
    const r = await resolveExternalIpDetailed();
    expect(h.stun).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ip: "192.0.2.51", source: "dns", stunEnabled: false });
  });

  it("falls through when DNS returns no address", async () => {
    config.publicHost = "pbx.example.com";
    h.dns.mockResolvedValue({ address: "", family: 4 });
    const r = await resolveExternalIpDetailed();
    expect(r).toMatchObject({ ip: "", source: "none" });
  });

  it("falls through when DNS throws and uses a private EXTERNAL_IP last", async () => {
    config.publicHost = "pbx.example.com";
    config.externalIp = "10.0.0.5";
    const r = await resolveExternalIpDetailed();
    expect(h.dns).toHaveBeenCalled();
    expect(r).toMatchObject({ ip: "10.0.0.5", source: "env-private" });
  });

  it.each(["localhost", "127.0.0.1", ""])("never resolves the local host %j via DNS", async (host) => {
    config.publicHost = host;
    const r = await resolveExternalIpDetailed();
    expect(h.dns).not.toHaveBeenCalled();
    expect(r.source).toBe("none");
  });

  it("treats null env values as empty", async () => {
    (config as { externalIp: string | null }).externalIp = null;
    (config as { publicHost: string | null }).publicHost = null;
    const r = await resolveExternalIpDetailed();
    expect(r).toMatchObject({ ip: "", source: "none" });
  });

  it("caches the answer for five minutes; force bypasses the cache", async () => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z"), toFake: ["Date"] });
    h.stun.mockResolvedValueOnce("198.51.100.1").mockResolvedValueOnce("198.51.100.2");
    expect((await resolveExternalIpDetailed()).ip).toBe("198.51.100.1");
    expect((await resolveExternalIpDetailed()).ip).toBe("198.51.100.1");
    expect(h.stun).toHaveBeenCalledTimes(1);

    // force runs a new discovery (and refreshes the cache)
    expect(await resolveExternalIp(true)).toBe("198.51.100.2");
    expect(h.stun).toHaveBeenCalledTimes(2);
    expect(await resolveExternalIp()).toBe("198.51.100.2");

    vi.setSystemTime(new Date("2026-01-01T00:05:01Z"));
    h.stun.mockResolvedValueOnce("198.51.100.3");
    expect(await resolveExternalIp()).toBe("198.51.100.3");
    expect(h.stun).toHaveBeenCalledTimes(3);
  });

  it("shares one in-flight discovery between concurrent callers", async () => {
    let release!: (v: string) => void;
    h.stun.mockReturnValue(new Promise<string>((r) => (release = r)));
    const a = resolveExternalIpDetailed();
    const b = resolveExternalIpDetailed();
    await vi.waitFor(() => expect(h.stun).toHaveBeenCalled());
    release("198.51.100.9");
    expect(await a).toEqual(await b);
    expect(h.stun).toHaveBeenCalledTimes(1);
  });

  it("does not cache a discovery that started before clearExternalIpCache", async () => {
    let release!: (v: string) => void;
    h.stun.mockReturnValueOnce(new Promise<string>((r) => (release = r)));
    const stale = resolveExternalIpDetailed();
    await vi.waitFor(() => expect(h.stun).toHaveBeenCalled());
    clearExternalIpCache();
    // a new caller starts its own discovery after the clear
    h.stun.mockResolvedValueOnce("198.51.100.20");
    const fresh = resolveExternalIpDetailed();
    release("198.51.100.10");
    expect((await stale).ip).toBe("198.51.100.10");
    expect((await fresh).ip).toBe("198.51.100.20");
    // the cache holds the post-clear answer, not the stale one
    expect((await resolveExternalIpDetailed()).ip).toBe("198.51.100.20");
    expect(h.stun).toHaveBeenCalledTimes(2);
  });
});
