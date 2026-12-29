import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeAsteriskSipWs } from "./sip-probe.js";

/** Accepts TCP but never answers the WebSocket upgrade. */
let server: net.Server;
const sockets: net.Socket[] = [];
let port = 0;
beforeAll(async () => {
  server = net.createServer((s) => {
    sockets.push(s);
    s.on("error", () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as net.AddressInfo).port;
});
afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("probeAsteriskSipWs handshake timeout", () => {
  it("reports that the websocket never opened", async () => {
    const r = await probeAsteriskSipWs(`http://127.0.0.1:${port}`, 80);
    expect(r).toMatchObject({
      url: `ws://127.0.0.1:${port}/ws`,
      openMs: null,
      responseMs: null,
      firstLine: null,
      error: "websocket did not open",
    });
  });
});
