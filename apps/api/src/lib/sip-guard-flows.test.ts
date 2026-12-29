import net from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  config: {
    asterisk: { amiHost: "127.0.0.1", amiPort: 0, amiUser: "guard", amiPassword: "pw" },
    localNets: ["100.70.0.0/16"],
  },
  allowlist: [] as string[],
  trunkHosts: [] as Array<string | null>,
  settingsFail: false,
  trunksFail: false,
  bans: [] as Array<{ ip: string; source: string; reason?: string; expiresAt?: Date | null }>,
  banFail: false,
  logs: [] as string[],
  onExemptCheck: () => {},
}));

vi.mock("../config.js", () => ({ config: h.config }));
vi.mock("./security-settings.js", () => ({
  loadSecuritySettings: async () => {
    h.onExemptCheck();
    if (h.settingsFail) throw new Error("settings down");
    return { sipIpAllowlist: h.allowlist };
  },
}));
vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => (h.trunksFail ? Promise.reject(new Error("db down")) : Promise.resolve(h.trunkHosts.map((host) => ({ host })))),
    }),
  },
}));
vi.mock("./ip-bans.js", () => ({
  upsertIpBan: async (b: (typeof h.bans)[number]) => {
    if (h.banFail) throw new Error("insert failed");
    h.bans.push(b);
    return { id: "x" };
  },
}));
vi.mock("./security-log.js", () => ({
  securityLog: async (line: string) => {
    h.logs.push(line);
  },
}));

const { createSipGuard, failedAuthAddress, ipMatches, parseRemoteAddress, startSipGuard } = await import(
  "./sip-guard.js"
);

const fail = (ip: string, event = "InvalidPassword", v6 = false) => ({
  Event: event,
  RemoteAddress: `${v6 ? "IPV6" : "IPV4"}/UDP/${v6 ? `[${ip}]` : ip}/5060`,
});

describe("parseRemoteAddress / failedAuthAddress", () => {
  it("reads IPv6 security events as Asterisk writes them (bracketed)", () => {
    expect(parseRemoteAddress("IPV6/UDP/[2001:db8::7]/5060")).toBe("2001:db8::7");
    expect(parseRemoteAddress("IPV6/TCP/[::1]/5061")).toBe("::1");
    expect(parseRemoteAddress("[2001:db8::7]")).toBe("2001:db8::7");
    expect(parseRemoteAddress("IPV4/UDP/[10.0.0.1/5060")).toBeNull();
    expect(failedAuthAddress(fail("2001:db8::7", "ChallengeResponseFailed", true))).toBe("2001:db8::7");
  });

  it("only failed-authentication events count", () => {
    expect(failedAuthAddress({ Event: "SuccessfulAuth", RemoteAddress: "IPV4/UDP/1.2.3.4/5060" })).toBeNull();
    expect(failedAuthAddress({ RemoteAddress: "IPV4/UDP/1.2.3.4/5060" })).toBeNull();
    expect(failedAuthAddress(fail("1.2.3.4", "InvalidAccountID"))).toBe("1.2.3.4");
  });
});

describe("ipMatches", () => {
  it("handles /0, /32, bad masks and IPv6 equality", () => {
    expect(ipMatches("8.8.8.8", "0.0.0.0/0")).toBe(true);
    expect(ipMatches("8.8.8.8", "8.8.8.8/32")).toBe(true);
    expect(ipMatches("8.8.8.9", "8.8.8.8/32")).toBe(false);
    expect(ipMatches("8.8.8.8", "8.8.8.0/33")).toBe(false);
    expect(ipMatches("8.8.8.8", "8.8.8.0/x")).toBe(false);
    expect(ipMatches("8.8.8.8", "/24")).toBe(false);
    expect(ipMatches("200.1.2.3", "200.1.0.0/16")).toBe(true);
    expect(ipMatches("2001:db8::1", " 2001:db8::1 ")).toBe(true);
    expect(ipMatches("2001:db8::1", "10.0.0.0/8")).toBe(false);
  });
});

