/**
 * Finish ICE gathering as soon as a usable public candidate is in hand.
 *
 * Asterisk takes no trickle ICE, so SIP.js waits for gathering to *complete*
 * before it sends an offer or a 200 OK. Chrome only reports "complete" once
 * every STUN server has answered on every interface. One unreachable STUN
 * server (blocked UDP to Google), a VPN interface or IPv6 without a route
 * keeps it gathering forever, so every dial and every answer sat out the full
 * iceGatheringTimeout (5 s) — long enough for a queue to move on to the next
 * agent before the answer went out.
 *
 * With this, the SDP goes out a short grace after the first server-reflexive
 * candidate (or, when TURN is configured, the first relay candidate, so
 * clients behind a strict NAT still offer a relay path).
 */

/** The parts of SIP.js's web SessionDescriptionHandler this relies on. */
export interface EarlyIceSdh {
  peerConnectionDelegate?: {
    onicecandidate?: (event: RTCPeerConnectionIceEvent) => void;
    onicegatheringstatechange?: (event: Event) => void;
  };
  iceGatheringComplete(): void;
}

/** Upper bound when no usable candidate ever arrives (SIP.js default: 5000). */
export const ICE_GATHERING_TIMEOUT_MS = 3000;
/** Let the other interfaces' srflx/relay candidates land in the same SDP. */
export const EARLY_ICE_GRACE_MS = 200;

export function candidateType(candidate: string): string | null {
  return / typ (\w+)/.exec(candidate)?.[1] ?? null;
}

/** srflx or relay; only relay when TURN is configured. */
export function isUsableCandidate(candidate: RTCIceCandidate | null, wantRelay: boolean): boolean {
  if (!candidate?.candidate) return false;
  const typ = candidateType(candidate.candidate);
  return wantRelay ? typ === "relay" : typ === "srflx" || typ === "relay";
}

/** True when any ICE server is a TURN/TURNS server. */
export function hasTurnServer(iceServers: RTCIceServer[]): boolean {
  return iceServers.some((s) => [s.urls].flat().some((u) => /^turns?:/i.test(String(u))));
}

export function enableEarlyIceComplete(
  sdh: EarlyIceSdh,
  opts: { wantRelay: boolean; graceMs?: number },
): void {
  const graceMs = opts.graceMs ?? EARLY_ICE_GRACE_MS;
  // Whether the gathering round in progress already produced a usable candidate.
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finishSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      sdh.iceGatheringComplete();
    }, graceMs);
  };

  const prev = sdh.peerConnectionDelegate;
  sdh.peerConnectionDelegate = {
    ...prev,
    onicecandidate: (event) => {
      prev?.onicecandidate?.(event);
      if (!ready && isUsableCandidate(event.candidate, opts.wantRelay)) {
        ready = true;
        finishSoon();
      }
    },
    onicegatheringstatechange: (event) => {
      prev?.onicegatheringstatechange?.(event);
      // A new round (ICE restart on re-INVITE) must find its own candidate.
      if ((event.target as RTCPeerConnection | null)?.iceGatheringState === "gathering") ready = false;
    },
  };

  // Candidates can arrive before SIP.js starts waiting; iceGatheringComplete()
  // is a no-op without a waiter, so finish again once the wait has begun.
  const target = sdh as unknown as {
    waitForIceGatheringComplete: (restart?: boolean, timeout?: number) => Promise<void>;
  };
  const wait = target.waitForIceGatheringComplete.bind(sdh);
  target.waitForIceGatheringComplete = (restart, timeout) => {
    // An ICE restart waits for a fresh round: the old round's candidate does not count.
    if (restart) ready = false;
    const done = wait(restart, timeout);
    if (ready) finishSoon();
    return done;
  };
}
