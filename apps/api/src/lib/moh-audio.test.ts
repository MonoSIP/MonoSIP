import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { cfg, ff } = vi.hoisted(() => ({
  cfg: { asterisk: { configDir: "" } },
  ff: {
    /** "ok" | "missing" (spawn error) | "broken" (-version exits 1) */
    probe: "ok" as "ok" | "missing" | "broken",
    /** "ok" writes the output file; "fail" exits 1 with stderr; "silent" exits 2 without stderr; "error" emits error */
    convert: "ok" as "ok" | "fail" | "silent" | "error",
    output: Buffer.from("converted-wav"),
    calls: [] as string[][],
    inputSeen: null as Buffer | null,
  },
}));

vi.mock("../config.js", () => ({ config: cfg }));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
  spawn: vi.fn((cmd: string, args: string[]) => {
    const p = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
    p.stderr = new EventEmitter();
    ff.calls.push([cmd, ...args]);
    setImmediate(() => {
      if (args[0] === "-version") {
        if (ff.probe === "missing") p.emit("error", new Error("ENOENT"));
        else p.emit("close", ff.probe === "ok" ? 0 : 1);
        return;
      }
      const input = args[args.indexOf("-i") + 1]!;
      ff.inputSeen = existsSync(input) ? readFileSync(input) : null;
      if (ff.convert === "error") {
        p.emit("error", new Error("spawn EPERM"));
      } else if (ff.convert === "fail") {
        p.stderr.emit("data", Buffer.from("Invalid data found"));
        p.emit("close", 1);
      } else if (ff.convert === "silent") {
        p.emit("close", 2);
      } else {
        writeFileSync(args[args.length - 1]!, ff.output);
        p.emit("close", 0);
      }
    });
    return p;
  }),
}));

import { audioErrorForClient, mohClassDir, promptAudioToWav, writeMohAudioFile } from "./moh-audio.js";

const root = mkdtempSync(path.join(tmpdir(), "monosip-moh-"));
cfg.asterisk.configDir = root;
afterAll(() => rmSync(root, { recursive: true, force: true }));

function wav(opts: { rate?: number; channels?: number; bits?: number; samples?: number; extraChunk?: boolean } = {}) {
  const rate = opts.rate ?? 8000;
  const channels = opts.channels ?? 1;
  const bits = opts.bits ?? 16;
  const samples = opts.samples ?? 64;
  const data = Buffer.alloc(samples * channels * (bits / 8));
  for (let i = 0; i < samples * channels && bits === 16; i++) data.writeInt16LE((i * 97) % 2000, i * 2);
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(rate, 12);
  fmt.writeUInt32LE(rate * channels * (bits / 8), 16);
  fmt.writeUInt16LE(channels * (bits / 8), 20);
  fmt.writeUInt16LE(bits, 22);
  // odd-sized LIST chunk exercises the pad byte skip
  const extra = opts.extraChunk ? Buffer.concat([Buffer.from("LIST"), Buffer.from([3, 0, 0, 0]), Buffer.from("abc\0")]) : Buffer.alloc(0);
  const dataHdr = Buffer.alloc(8);
  dataHdr.write("data", 0);
  dataHdr.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from("WAVE"), extra, fmt, dataHdr, data]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0);
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

beforeEach(() => {
  ff.probe = "ok";
  ff.convert = "ok";
  ff.calls = [];
  ff.inputSeen = null;
});

describe("mohClassDir", () => {
  it("gives each class its own directory in the shared moh root", () => {
    expect(mohClassDir("lobby")).toBe(path.join(root, "moh", "lobby"));
    const dir = mohClassDir("on hold/../x");
    expect(path.dirname(dir)).toBe(path.join(root, "moh"));
    expect(path.basename(dir)).toMatch(/^on_hold_\.\._x~[0-9a-f]{16}$/);
    expect(dir).not.toBe(mohClassDir("on_hold_.._x"));
    expect(mohClassDir("")).toBe(path.join(root, "moh", "default"));
  });
});

