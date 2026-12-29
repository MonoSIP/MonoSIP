import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { cfg, fsCalls } = vi.hoisted(() => ({
  cfg: { asterisk: { configDir: "" } },
  fsCalls: { failMkdir: 0, writes: 0 },
}));

vi.mock("../config.js", () => ({ config: cfg }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: vi.fn(async (...args: Parameters<typeof actual.mkdir>) => {
      if (fsCalls.failMkdir > 0) {
        fsCalls.failMkdir -= 1;
        throw new Error("EACCES");
      }
      return actual.mkdir(...args);
    }),
    writeFile: vi.fn(async (...args: Parameters<typeof actual.writeFile>) => {
      fsCalls.writes += 1;
      return actual.writeFile(...args);
    }),
  };
});

import { silenceMedia, silenceWav } from "./silence.js";

const root = mkdtempSync(path.join(tmpdir(), "monosip-silence-"));
cfg.asterisk.configDir = root;

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  fsCalls.failMkdir = 0;
  fsCalls.writes = 0;
});

describe("silenceWav", () => {
  it("builds a valid 8 kHz mono 16-bit PCM header sized for the duration", () => {
    const wav = silenceWav(250);
    const samples = 2000;
    expect(wav.length).toBe(44 + samples * 2);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(36 + samples * 2);
    expect(wav.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(wav.readUInt32LE(28)).toBe(16000);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.toString("ascii", 36, 40)).toBe("data");
    expect(wav.readUInt32LE(40)).toBe(samples * 2);
  });

  it("dithers ±1 LSB so the clip is never digital zero", () => {
    const wav = silenceWav(1);
    expect(wav.readInt16LE(44)).toBe(-1);
    expect(wav.readInt16LE(46)).toBe(1);
  });

  it("produces an empty data chunk for 0 ms", () => {
    expect(silenceWav(0).length).toBe(44);
  });
});

describe("silenceMedia", () => {
  it("writes the clip once and returns its sound: URI", async () => {
    const uri = await silenceMedia(300);
    expect(uri).toBe("sound:monosip/silence-300");
    const file = path.join(root, "sounds", "monosip", "silence-300.wav");
    expect(readFileSync(file).equals(silenceWav(300))).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(await silenceMedia(300)).toBe(uri);
    expect(fsCalls.writes).toBe(1);
  });

  it("reuses a clip already on disk without rewriting it", async () => {
    const dir = path.join(root, "sounds", "monosip");
    await silenceMedia(300); // ensure dir
    writeFileSync(path.join(dir, "silence-777.wav"), "x");
    fsCalls.writes = 0;
    expect(await silenceMedia(777)).toBe("sound:monosip/silence-777");
    expect(fsCalls.writes).toBe(0);
    expect(readFileSync(path.join(dir, "silence-777.wav"), "utf8")).toBe("x");
  });

  it("forgets a failed write so the next call retries", async () => {
    fsCalls.failMkdir = 1;
    await expect(silenceMedia(123)).rejects.toThrow("EACCES");
    await Promise.resolve();
    expect(await silenceMedia(123)).toBe("sound:monosip/silence-123");
    expect(statSync(path.join(root, "sounds", "monosip", "silence-123.wav")).size).toBe(
      silenceWav(123).length,
    );
  });
});
