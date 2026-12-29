import { describe, expect, it } from "vitest";
import { decideAnnounceResult, extensionAnnounceWebRtcEndpoint } from "./announce-policy.js";

describe("announce-policy edges", () => {
  it("no WebRTC sibling for a missing or non-extension number", () => {
    expect(extensionAnnounceWebRtcEndpoint(null)).toBeNull();
    expect(extensionAnnounceWebRtcEndpoint("05321234567")).toBeNull();
    expect(extensionAnnounceWebRtcEndpoint("101")).toBe("PJSIP/101w");
  });

  it("an unanswered call without a dial reason reports no-answer", () => {
    expect(decideAnnounceResult({ mode: "dtmf", answered: false, played: false, digits: "1" })).toEqual({
      ok: false,
      reason: "no-answer",
      digits: null,
    });
  });
});