describe("promptAudioToWav", () => {
  it("resamples WAV in-process without ffmpeg", async () => {
    const out = await promptAudioToWav(wav({ rate: 16000, samples: 160 }), "wav");
    expect(out.readUInt32LE(24)).toBe(8000);
    expect(ff.calls).toHaveLength(0);
  });

  it("refuses non-WAV uploads when ffmpeg is missing", async () => {
    ff.probe = "missing";
    await expect(promptAudioToWav(Buffer.from("ID3mp3"), "mp3")).rejects.toThrow(/needs ffmpeg/);
  });

  it("refuses when ffmpeg exists but -version fails", async () => {
    ff.probe = "broken";
    await expect(promptAudioToWav(Buffer.from("ID3mp3"), "mp3")).rejects.toThrow(/needs ffmpeg/);
  });

  it("transcodes via ffmpeg into 8 kHz mono PCM and cleans the temp dir", async () => {
    const out = await promptAudioToWav(Buffer.from("ID3mp3"), ".mp3");
    expect(out.toString()).toBe("converted-wav");
    const conv = ff.calls.find((c) => c[1] === "-y")!;
    expect(conv.slice(4)).toEqual(["-ac", "1", "-ar", "8000", "-c:a", "pcm_s16le", conv[conv.length - 1]]);
    expect(path.basename(conv[3]!)).toBe("in.mp3");
    expect(ff.inputSeen?.toString()).toBe("ID3mp3");
    expect(existsSync(path.dirname(conv[3]!))).toBe(false);
  });

  it("uses a .bin input name when the extension is empty or junk", async () => {
    await promptAudioToWav(Buffer.from("x"), "/..");
    const conv = ff.calls.find((c) => c[1] === "-y")!;
    expect(path.basename(conv[3]!)).toBe("in.bin");
  });

  it("surfaces ffmpeg's stderr tail on failure and still removes the temp dir", async () => {
    ff.convert = "fail";
    await expect(promptAudioToWav(Buffer.from("x"), "ogg")).rejects.toThrow("Invalid data found");
    const conv = ff.calls.find((c) => c[1] === "-y")!;
    expect(existsSync(path.dirname(conv[3]!))).toBe(false);
  });

  it("reports the exit code when ffmpeg fails without stderr", async () => {
    ff.convert = "silent";
    await expect(promptAudioToWav(Buffer.from("x"), "ogg")).rejects.toThrow("ffmpeg exit 2");
  });

  it("rejects when ffmpeg cannot be spawned for the conversion", async () => {
    ff.convert = "error";
    await expect(promptAudioToWav(Buffer.from("x"), "ogg")).rejects.toThrow("spawn EPERM");
  });
});

