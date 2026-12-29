import dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_STUN_SERVERS,
  discoverPublicIpv4ViaStun,
  isPrivateOrLocalIpv4,
  normalizeStunServerList,
  parseStunHostPort,
  parseStunMappedIpv4,
  stunQueryIpv4,
} from "./stun-discover.js";

const MAGIC = 0x2112a442;

/** Binding Success carrying `attrs` (type, value) for transaction `tx`. */
function success(tx: Buffer, attrs: Array<[number, Buffer]>, type = 0x0101, magic = MAGIC): Buffer {
  const body = Buffer.concat(
    attrs.map(([t, v]) => {
      const pad = (4 - (v.length % 4)) % 4;
      const hdr = Buffer.alloc(4);
      hdr.writeUInt16BE(t, 0);
      hdr.writeUInt16BE(v.length, 2);
      return Buffer.concat([hdr, v, Buffer.alloc(pad)]);
    }),
  );
  const head = Buffer.alloc(20);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(body.length, 2);
  head.writeUInt32BE(magic, 4);
  tx.copy(head, 8);
  return Buffer.concat([head, body]);
}

function addr(ip: string, xor: boolean, family = 0x01): Buffer {
  const v = Buffer.alloc(8);
  v[1] = family;
  v.writeUInt16BE(xor ? 3478 ^ (MAGIC >>> 16) : 3478, 2);
  const o = ip.split(".").map(Number);
  const m = [MAGIC >>> 24, (MAGIC >>> 16) & 0xff, (MAGIC >>> 8) & 0xff, MAGIC & 0xff];
  for (let i = 0; i < 4; i++) v[4 + i] = xor ? o[i]! ^ m[i]! : o[i]!;
  return v;
}

describe("parseStunMappedIpv4", () => {
  const tx = Buffer.alloc(12, 7);

  it("prefers XOR-MAPPED-ADDRESS over MAPPED-ADDRESS", () => {
    const msg = success(tx, [
      [0x0001, addr("1.1.1.1", false)],
      [0x8022, Buffer.from("soft")],
      [0x0020, addr("203.0.113.9", true)],
    ]);
    expect(parseStunMappedIpv4(msg, tx)).toBe("203.0.113.9");
  });

  it("falls back to MAPPED-ADDRESS (classic STUN)", () => {
    expect(parseStunMappedIpv4(success(tx, [[0x0001, addr("198.51.100.4", false)]]), tx)).toBe("198.51.100.4");
  });

  it("rejects short, wrong-type, wrong-magic and foreign-transaction messages", () => {
    expect(parseStunMappedIpv4(Buffer.alloc(10), tx)).toBeNull();
    expect(parseStunMappedIpv4(success(tx, [[0x0020, addr("1.2.3.4", true)]], 0x0111), tx)).toBeNull();
    expect(parseStunMappedIpv4(success(tx, [[0x0020, addr("1.2.3.4", true)]], 0x0101, 1), tx)).toBeNull();
    expect(parseStunMappedIpv4(success(Buffer.alloc(12, 9), [[0x0020, addr("1.2.3.4", true)]]), tx)).toBeNull();
  });

  it("ignores IPv6, short and truncated attributes", () => {
    expect(parseStunMappedIpv4(success(tx, [[0x0020, addr("1.2.3.4", true, 0x02)]]), tx)).toBeNull();
    expect(parseStunMappedIpv4(success(tx, [[0x0020, Buffer.alloc(4)]]), tx)).toBeNull();
    const msg = success(tx, [[0x0020, addr("1.2.3.4", true)]]);
    msg.writeUInt16BE(40, 22); // attribute claims more bytes than the message holds
    expect(parseStunMappedIpv4(msg, tx)).toBeNull();
  });
});

describe("parseStunHostPort", () => {
  it("parses the forms Settings accept", () => {
    expect(parseStunHostPort("stun:stun.example.com:19302")).toEqual({ host: "stun.example.com", port: 19302 });
    expect(parseStunHostPort("stuns:stun.example.com")).toEqual({ host: "stun.example.com", port: 3478 });
    expect(parseStunHostPort("stun://stun.example.com:5349")).toEqual({ host: "stun.example.com", port: 5349 });
    expect(parseStunHostPort("turn://stun.example.com")).toEqual({ host: "stun.example.com", port: 3478 });
    expect(parseStunHostPort("  ")).toBeNull();
    expect(parseStunHostPort("stun://")).toBeNull();
    expect(parseStunHostPort("http://[bad")).toBeNull();
  });

  it("rejects ports dgram cannot send to", () => {
    expect(parseStunHostPort("stun.example.com:0")).toBeNull();
    expect(parseStunHostPort("stun.example.com:70000")).toBeNull();
    expect(parseStunHostPort("stun://stun.example.com:70000")).toBeNull();
    expect(parseStunHostPort("stun.example.com:65535")).toEqual({ host: "stun.example.com", port: 65535 });
  });
});