describe("createSipGuard", () => {
  it("bans IPv6 scanners too", async () => {
    const onBan = vi.fn(async () => undefined);
    const g = createSipGuard({ threshold: 2, isExempt: () => false, onBan });
    await g.observe(fail("2001:db8::66", "InvalidPassword", true));
    expect(await g.observe(fail("2001:db8::66", "InvalidPassword", true))).toBe(true);
    expect(onBan).toHaveBeenCalledWith("2001:db8::66", 2);
  });

  it("a failed ban write releases the claim so the next burst retries", async () => {
    let t = 0;
    let failWrite = true;
    const onBan = vi.fn(async () => {
      if (failWrite) throw new Error("db down");
    });
    const g = createSipGuard({ threshold: 2, isExempt: () => false, onBan, now: () => t });
    await g.observe(fail("203.0.113.9"));
    await expect(g.observe(fail("203.0.113.9"))).rejects.toThrow("db down");
    failWrite = false;
    t = 10;
    await g.observe(fail("203.0.113.9"));
    expect(await g.observe(fail("203.0.113.9"))).toBe(true);
    expect(onBan).toHaveBeenCalledTimes(2);
  });

  it("an exemption check that throws also releases the claim", async () => {
    let throwing = true;
    const g = createSipGuard({
      threshold: 1,
      isExempt: async () => {
        if (throwing) throw new Error("boom");
        return false;
      },
      onBan: async () => undefined,
    });
    await expect(g.observe(fail("203.0.113.10"))).rejects.toThrow("boom");
    throwing = false;
    expect(await g.observe(fail("203.0.113.10"))).toBe(true);
  });

  it("sweep drops idle counters and finished bans; forget lifts a ban", async () => {
    let t = 0;
    const onBan = vi.fn(async () => undefined);
    const g = createSipGuard({ threshold: 2, windowMs: 1000, banMs: 5000, isExempt: () => false, onBan, now: () => t });
    await g.observe(fail("198.51.100.1"));
    await g.observe(fail("198.51.100.2"));
    await g.observe(fail("198.51.100.2"));
    expect(onBan).toHaveBeenCalledTimes(1);
    t = 500;
    g.sweep();
    // 198.51.100.1 is still inside the window: its counter survives the sweep.
    expect(await g.observe(fail("198.51.100.1"))).toBe(true);
    t = 2000;
    g.sweep();
    expect(await g.observe(fail("198.51.100.2"))).toBe(false);
    t = 6000;
    g.sweep();
    await g.observe(fail("198.51.100.2"));
    expect(await g.observe(fail("198.51.100.2"))).toBe(true);
    g.forget("198.51.100.2");
    await g.observe(fail("198.51.100.2"));
    expect(await g.observe(fail("198.51.100.2"))).toBe(true);
    expect(onBan).toHaveBeenCalledTimes(4);
  });

  it("sweep drops a counter whose hits all aged out of the window", async () => {
    let t = 0;
    const onBan = vi.fn(async () => undefined);
    const g = createSipGuard({ threshold: 2, windowMs: 1000, banMs: 5000, isExempt: () => false, onBan, now: () => t });
    expect(await g.observe(fail("198.51.100.9"))).toBe(false);
    t = 1500;
    g.sweep();
    // The old hit is gone: one new failure is not enough for a ban, two are.
    expect(await g.observe(fail("198.51.100.9"))).toBe(false);
    expect(await g.observe(fail("198.51.100.9"))).toBe(true);
    expect(onBan).toHaveBeenCalledWith("198.51.100.9", 2);
  });

  it("uses the 10-in-60s defaults", async () => {
    let t = 0;
    const onBan = vi.fn(async () => undefined);
    const g = createSipGuard({ isExempt: () => false, onBan, now: () => t });
    for (let i = 0; i < 9; i++) {
      t += 5000;
      expect(await g.observe(fail("192.0.2.200"))).toBe(false);
    }
    t += 5000;
    expect(await g.observe(fail("192.0.2.200"))).toBe(true);
  });
});

/** Fake Asterisk AMI: records what the guard sends, lets tests push events. */
type Peer = { sock: net.Socket; received: string };
let server: net.Server;
const peers: Peer[] = [];
let onPeer: ((p: Peer) => void) | null = null;

function nextPeer(): Promise<Peer> {
  return new Promise((resolve) => {
    onPeer = resolve;
  });
}

