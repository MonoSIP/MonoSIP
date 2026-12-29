import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Event-routing and REST paths of asterisk/ari.ts not driven by ari.test.ts:
 * StasisEnd cleanup, DTMF buffering / barge-in, playCollectDtmf, MOH, channel
 * variables, originate helpers and the stop() → no-reconnect contract.
 */

const { FakeWebSocket } = vi.hoisted(() => {
  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static throwNext = false;
    url: string;
    private handlers: Record<string, Array<(arg?: unknown) => void>> = {};
    constructor(url: string) {
      if (FakeWebSocket.throwNext) {
        FakeWebSocket.throwNext = false;
        throw new Error("boom");
      }
      this.url = url;
      FakeWebSocket.instances.push(this);
    }
    on(ev: string, fn: (arg?: unknown) => void) {
      (this.handlers[ev] ??= []).push(fn);
      return this;
    }
    /** Like the real ws: close() ends in a "close" event. */
    close() {
      this.fire("close");
    }
    fire(ev: string, arg?: unknown) {
      for (const fn of this.handlers[ev] ?? []) fn(arg);
    }
  }
  return { FakeWebSocket };
});

vi.mock("ws", () => ({ default: FakeWebSocket }));

import { ari } from "./ari.js";

type Route = { match: (url: string, method: string) => boolean; res: () => Response | Promise<Response> };
let routes: Route[] = [];
const calls: Array<{ url: string; method: string }> = [];

function route(match: Route["match"], res: Route["res"]) {
  routes.push({ match, res });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Feed an ARI event through the socket the client opened. */
async function emitEvent(ev: Record<string, unknown>) {
  FakeWebSocket.instances[0]!.fire("message", Buffer.from(JSON.stringify(ev)));
}

beforeEach(async () => {
  FakeWebSocket.instances = [];
  FakeWebSocket.throwNext = false;
  routes = [];
  calls.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url: String(url), method });
      const r = routes.find((x) => x.match(String(url), method));
      return r ? r.res() : json({});
    }),
  );
  await ari.start();
});

