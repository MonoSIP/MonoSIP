import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  candidateType,
  EARLY_ICE_GRACE_MS,
  enableEarlyIceComplete,
  hasTurnServer,
  isUsableCandidate,
  type EarlyIceSdh,
} from "./early-ice";

const cand = (typ: string) =>
  ({ candidate: `candidate:1 1 udp 1 45.84.220.170 60778 typ ${typ} raddr 0.0.0.0 rport 0` }) as RTCIceCandidate;
const iceEvent = (c: RTCIceCandidate | null) => ({ candidate: c }) as RTCPeerConnectionIceEvent;
const gatherEvent = (state: RTCIceGatheringState) => ({ target: { iceGatheringState: state } }) as unknown as Event;

/** Mimics SIP.js: iceGatheringComplete() only resolves a wait that has begun. */
function fakeSdh() {
  let resolveWait: (() => void) | undefined;
  const original = vi.fn(
    (_restart?: boolean, _timeout?: number) => new Promise<void>((r) => (resolveWait = r)),
  );
  const sdh = {
    peerConnectionDelegate: undefined as EarlyIceSdh["peerConnectionDelegate"],
    iceGatheringComplete: vi.fn(() => {
      resolveWait?.();
      resolveWait = undefined;
    }),
    waitForIceGatheringComplete: original,
  };
  const wait = (restart = false) =>
    (sdh as unknown as { waitForIceGatheringComplete: (r?: boolean, t?: number) => Promise<void> })
      .waitForIceGatheringComplete(restart, 3000);
  return { sdh, wait, original };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("candidate helpers", () => {
  it("reads the candidate type", () => {
    expect(candidateType(cand("srflx").candidate)).toBe("srflx");
    expect(candidateType("garbage")).toBeNull();
  });

  it("counts srflx and relay, or only relay when TURN is wanted", () => {
    expect(isUsableCandidate(cand("srflx"), false)).toBe(true);
    expect(isUsableCandidate(cand("relay"), false)).toBe(true);
    expect(isUsableCandidate(cand("host"), false)).toBe(false);
    expect(isUsableCandidate(cand("srflx"), true)).toBe(false);
    expect(isUsableCandidate(cand("relay"), true)).toBe(true);
    expect(isUsableCandidate(null, false)).toBe(false);
    expect(isUsableCandidate({ candidate: "" } as RTCIceCandidate, false)).toBe(false);
  });

  it("spots TURN servers in string and array urls", () => {
    expect(hasTurnServer([{ urls: "stun:stun.example:3478" }])).toBe(false);
    expect(hasTurnServer([{ urls: "turns:turn.example:443" }])).toBe(true);
    expect(hasTurnServer([{ urls: ["stun:a", "TURN:b:3478"] }])).toBe(true);
    expect(hasTurnServer([])).toBe(false);
  });
});

describe("enableEarlyIceComplete", () => {
  it("finishes gathering a grace after the first srflx candidate", async () => {
    const { sdh, wait } = fakeSdh();
    enableEarlyIceComplete(sdh, { wantRelay: false });
    let done = false;
    void wait().then(() => (done = true));
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("host")));
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(false);

    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("srflx")));
    // A second srflx (another interface) does not push the deadline out.
    await vi.advanceTimersByTimeAsync(EARLY_ICE_GRACE_MS - 50);
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("srflx")));
    await vi.advanceTimersByTimeAsync(50);
    expect(done).toBe(true);
    expect(sdh.iceGatheringComplete).toHaveBeenCalledOnce();
  });

  it("with TURN, waits for a relay candidate", async () => {
    const { sdh, wait } = fakeSdh();
    enableEarlyIceComplete(sdh, { wantRelay: true, graceMs: 10 });
    let done = false;
    void wait().then(() => (done = true));
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("srflx")));
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("relay")));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(true);
  });

  it("finishes at once when the candidate came before SIP.js started waiting", async () => {
    const { sdh, wait, original } = fakeSdh();
    enableEarlyIceComplete(sdh, { wantRelay: false, graceMs: 10 });
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("srflx")));
    await vi.advanceTimersByTimeAsync(10); // fired with no waiter: a no-op
    let done = false;
    void wait().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(true);
    expect(original).toHaveBeenCalledWith(false, 3000);
  });

  it("an ICE restart needs a candidate from the new round", async () => {
    const { sdh, wait } = fakeSdh();
    enableEarlyIceComplete(sdh, { wantRelay: false, graceMs: 10 });
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("srflx")));
    let first = false;
    void wait().then(() => (first = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(first).toBe(true);

    let done = false;
    void wait(true).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("srflx")));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(true);
  });

  it("a new gathering round resets readiness; other states do not", async () => {
    const { sdh, wait } = fakeSdh();
    enableEarlyIceComplete(sdh, { wantRelay: false, graceMs: 10 });
    sdh.peerConnectionDelegate!.onicecandidate!(iceEvent(cand("srflx")));
    sdh.peerConnectionDelegate!.onicegatheringstatechange!(gatherEvent("complete"));
    await vi.advanceTimersByTimeAsync(10);
    let first = false;
    void wait().then(() => (first = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(first).toBe(true);

    sdh.peerConnectionDelegate!.onicegatheringstatechange!(gatherEvent("gathering"));
    sdh.peerConnectionDelegate!.onicegatheringstatechange!({ target: null } as unknown as Event);
    let second = false;
    void wait().then(() => (second = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(second).toBe(false);
  });

  it("keeps a delegate that was already set", () => {
    const { sdh } = fakeSdh();
    const onicecandidate = vi.fn();
    const onicegatheringstatechange = vi.fn();
    const onconnectionstatechange = vi.fn();
    sdh.peerConnectionDelegate = {
      onicecandidate,
      onicegatheringstatechange,
      ...({ onconnectionstatechange } as object),
    };
    enableEarlyIceComplete(sdh, { wantRelay: false });
    const ev = iceEvent(cand("host"));
    sdh.peerConnectionDelegate!.onicecandidate!(ev);
    const g = gatherEvent("gathering");
    sdh.peerConnectionDelegate!.onicegatheringstatechange!(g);
    expect(onicecandidate).toHaveBeenCalledWith(ev);
    expect(onicegatheringstatechange).toHaveBeenCalledWith(g);
    expect((sdh.peerConnectionDelegate as { onconnectionstatechange?: unknown }).onconnectionstatechange).toBe(
      onconnectionstatechange,
    );
  });
});