describe("normalizeStunServerList", () => {
  it("splits, dedupes and drops invalid entries; empty means defaults", () => {
    expect(normalizeStunServerList(["a.example:1, a.example:1\nb.example", "bad:0"])).toEqual([
      "a.example:1",
      "b.example:3478",
    ]);
    expect(normalizeStunServerList(null)).toEqual([...DEFAULT_STUN_SERVERS]);
    expect(normalizeStunServerList(["x:0"])).toEqual([...DEFAULT_STUN_SERVERS]);
  });
});

describe("isPrivateOrLocalIpv4", () => {
  it("covers private, loopback, link-local, CGNAT, this-network and non-IPv4", () => {
    for (const ip of ["10.0.0.1", "127.0.0.1", "0.1.2.3", "169.254.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1", "::1", "x"]) {
      expect(isPrivateOrLocalIpv4(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "169.253.0.1", " 203.0.113.1 "]) {
      expect(isPrivateOrLocalIpv4(ip), ip).toBe(false);
    }
  });
});

/** Local STUN responder: `reply(req)` returns the datagrams to send back. */
let servers: dgram.Socket[] = [];
async function stunServer(reply: (req: Buffer) => Buffer[]): Promise<number> {
  const s = dgram.createSocket("udp4");
  s.on("message", (msg, rinfo) => {
    for (const out of reply(msg)) s.send(out, rinfo.port, rinfo.address);
  });
  await new Promise<void>((r) => s.bind(0, "127.0.0.1", () => r()));
  servers.push(s);
  return (s.address() as AddressInfo).port;
}
afterEach(() => {
  for (const s of servers) s.close();
  servers = [];
});

describe("stunQueryIpv4 / discoverPublicIpv4ViaStun", () => {
  const txOf = (req: Buffer) => req.subarray(8, 20);

  it("sends a Binding Request and reads the mapped address, skipping junk datagrams", async () => {
    let seen: Buffer | null = null;
    const port = await stunServer((req) => {
      seen = req;
      return [Buffer.from("junk"), success(txOf(req), [[0x0020, addr("203.0.113.50", true)]])];
    });
    expect(await stunQueryIpv4("127.0.0.1", port, 2000)).toBe("203.0.113.50");
    expect(seen!.length).toBe(20);
    expect(seen!.readUInt16BE(0)).toBe(0x0001);
    expect(seen!.readUInt32BE(4)).toBe(MAGIC);
  });

  it("times out to null when the server stays silent", async () => {
    const port = await stunServer(() => []);
    expect(await stunQueryIpv4("127.0.0.1", port, 150)).toBeNull();
  });

  it("an unresolvable host or a bad port resolves null instead of throwing", async () => {
    expect(await stunQueryIpv4("host.invalid", 3478, 3000)).toBeNull();
    expect(await stunQueryIpv4("127.0.0.1", 0, 3000)).toBeNull();
    expect(await stunQueryIpv4("127.0.0.1", 70000, 3000)).toBeNull();
  });

  it("discover skips bad entries and private answers, returns the first public IPv4", async () => {
    const privatePort = await stunServer((req) => [success(txOf(req), [[0x0020, addr("10.0.0.9", true)]])]);
    const publicPort = await stunServer((req) => [success(txOf(req), [[0x0020, addr("198.51.100.77", true)]])]);
    expect(
      await discoverPublicIpv4ViaStun(["", `127.0.0.1:${privatePort}`, `stun:127.0.0.1:${publicPort}`]),
    ).toBe("198.51.100.77");
  });

  it("discover returns null when nobody answers with a public address", async () => {
    const privatePort = await stunServer((req) => [success(txOf(req), [[0x0020, addr("192.168.0.2", true)]])]);
    expect(await discoverPublicIpv4ViaStun([`127.0.0.1:${privatePort}`, "bad:0"])).toBeNull();
  });
});
