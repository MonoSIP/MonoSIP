import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { probeAsteriskSipWs } from "./sip-probe.js";

let wss: WebSocketServer | undefined;

afterEach(async () => {
  await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
  wss = undefined;
});

async function server(onConnection: (ws: import("ws").WebSocket) => void) {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: () => "sip" });
  await new Promise<void>((r) => wss!.once("listening", () => r()));
  wss.on("connection", onConnection);
  return `http://127.0.0.1:${(wss.address() as AddressInfo).port}/`;
}

describe("probeAsteriskSipWs flows", () => {
  it("sends a well-formed anonymous OPTIONS over the sip subprotocol to <ari>/ws", async () => {
    let request = "";
    let protocol = "";
    let path = "";
    const url = await server((ws) => {
      protocol = ws.protocol;
      ws.on("message", (d) => {
        request = String(d);
        ws.send("SIP/2.0 401 Unauthorized\r\nVia: x\r\n\r\n");
      });
    });
    wss!.on("headers", (_h, req) => (path = req.url ?? ""));
    const r = await probeAsteriskSipWs(url);
    expect(r.url).toBe(`${url.replace(/\/$/, "").replace(/^http/, "ws")}/ws`);
    expect(path).toBe("/ws");
    expect(protocol).toBe("sip");
    expect(r.firstLine).toBe("SIP/2.0 401 Unauthorized");
    expect(r.openMs).not.toBeNull();
    expect(r.error).toBeNull();
    const lines = request.split("\r\n");
    expect(lines[0]).toBe("OPTIONS sip:127.0.0.1 SIP/2.0");
    expect(lines).toContain("CSeq: 1 OPTIONS");
    expect(lines).toContain("Content-Length: 0");
    expect(request.endsWith("\r\n\r\n")).toBe(true);
    const branch = /branch=z9hG4bK([0-9a-f]{12})/.exec(request)?.[1];
    expect(branch).toBeTruthy();
    expect(request).toContain(`Call-ID: diag-${branch}`);
  });

  it("reports a socket closed before any SIP answer", async () => {
    const url = await server((ws) => {
      ws.on("message", () => ws.close(4000, "bye"));
    });
    const r = await probeAsteriskSipWs(url);
    expect(r.openMs).not.toBeNull();
    expect(r.responseMs).toBeNull();
    expect(r.error).toBe("closed 4000 before a SIP response");
  });

  it("an invalid URL fails at construction", async () => {
    const r = await probeAsteriskSipWs("ftp://127.0.0.1:1");
    expect(r.url).toBe("ftp://127.0.0.1:1/ws");
    expect(r.error).toMatch(/protocol|URL/i);
    expect(r.openMs).toBeNull();
  });

  it("a refused connection reports the socket error", async () => {
    const r = await probeAsteriskSipWs("http://127.0.0.1:1", 2000);
    expect(r.error).toMatch(/ECONNREFUSED|connect/);
  });

  it("an open socket with no SIP reply times out as 'no SIP response'", async () => {
    const url = await server(() => undefined);
    const r = await probeAsteriskSipWs(url, 300);
    expect(r.openMs).not.toBeNull();
    expect(r.error).toBe("no SIP response");
  });
});