afterEach(() => {
  ari.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("stop()", () => {
  it("does not reopen sockets after stop closes them", async () => {
    expect(FakeWebSocket.instances).toHaveLength(3);
    ari.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it("ignores a socket whose close() throws", async () => {
    FakeWebSocket.instances[0]!.close = () => {
      throw new Error("already closed");
    };
    expect(() => ari.stop()).not.toThrow();
  });

  it("reconnects again after a restart", async () => {
    ari.stop();
    await ari.start();
    expect(FakeWebSocket.instances).toHaveLength(6);
    FakeWebSocket.instances[5]!.fire("close");
    await vi.advanceTimersByTimeAsync(3000);
    expect(FakeWebSocket.instances).toHaveLength(7);
  });

  it("retries 5s later when the socket constructor throws", async () => {
    ari.stop();
    FakeWebSocket.instances = [];
    FakeWebSocket.throwNext = true;
    await ari.start();
    // 1 of 3 apps failed to open
    expect(FakeWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it("does not retry a failed constructor once stopped", async () => {
    ari.stop();
    FakeWebSocket.instances = [];
    FakeWebSocket.throwNext = true;
    await ari.start();
    ari.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

describe("StasisEnd", () => {
  it("resolves a pending DTMF waiter with null and clears the buffer", async () => {
    const p = ari.waitDtmf("ch-e", 30_000);
    await emitEvent({ type: "StasisEnd", channel: { id: "ch-e" } });
    await expect(p).resolves.toBeNull();
  });

  it("drops digits buffered for the channel", async () => {
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-b" }, digit: "5" });
    expect(ari.hasBufferedDtmf("ch-b")).toBe(true);
    await emitEvent({ type: "StasisEnd", channel: { id: "ch-b" } });
    expect(ari.hasBufferedDtmf("ch-b")).toBe(false);
  });

  it("ends playAndWait on that channel as not played instead of waiting out the timeout", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-gone" }));
    const p = ari.playAndWait("ch-g", "sound:x", 60_000);
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "StasisEnd", channel: { id: "ch-g" } });
    await expect(p).resolves.toBe(false);
  });

  it("leaves another channel's playback alone", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-other" }));
    const p = ari.playAndWait("ch-1", "sound:x", 5000);
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "StasisEnd", channel: { id: "ch-2" } });
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-other", state: "done" } });
    await expect(p).resolves.toBe(true);
  });
});

describe("channel lifecycle events", () => {
  it("emits channelDestroyed with the hangup cause", async () => {
    const fn = vi.fn();
    ari.on("channelDestroyed", fn);
    await emitEvent({ type: "ChannelDestroyed", channel: { id: "ch-d" }, cause: 16 });
    expect(fn).toHaveBeenCalledWith("ch-d", 16);
    ari.off("channelDestroyed", fn);
  });

  it("does not emit channelDestroyed for a hangup request", async () => {
    const fn = vi.fn();
    ari.on("channelDestroyed", fn);
    await emitEvent({ type: "ChannelHangupRequest", channel: { id: "ch-h" } });
    expect(fn).not.toHaveBeenCalled();
    ari.off("channelDestroyed", fn);
  });

  it("ignores a malformed frame", () => {
    expect(() => FakeWebSocket.instances[0]!.fire("message", Buffer.from("{nope"))).not.toThrow();
  });
});

describe("DTMF barge-in", () => {
  it("stops the active interruptible playback when a digit arrives", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-i" }));
    const p = ari.playAndWait("ch-i", "sound:menu", 60_000, { interruptible: true });
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-i" }, digit: "3" });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/ari/playbacks/pb-i"))).toBe(true);
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-i", state: "done" } });
    await expect(p).resolves.toBe(true);
    // The digit is kept for the next read
    await expect(ari.waitDtmf("ch-i", 10)).resolves.toBe("3");
  });

  it("stopPlayback swallows network errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    await expect(ari.stopPlayback("pb-x")).resolves.toBeUndefined();
  });

  it("a second waitDtmf on the same channel resolves the first with null", async () => {
    const first = ari.waitDtmf("ch-w", 30_000);
    const second = ari.waitDtmf("ch-w", 30_000);
    await expect(first).resolves.toBeNull();
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-w" }, digit: "7" });
    await expect(second).resolves.toBe("7");
  });

  it("waitDtmf times out with null", async () => {
    const p = ari.waitDtmf("ch-t", 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBeNull();
  });

  it("waitDtmf drains one buffered digit at a time", async () => {
    for (const d of ["1", "2"]) {
      await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-q" }, digit: d });
    }
    await expect(ari.waitDtmf("ch-q", 10)).resolves.toBe("1");
    expect(ari.hasBufferedDtmf("ch-q")).toBe(true);
    await expect(ari.waitDtmf("ch-q", 10)).resolves.toBe("2");
    expect(ari.hasBufferedDtmf("ch-q")).toBe(false);
  });

  it("waitDtmfDigits restarts on * and stops on #", async () => {
    for (const d of ["9", "*", "4", "2", "#", "8"]) {
      await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-s" }, digit: d });
    }
    await expect(ari.waitDtmfDigits("ch-s", { maxDigits: 6 })).resolves.toBe("42");
  });

  it("waitDtmfDigits uses defaults and stops on inter-digit silence", async () => {
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-df" }, digit: "1" });
    const p = ari.waitDtmfDigits("ch-df");
    await vi.advanceTimersByTimeAsync(2500);
    await expect(p).resolves.toBe("1");
  });
});

describe("takeDtmfBuffer", () => {
  it("returns digits before #, restarts on *, and skips non-digits", async () => {
    for (const d of ["5", "*", "1", "A", "2", "#", "9"]) {
      await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-k" }, digit: d });
    }
    expect(ari.takeDtmfBuffer("ch-k")).toBe("12");
    expect(ari.hasBufferedDtmf("ch-k")).toBe(false);
  });

  it("is empty for a channel with no digits", () => {
    expect(ari.takeDtmfBuffer("nobody")).toBe("");
  });
});

describe("playCollectDtmf", () => {
  it("returns a digit pressed during the prompt", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-c" }));
    const p = ari.playCollectDtmf("ch-c", "sound:menu", 5000);
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-c" }, digit: "2" });
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-c" } });
    await expect(p).resolves.toBe("2");
  });

  it("clears type-ahead by default but keeps it with clear:false", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-k" }));
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-ta" }, digit: "4" });
    const keep = ari.playCollectDtmf("ch-ta", "sound:m", 1000, { clear: false });
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-k" } });
    await expect(keep).resolves.toBe("4");

    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-ta" }, digit: "4" });
    const cleared = ari.playCollectDtmf("ch-ta", "sound:m", 1000);
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-k" } });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(cleared).resolves.toBeNull();
  });

  it("retries play once after 300ms and still waits for a digit when play never starts", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => new Response("no", { status: 404 }));
    const p = ari.playCollectDtmf("ch-np", "sound:m", 1000);
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBeNull();
    expect(calls.filter((c) => c.url.includes("/play?")).length).toBe(2);
  });

  it("gives up on a playback that never reports finished after 60s", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-stuck" }));
    const p = ari.playCollectDtmf("ch-st", "sound:m", 1000);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBeNull();
  });
});