function waitFor(cond: () => boolean, ms = 3000, label = cond.toString()): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > ms) return reject(new Error(`timed out: ${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

beforeAll(async () => {
  server = net.createServer((sock) => {
    const p: Peer = { sock, received: "" };
    sock.setEncoding("utf8");
    sock.on("data", (d) => (p.received += d));
    sock.on("error", () => undefined);
    peers.push(p);
    onPeer?.(p);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  h.config.asterisk.amiPort = (server.address() as net.AddressInfo).port;
});

afterAll(async () => {
  for (const p of peers) p.sock.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

afterEach(() => {
  h.bans = [];
  h.logs = [];
  h.allowlist = [];
  h.trunkHosts = [];
  h.settingsFail = false;
  h.trunksFail = false;
  h.banFail = false;
  delete process.env.MONOSIP_SIP_GUARD;
});

const block = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\r\n") + "\r\n\r\n";

describe("startSipGuard (AMI session)", () => {
  it("is disabled by MONOSIP_SIP_GUARD=0", async () => {
    process.env.MONOSIP_SIP_GUARD = "0";
    const before = peers.length;
    startSipGuard();
    await new Promise((r) => setTimeout(r, 100));
    expect(peers.length).toBe(before);
  });

  it("logs in for security events, bans a public flood, exempts LAN/allowlist/trunks, reconnects after a refusal", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.allowlist = ["203.0.113.0/24"];
    h.trunkHosts = ["198.51.100.50", null, "sip.provider.example"];

    const first = nextPeer();
    startSipGuard();
    const peer = await first;
    await waitFor(() => peer.received.includes("\r\n\r\n"));
    expect(peer.received).toContain("Action: Login\r\nUsername: guard\r\nSecret: pw\r\nEvents: security");

    peer.sock.write("Asterisk Call Manager/9.0.0\r\n");
    peer.sock.write(block({ Response: "Success", Message: "Authentication accepted" }));
    await waitFor(() => log.mock.calls.some((c) => String(c[0]).includes("watching SIP")));

    const flood = (ip: string, n = 10) => {
      let s = "";
      for (let i = 0; i < n; i++) s += block(fail(ip));
      return s;
    };
    // Exempt sources: private, CGNAT local net, SIP allowlist, trunk host.
    let checks = 0;
    h.onExemptCheck = () => checks++;
    for (const ip of ["10.1.2.3", "100.70.1.1", "203.0.113.77", "198.51.100.50"]) {
      const before = checks;
      peer.sock.write(flood(ip));
      await waitFor(() => checks > before);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(h.bans).toEqual([]);
    // An event that is not a failure, an unrelated block, then the real scanner, split mid-block.
    const scanner = flood("192.0.2.66");
    peer.sock.write(block({ Event: "SuccessfulAuth", RemoteAddress: "IPV4/UDP/192.0.2.66/5060" }) + block({ Foo: "bar" }));
    peer.sock.write(scanner.slice(0, 37));
    peer.sock.write(scanner.slice(37));
    await waitFor(() => h.bans.length === 1);
    expect(h.bans[0]).toMatchObject({ ip: "192.0.2.66", source: "sip-guard" });
    expect(h.bans[0]!.reason).toBe("SIP brute force: 10 failed attempts in 60s");
    expect(h.bans[0]!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(h.logs).toEqual(["sip-guard ban 192.0.2.66 (10 failures)"]);

    // Settings and trunks unreadable: only the built-in exemptions remain.
    h.settingsFail = true;
    h.trunksFail = true;
    peer.sock.write(flood("203.0.113.78"));
    await waitFor(() => h.bans.length === 2);
    expect(h.bans[1]!.ip).toBe("203.0.113.78");

    // A failed ban write is logged, not thrown out of the socket handler.
    h.banFail = true;
    peer.sock.write(flood("192.0.2.99"));
    await waitFor(() => warn.mock.calls.some((c) => c[0] === "[sip-guard]" && c[1] === "insert failed"));

    // A huge partial block is dropped instead of growing the buffer.
    peer.sock.write("X".repeat(1_100_000));
    h.banFail = false;
    peer.sock.write("\r\n\r\n" + flood("192.0.2.77"));
    await waitFor(() => h.bans.some((b) => b.ip === "192.0.2.77"));

    // AMI refuses the login: the guard closes and reconnects with backoff.
    const second = nextPeer();
    peer.sock.write(block({ Response: "Error", Message: "Authentication failed" }));
    await waitFor(() => warn.mock.calls.some((c) => c[0] === "[sip-guard] AMI login refused:"));
    const again = await second;
    await waitFor(() => again.received.includes("Action: Login"));
    // A Success reply without a Message is not the login acknowledgement.
    const watching = () => log.mock.calls.filter((c) => String(c[0]).includes("watching SIP")).length;
    const seen = watching();
    again.sock.write(block({ Response: "Success" }));
    again.sock.write(block({ Response: "Error" }));
    await waitFor(() => warn.mock.calls.some((c) => c[0] === "[sip-guard] AMI login refused:" && c[1] === ""));
    expect(watching()).toBe(seen);
    log.mockRestore();
    warn.mockRestore();
  }, 15_000);
});
