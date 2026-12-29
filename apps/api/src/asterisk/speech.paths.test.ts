import { beforeEach, describe, expect, it, vi } from "vitest";

const log: string[] = [];

vi.mock("./ari.js", () => ({
  ari: {
    playAndWait: vi.fn(async (_ch: string, media: string) => {
      log.push(`play:${media}`);
      return true;
    }),
    playCollectDtmf: vi.fn(async (_ch: string, media: string) => {
      log.push(`collect:${media}`);
      return "1";
    }),
    waitDtmf: vi.fn(async () => "2"),
    hasBufferedDtmf: vi.fn(() => false),
    clearDtmfBuffer: vi.fn(),
  },
}));

vi.mock("../lib/tts.js", () => ({
  ensureSpeechMedia: vi.fn(async (text: string) => {
    log.push(`synth:${text}`);
    return { media: `m:${text}`, cached: true, ms: 1 };
  }),
}));

import { ari } from "./ari.js";
import { ensureSpeechMedia } from "../lib/tts.js";
import { speakChunked, speakThenCollectDigit, splitSpeech } from "./speech.js";

const TWO = "This is the first long sentence of the prompt. And this is the second long sentence here.";

beforeEach(() => {
  vi.clearAllMocks();
  log.length = 0;
  vi.mocked(ari.hasBufferedDtmf).mockReturnValue(false);
  vi.mocked(ensureSpeechMedia).mockImplementation(async (text: string) => {
    log.push(`synth:${text}`);
    return { media: `m:${text}`, cached: true, ms: 1 };
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("speakChunked — edge paths", () => {
  it("returns at once for empty text", async () => {
    await expect(speakChunked("ch", "   ", "en", "female")).resolves.toEqual({ played: false, interrupted: false, chunks: 0 });
    expect(ari.playAndWait).not.toHaveBeenCalled();
  });

  it("a digit already buffered before the first chunk skips the prompt and the beep", async () => {
    vi.mocked(ari.hasBufferedDtmf).mockReturnValue(true);
    const r = await speakChunked("ch", TWO, "en", "female", { interruptible: true });
    expect(r).toEqual({ played: false, interrupted: true, chunks: 2 });
    expect(ari.playAndWait).not.toHaveBeenCalled();
  });

  it("skips a chunk whose synthesis failed and beeps when nothing played", async () => {
    vi.mocked(ensureSpeechMedia).mockRejectedValue(new Error("tts down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = await speakChunked("ch", TWO, "en", "female");
    expect(r.played).toBe(false);
    expect(log).toEqual(["play:sound:beep"]);
    warn.mockRestore();
  });

  it("the fallback beep swallows a playback error", async () => {
    vi.mocked(ensureSpeechMedia).mockRejectedValue(new Error("tts down"));
    vi.mocked(ari.playAndWait).mockRejectedValueOnce(new Error("gone"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(speakChunked("ch", "Hello there my friend, welcome.", "en", "female")).resolves.toMatchObject({ played: false });
  });
});

describe("speakThenCollectDigit — edge paths", () => {
  it("waits for a digit when the text is empty", async () => {
    await expect(speakThenCollectDigit("ch", "", "en", "female", 1000)).resolves.toBe("2");
    expect(ari.waitDtmf).toHaveBeenCalledWith("ch", 1000);
  });

  it("waits for a digit when the last chunk could not be synthesized", async () => {
    vi.mocked(ensureSpeechMedia).mockRejectedValue(new Error("tts down"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(speakThenCollectDigit("ch", TWO, "en", "female", 1000)).resolves.toBe("2");
    expect(ari.playCollectDtmf).not.toHaveBeenCalled();
    expect(ari.playAndWait).not.toHaveBeenCalled();
  });

  it("stops and waits when an earlier chunk cannot play (caller gone)", async () => {
    vi.mocked(ari.playAndWait).mockResolvedValueOnce(false);
    await expect(speakThenCollectDigit("ch", TWO, "en", "female", 1000)).resolves.toBe("2");
    expect(ari.playCollectDtmf).not.toHaveBeenCalled();
  });

  it("a key buffered before a one-chunk prompt plays skips the prompt", async () => {
    vi.mocked(ari.hasBufferedDtmf).mockReturnValue(true);
    await expect(speakThenCollectDigit("ch", "Press one.", "en", "female", 1000)).resolves.toBe("2");
    expect(ari.waitDtmf).toHaveBeenCalledWith("ch", 1000);
    expect(ari.playCollectDtmf).not.toHaveBeenCalled();
  });

  it("clears type-ahead only when asked", async () => {
    await speakThenCollectDigit("ch", "One short line for the menu here.", "en", "female", 1000, { clear: true });
    expect(ari.clearDtmfBuffer).toHaveBeenCalledWith("ch");
    expect(log.at(-1)).toBe("collect:m:One short line for the menu here.");
  });
});

describe("splitSpeech — long sentences", () => {
  it("breaks an over-long sentence at commas and merges a short tail", () => {
    const long = `${"word ".repeat(15).trim()}, ${"more ".repeat(15).trim()}, end.`;
    const chunks = splitSpeech(long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length >= 28)).toBe(true);
    expect(chunks.join(" ")).toBe(long);
  });

  it("keeps a single short piece", () => {
    expect(splitSpeech("Hi.")).toEqual(["Hi."]);
  });
});