describe("playAndWait", () => {
  it("reports a failed playback as not played", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-f" }));
    const p = ari.playAndWait("ch-f", "sound:bad.mp3", 5000);
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "PlaybackFailed", playback: { id: "pb-f" } });
    await expect(p).resolves.toBe(false);
  });

  it("treats state=failed on PlaybackFinished as not played", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-s" }));
    const p = ari.playAndWait("ch-s", "sound:x", 5000);
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-s", state: "failed" } });
    await expect(p).resolves.toBe(false);
  });

  it("assumes played when no event arrives before the timeout", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-t" }));
    const p = ari.playAndWait("ch-t", "sound:x", 2000);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(p).resolves.toBe(true);
  });

  it("keeps a newer interruptible playback registered for the channel", async () => {
    let n = 0;
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: `pb-${++n}` }));
    const a = ari.playAndWait("ch-n", "sound:a", 5000, { interruptible: true });
    await vi.advanceTimersByTimeAsync(0);
    const b = ari.playAndWait("ch-n", "sound:b", 5000, { interruptible: true });
    await vi.advanceTimersByTimeAsync(0);
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-1" } });
    await expect(a).resolves.toBe(true);
    // pb-2 is still the active one: a digit stops it
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-n" }, digit: "1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/playbacks/pb-2"))).toBe(true);
    await emitEvent({ type: "PlaybackFinished", playback: { id: "pb-2" } });
    await expect(b).resolves.toBe(true);
  });

  it("play returns null when the response has no id", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({}));
    await expect(ari.play("ch", "sound:x")).resolves.toBeNull();
  });
});

describe("music on hold", () => {
  it("startMoh posts the class and reports success", async () => {
    route((u) => u.includes("/moh"), () => new Response(null, { status: 204 }));
    await expect(ari.startMoh("ch-m", "jazz")).resolves.toBe(true);
    expect(calls.at(-1)!.url).toContain("/ari/channels/ch-m/moh?mohClass=jazz");
  });

  it("startMoh without a class uses the channel default", async () => {
    await expect(ari.startMoh("ch-m")).resolves.toBe(true);
    expect(calls.at(-1)!.url.endsWith("/ari/channels/ch-m/moh")).toBe(true);
  });

  it("startMoh reports false on refusal or network error", async () => {
    route((u) => u.includes("/moh"), () => new Response("x", { status: 404 }));
    await expect(ari.startMoh("ch-m")).resolves.toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    await expect(ari.startMoh("ch-m")).resolves.toBe(false);
  });

  it("stopMoh deletes and never throws", async () => {
    await ari.stopMoh("ch-m");
    expect(calls.at(-1)).toEqual({ url: expect.stringContaining("/ari/channels/ch-m/moh"), method: "DELETE" });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    await expect(ari.stopMoh("ch-m")).resolves.toBeUndefined();
  });
});