describe("writeMohAudioFile", () => {
  it("stores an Asterisk-friendly WAV as-is", async () => {
    const buf = wav({ extraChunk: true });
    const r = await writeMohAudioFile("default", "My Song!.wav", buf);
    expect(r).toEqual({ file: "My_Song_.wav", converted: false, path: path.join(root, "moh", "default", "My_Song_.wav") });
    expect(readFileSync(r.path).equals(buf)).toBe(true);
    expect(ff.calls).toHaveLength(0);
  });

  it("detects a friendly WAV by magic even without a .wav name", async () => {
    const r = await writeMohAudioFile("default", "noext", wav());
    expect(r.converted).toBe(false);
    expect(r.file).toBe("noext.wav");
  });

  it("falls back to 'moh' when the name has no usable base", async () => {
    const r = await writeMohAudioFile("default", ".wav", wav());
    expect(r.file).toBe("moh.wav");
  });

  it("transcodes an MP3 through ffmpeg and removes the temp upload", async () => {
    const r = await writeMohAudioFile("jazz", "track.MP3", Buffer.from("ID3data"));
    expect(r).toMatchObject({ file: "track.wav", converted: true });
    expect(readFileSync(r.path).toString()).toBe("converted-wav");
    expect(ff.inputSeen?.toString()).toBe("ID3data");
    expect(readdirSync(path.dirname(r.path)).filter((f) => f.startsWith(".upload-"))).toEqual([]);
  });

  it("names the temp upload .bin when the original has no extension", async () => {
    await writeMohAudioFile("jazz", "", Buffer.from("raw"));
    const conv = ff.calls.find((c) => c[1] === "-y")!;
    expect(conv[3]).toMatch(/\.upload-\d+-moh\.bin$/);
  });

  it("keeps the temp upload inside the class dir for an extension with path separators", async () => {
    const r = await writeMohAudioFile("jazz", "evil.m/p3", Buffer.from("raw"));
    const conv = ff.calls.find((c) => c[1] === "-y")!;
    expect(path.dirname(conv[3]!)).toBe(path.dirname(r.path));
    expect(r.converted).toBe(true);
  });

  it("transcodes a 44.1 kHz stereo WAV via ffmpeg when available", async () => {
    const r = await writeMohAudioFile("jazz", "stereo.wav", wav({ rate: 44100, channels: 2 }));
    expect(r.converted).toBe(true);
    expect(ff.calls.some((c) => c[1] === "-y")).toBe(true);
  });

  it("removes the temp upload even when ffmpeg fails", async () => {
    ff.convert = "fail";
    await expect(writeMohAudioFile("broken", "a.ogg", Buffer.from("x"))).rejects.toThrow("Invalid data");
    expect(readdirSync(mohClassDir("broken")).filter((f) => f.startsWith(".upload-"))).toEqual([]);
  });

  it("resamples a WAV in-process when ffmpeg is missing", async () => {
    ff.probe = "missing";
    const r = await writeMohAudioFile("nof", "hi.wav", wav({ rate: 16000, samples: 320 }));
    expect(r.converted).toBe(true);
    const out = readFileSync(r.path);
    expect(out.readUInt32LE(24)).toBe(8000);
    expect(out.readUInt32LE(40)).toBe(320);
  });

  it("reports converted=false when the in-process path leaves an 8-bit WAV untouched", async () => {
    ff.probe = "missing";
    const buf = wav({ bits: 8 });
    const r = await writeMohAudioFile("nof", "low.wav", buf);
    expect(r.converted).toBe(false);
    expect(readFileSync(r.path).equals(buf)).toBe(true);
  });

  it("rejects non-WAV uploads when ffmpeg is missing", async () => {
    ff.probe = "missing";
    await expect(writeMohAudioFile("nof", "a.mp3", Buffer.from("ID3"))).rejects.toThrow(/Unsupported audio format/);
  });

  it("treats a .wav-named file without a RIFF header as needing conversion", async () => {
    ff.probe = "missing";
    await expect(writeMohAudioFile("nof", "fake.wav", Buffer.from("not riff"))).rejects.toThrow(/Unsupported/);
  });

  it("treats a header-only WAV (<44 bytes) as needing conversion", async () => {
    const tiny = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")]);
    const r = await writeMohAudioFile("tiny", "t.wav", tiny);
    expect(r.converted).toBe(true);
  });

  it("treats a WAV without a fmt chunk as needing conversion", async () => {
    const noFmt = Buffer.alloc(48);
    noFmt.write("RIFF", 0);
    noFmt.write("WAVE", 8);
    noFmt.write("JUNK", 12);
    noFmt.writeUInt32LE(28, 16);
    const r = await writeMohAudioFile("nofmt", "n.wav", noFmt);
    expect(r.converted).toBe(true);
  });
});

describe("audioErrorForClient", () => {
  it("keeps ffmpeg output and server paths out of the reply, and in the log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    ff.convert = "fail";
    const failure = await promptAudioToWav(Buffer.from("x"), "ogg").catch((e: Error) => e);
    expect((failure as Error).message).toContain("Invalid data found");
    expect(audioErrorForClient(failure)).toBe("This file is not usable audio");
    expect(audioErrorForClient(new Error("ENOENT: no such file, open '/data/asterisk/moh/x/a.wav'"))).toBe(
      "This file is not usable audio",
    );
    expect(warn).toHaveBeenCalledWith("[audio] upload not stored:", failure);
    warn.mockRestore();
  });

  it("passes on a refusal that was written for the uploader", async () => {
    ff.probe = "missing";
    const refusal = await promptAudioToWav(Buffer.from("ID3mp3"), "mp3").catch((e: Error) => e);
    expect(audioErrorForClient(refusal)).toMatch(/needs ffmpeg/);
    const moh = await writeMohAudioFile("nope", "a.mp3", Buffer.from("ID3mp3")).catch((e: Error) => e);
    expect(audioErrorForClient(moh)).toMatch(/Unsupported audio format without ffmpeg/);
  });
});
