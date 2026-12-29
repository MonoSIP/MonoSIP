import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

/** Fake UDP socket: lets a test fire socket events in any order. */
const h = vi.hoisted(() => ({ sockets: [] as Array<EventEmitter & { close: ReturnType<typeof vi.fn> }> }));
vi.mock("node:dgram", () => ({
  default: {
    createSocket: () => {
      const s = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        send: vi.fn(),
      });
      h.sockets.push(s);
      return s;
    },
  },
}));

const { parseStunHostPort, stunQueryIpv4 } = await import("./stun-discover.js");

describe("parseStunHostPort URL forms", () => {
  it("a URL without a port uses the STUN default 3478", () => {
    expect(parseStunHostPort("http://stun.example.net")).toEqual({ host: "stun.example.net", port: 3478 });
    expect(parseStunHostPort("http://stun.example.net:5349")).toEqual({ host: "stun.example.net", port: 5349 });
  });

  it("a URL with no host name is rejected", () => {
    expect(parseStunHostPort("file:///etc/passwd")).toBeNull();
  });
});

describe("stunQueryIpv4 settles once", () => {
  it("a second socket error after the first is ignored (one close, one result)", async () => {
    const p = stunQueryIpv4("198.51.100.1", 3478, 5000);
    const sock = h.sockets.at(-1)!;
    sock.emit("error", new Error("ECONNREFUSED"));
    sock.emit("error", new Error("again"));
    await expect(p).resolves.toBeNull();
    expect(sock.close).toHaveBeenCalledTimes(1);
  });
});