describe("setChannelVar", () => {
  it("encodes variable and value", async () => {
    await expect(ari.setChannelVar("ch-v", "CALLERID(num)", "a b&c")).resolves.toBe(true);
    expect(calls.at(-1)!.url).toContain("variable=CALLERID(num)&");
    expect(calls.at(-1)!.url).toContain("value=a%20b%26c");
  });

  it("returns false on refusal and on network error", async () => {
    route((u) => u.includes("/variable"), () => new Response("x", { status: 400 }));
    await expect(ari.setChannelVar("ch-v", "X", "1")).resolves.toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    await expect(ari.setChannelVar("ch-v", "X", "1")).resolves.toBe(false);
  });
});

describe("subscribeChannel", () => {
  it("subscribes the app to the channel event source", async () => {
    await ari.subscribeChannel("monosip-inbound", "ch-z");
    const c = calls.at(-1)!;
    expect(c.method).toBe("POST");
    expect(c.url).toContain("/ari/applications/monosip-inbound/subscription?eventSource=channel%3Ach-z");
  });

  it("swallows network errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    await expect(ari.subscribeChannel("a", "b")).resolves.toBeUndefined();
  });
});

describe("endpoints", () => {
  it("originateEndpointForExtension prefers the desk phone, else the softphone", async () => {
    route((u) => u.endsWith("/endpoints/PJSIP/101"), () => json({ state: "online" }));
    await expect(ari.originateEndpointForExtension("101")).resolves.toBe("PJSIP/101");
    routes = [];
    route((u) => u.endsWith("/endpoints/PJSIP/102"), () => json({ state: "offline" }));
    await expect(ari.originateEndpointForExtension("102")).resolves.toBe("PJSIP/102w");
  });

  it("endpointState merges desk and softphone, busy when either has a channel", async () => {
    route((u) => u.endsWith("/endpoints/PJSIP/103"), () => json({ state: "offline" }));
    route((u) => u.endsWith("/endpoints/PJSIP/103w"), () => json({ state: "online", channel_ids: ["c1"] }));
    await expect(ari.endpointState("103")).resolves.toEqual({ online: true, busy: true });
    await expect(ari.isEndpointOnline("103")).resolves.toBe(true);
  });

  it("an unknown or unreachable endpoint is offline", async () => {
    route((u) => u.includes("/endpoints/PJSIP/"), () => new Response("x", { status: 404 }));
    await expect(ari.endpointState("999")).resolves.toEqual({ online: false, busy: false });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    await expect(ari.endpointState("999")).resolves.toEqual({ online: false, busy: false });
  });

  it("listPjsipEndpoints returns the list, or [] on failure", async () => {
    route((u) => u.endsWith("/ari/endpoints/PJSIP"), () => json([{ resource: "101", state: "online" }]));
    await expect(ari.listPjsipEndpoints()).resolves.toEqual([{ resource: "101", state: "online" }]);
    routes = [];
    route((u) => u.endsWith("/ari/endpoints/PJSIP"), () => new Response("x", { status: 500 }));
    await expect(ari.listPjsipEndpoints()).resolves.toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
    await expect(ari.listPjsipEndpoints()).resolves.toEqual([]);
  });
});

describe("originateApp", () => {
  it("dials into a Stasis app with defaults and an optional channel id", async () => {
    route((u, m) => u.includes("/ari/channels?") && m === "POST", () => json({ id: "new-ch" }));
    await expect(
      ari.originateApp({ endpoint: "PJSIP/101", app: "monosip-flow", appArgs: "announce,a1", channelId: "fixed" }),
    ).resolves.toEqual({ id: "new-ch" });
    const u = new URL(calls.at(-1)!.url);
    expect(u.searchParams.get("timeout")).toBe("45");
    expect(u.searchParams.get("callerId")).toBe("MonoSIP");
    expect(u.searchParams.get("channelId")).toBe("fixed");
    expect(u.searchParams.get("appArgs")).toBe("announce,a1");
  });

  it("passes caller id and timeout, without a channel id", async () => {
    route((u, m) => u.includes("/ari/channels?") && m === "POST", () => json({}));
    await ari.originateApp({ endpoint: "PJSIP/1", app: "a", appArgs: "", callerId: "X <1>", timeout: 10 });
    const u = new URL(calls.at(-1)!.url);
    expect(u.searchParams.get("timeout")).toBe("10");
    expect(u.searchParams.get("callerId")).toBe("X <1>");
    expect(u.searchParams.has("channelId")).toBe(false);
  });

  it("throws with Asterisk's reason on refusal", async () => {
    route((u, m) => u.includes("/ari/channels?") && m === "POST", () => new Response("Allocation failed", { status: 500 }));
    await expect(ari.originateApp({ endpoint: "PJSIP/1", app: "a", appArgs: "" })).rejects.toThrow(
      "Originate failed: Allocation failed",
    );
  });
});

