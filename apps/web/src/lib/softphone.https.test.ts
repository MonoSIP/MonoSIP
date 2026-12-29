// @vitest-environment-options { "url": "https://pbx.example.com/portal" }
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const created = vi.hoisted(() => [] as Array<{ transportOptions: { server: string } }>);

vi.mock("sip.js", () => {
  class Emitter {
    addListener() {}
  }
  class UserAgent {
    static makeURI = (s: string) => ({ toString: () => s });
    transport = { stateChange: new Emitter() };
    start = async () => {
      throw new Error("stop here");
    };
    stop = async () => {};
    constructor(options: { transportOptions: { server: string } }) {
      created.push(options);
    }
  }
  return {
    UserAgent,
    Registerer: class {},
    RegistererState: {},
    Invitation: class {},
    Inviter: class {},
    SessionState: {},
    TransportState: { Disconnected: "Disconnected" },
    Web: { defaultSessionDescriptionHandlerFactory: () => () => ({}) },
  };
});

import { Softphone } from "./softphone";

const base = { extension: "101", password: "pw", domain: "pbx.example.com", displayName: "Ali" };

beforeEach(() => {
  created.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("websocket server on an https page", () => {
  it("uses wss on the page host without a configured URL", async () => {
    const sp = new Softphone();
    await sp.connect(base, false);
    await sp.disconnect(true);
    expect(created[0]!.transportOptions.server).toBe("wss://pbx.example.com/asterisk-ws");
  });

  it("uses the configured websocket URL unless it points at localhost", async () => {
    const sp = new Softphone();
    await sp.connect({ ...base, websocketUrl: "wss://edge.example.com:8089/ws" }, false);
    await sp.connect({ ...base, websocketUrl: "wss://localhost:8089/ws" }, false);
    await sp.connect({ ...base, websocketUrl: "wss://127.0.0.1:8089/ws" }, false);
    await sp.disconnect(true);
    expect(created.map((o) => o.transportOptions.server)).toEqual([
      "wss://edge.example.com:8089/ws",
      "wss://pbx.example.com/asterisk-ws",
      "wss://pbx.example.com/asterisk-ws",
    ]);
  });
});