describe("edge shapes", () => {
  it("an interruptible playback that times out unregisters itself", async () => {
    route((u, m) => u.includes("/play?") && m === "POST", () => json({ id: "pb-to" }));
    const p = ari.playAndWait("ch-to", "sound:x", 1000, { interruptible: true });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBe(true);
    // No playback to stop any more: a digit is just buffered
    await emitEvent({ type: "ChannelDtmfReceived", channel: { id: "ch-to" }, digit: "1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/playbacks/"))).toBe(false);
  });

  it("StasisStart without application or args emits empty defaults", async () => {
    const fn = vi.fn();
    ari.on("stasisStart", fn);
    await emitEvent({ type: "StasisStart", channel: { id: "ch-ss" } });
    expect(fn).toHaveBeenCalledWith({ application: "", channel: { id: "ch-ss" }, args: [] });
    ari.off("stasisStart", fn);
  });

  it("poll lists live calls (no snoops) and keeps going when listing is refused", async () => {
    const fn = vi.fn();
    ari.on("calls", fn);
    route(
      (u) => u.endsWith("/ari/channels"),
      () =>
        json([
          { id: "c1", state: "Up" },
          { id: "c2", name: "PJSIP/101-0001", state: "Ring", caller: { number: "101" }, connected: { number: "102" }, creationtime: "t" },
          { id: "s1", name: "Snoop/c1-0001", state: "Up", dialplan: { app_name: "Stasis" } },
          { id: "s2", name: "Snoop/gone-0002", state: "Up", dialplan: { app_name: "Stasis", app_data: "monosip-flow,snoop-wait" } },
          { id: "s3", name: "Snoop/noid", state: "Up", dialplan: { app_name: "Stasis", app_data: "snoop-wait" } },
        ]),
    );
    await vi.advanceTimersByTimeAsync(5000);
    const listed = fn.mock.calls.at(-1)![0] as Array<{ id: string; tech: string; caller: string }>;
    expect(listed.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(listed[0]).toMatchObject({ name: "c1", caller: "", callee: "", tech: "c1" });
    expect(listed[1]).toMatchObject({ tech: "PJSIP", caller: "101", callee: "102", startedAt: "t" });
    // orphans whose target is gone are hung up
    const deleted = calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop());
    expect(deleted).toEqual(expect.arrayContaining(["s2", "s3"]));
    expect(deleted).not.toContain("s1");

    routes = [];
    route((u) => u.endsWith("/ari/channels"), () => new Response("x", { status: 500 }));
    fn.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fn).not.toHaveBeenCalled();
    ari.off("calls", fn);
  });

  it("hangupOrphanSnoops skips channels without a name", async () => {
    route((u, m) => u.endsWith("/ari/channels") && m === "GET", () => json([{ id: "x1" }, { id: "s9", name: "Snoop/a-1" }]));
    await expect(ari.hangupOrphanSnoops()).resolves.toBe(1);
  });

  it("record falls back to the requested name and gives up without a snoop id", async () => {
    route((u) => u.includes("/snoop?"), () => json({ id: "snp" }));
    route((u) => u.includes("/record?"), () => json({}));
    await expect(ari.record("ch-r", "rec-a")).resolves.toBe("rec-a");
    routes = [];
    route((u) => u.includes("/snoop?"), () => json({}));
    await expect(ari.record("ch-r", "rec-a")).resolves.toBeNull();
  });
});
