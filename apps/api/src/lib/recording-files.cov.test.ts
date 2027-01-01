import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The shared-volume paths (/data/recordings, /var/spool/asterisk/recording) are
 * remapped onto a temp dir so the sibling-path logic runs against real files.
 */
const fsMap = vi.hoisted(() => ({ root: "", statFails: new Set<string>() }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const map = (p: unknown) => {
    if (typeof p !== "string" || !fsMap.root) return p as string;
    if (p.startsWith("/data/recordings/")) return path.join(fsMap.root, "data", p.slice(17));
    if (p.startsWith("/var/spool/asterisk/recording/")) return path.join(fsMap.root, "spool", p.slice(30));
    return p;
  };
  const wrapped = {
    ...actual,
    existsSync: ((p: string) => actual.existsSync(map(p))) as typeof actual.existsSync,
    statSync: ((p: string, o?: unknown) => {
      if (fsMap.statFails.has(p)) throw new Error("EACCES");
      return actual.statSync(map(p), o as never);
    }) as typeof actual.statSync,
    unlinkSync: ((p: string) => actual.unlinkSync(map(p))) as typeof actual.unlinkSync,
    openSync: ((p: string, f?: unknown) => actual.openSync(map(p), f as never)) as typeof actual.openSync,
    readFileSync: ((p: string, o?: unknown) => actual.readFileSync(map(p), o as never)) as typeof actual.readFileSync,
  };
  return { ...wrapped, default: wrapped };
});

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough | null;
  kill: (signal?: string) => boolean;
};
const spawnPlan = vi.hoisted(() => ({
  steps: [] as Array<(child: FakeChild) => void>,
  calls: [] as Array<{ input: string; stdio: unknown[]; stdinData: Buffer[]; killed: string[] }>,
}));
vi.mock("node:child_process", () => ({
  spawn: (_cmd: string, args: string[], opts: { stdio: unknown[] }) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = opts.stdio[0] === "pipe" ? new PassThrough() : null;
    const call = {
      input: args[args.indexOf("-i") + 1]!,
      stdio: opts.stdio,
      stdinData: [] as Buffer[],
      killed: [] as string[],
    };
    child.kill = (signal = "SIGTERM") => {
      call.killed.push(signal);
      return true;
    };
    child.stdin?.on("data", (d: Buffer) => call.stdinData.push(d));
    spawnPlan.calls.push(call);
    const step = spawnPlan.steps.shift();
    setImmediate(() => step?.(child));
    return child;
  },
}));

import {
  browserWavBytes,
  deleteRecordingFile,
  locatedRecording,
  repairWavHeader,
  wavDurationSeconds,
} from "./recording-files.js";

function wav(opts: { rate?: number; channels?: number; bits?: number; format?: number; samples?: number; dataSize?: number } = {}) {
  const { rate = 8000, channels = 1, bits = 16, format = 1, samples = 8000 } = opts;
  const bytes = samples * channels * (bits / 8);
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(format, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * channels * (bits / 8), 28);
  buf.writeUInt16LE(channels * (bits / 8), 32);
  buf.writeUInt16LE(bits, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(opts.dataSize ?? bytes, 40);
  return buf;
}

let dir = "";
const file = (name: string, content: Buffer | string) => {
  const p = path.join(dir, name);
  writeFileSync(p, content);
  return p;
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "rec-cov-"));
  fsMap.root = dir;
  mkdirSync(path.join(dir, "data"));
  mkdirSync(path.join(dir, "spool"));
  fsMap.statFails.clear();
  spawnPlan.steps = [];
  spawnPlan.calls = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  fsMap.root = "";
});

describe("wavDurationSeconds", () => {
  it("returns 0 for a file shorter than a WAV header", () => {
    expect(wavDurationSeconds(file("short.wav", Buffer.alloc(43)))).toBe(0);
  });

  it("falls back to 8 kHz mono 16-bit when fmt fields are zero", () => {
    const b = wav({ samples: 16000 });
    b.writeUInt16LE(0, 22); // channels
    b.writeUInt32LE(0, 24); // rate
    b.writeUInt16LE(0, 34); // bits
    expect(wavDurationSeconds(file("zeros.wav", b))).toBe(2);
  });

  it("honours stereo / sample rate / bit depth and skips unknown chunks (word-aligned)", () => {
    const pcm = wav({ rate: 16000, channels: 2, bits: 16, samples: 48000 }); // 3 s
    const junk = Buffer.alloc(8 + 3 + 1);
    junk.write("LIST", 0);
    junk.writeUInt32LE(3, 4); // odd size → one pad byte
    const b = Buffer.concat([pcm.subarray(0, 36), junk, pcm.subarray(36)]);
    expect(wavDurationSeconds(file("stereo.wav", b))).toBe(3);
  });

  it("measures the bytes really present when the data size is 0 or past EOF", () => {
    expect(wavDurationSeconds(file("zero.wav", wav({ samples: 16000, dataSize: 0 })))).toBe(2);
    expect(wavDurationSeconds(file("past.wav", wav({ samples: 16000, dataSize: 0x7fffffff })))).toBe(2);
  });

  it("returns 0 when there is no data chunk", () => {
    const b = Buffer.from(wav({ samples: 8000 }).subarray(0, 44));
    b.fill(0, 36);
    expect(wavDurationSeconds(file("nodata.wav", b))).toBe(0);
  });

  it("returns 0 for a malformed fmt chunk instead of throwing", () => {
    const b = wav();
    b.writeUInt32LE(2, 16); // fmt chunk claims 2 bytes → field reads run past it
    expect(wavDurationSeconds(file("badfmt.wav", b))).toBe(0);
  });
});

describe("repairWavHeader", () => {
  it("leaves short or non-WAV buffers alone", () => {
    const short = Buffer.alloc(20, 1);
    repairWavHeader(short);
    expect(short.equals(Buffer.alloc(20, 1))).toBe(true);
    const mp3 = Buffer.alloc(100, 0xff);
    repairWavHeader(mp3);
    expect(mp3.equals(Buffer.alloc(100, 0xff))).toBe(true);
  });

  it("keeps correct sizes and stops at a chunk that runs past the buffer", () => {
    const ok = wav({ samples: 100 });
    const copy = Buffer.from(ok);
    repairWavHeader(ok);
    expect(ok.equals(copy)).toBe(true);

    const broken = wav({ samples: 100 });
    broken.writeUInt32LE(0xffffff, 16); // fmt chunk size > buffer
    broken.writeUInt32LE(0, 40);
    repairWavHeader(broken);
    expect(broken.readUInt32LE(40)).toBe(0); // never reached the data chunk
  });

  it("fixes a data size that runs past the end", () => {
    const b = wav({ samples: 100, dataSize: 99999 });
    repairWavHeader(b);
    expect(b.readUInt32LE(40)).toBe(200);
  });
});

describe("deleteRecordingFile / locatedRecording", () => {
  it("deletes the file and its sibling on the shared volume", () => {
    writeFileSync(path.join(dir, "data", "a.wav"), "x");
    writeFileSync(path.join(dir, "spool", "a.wav"), "x");
    deleteRecordingFile("/data/recordings/a.wav");
    expect(locatedRecording("/data/recordings/a.wav")).toBeNull();

    writeFileSync(path.join(dir, "data", "b.wav"), "x");
    writeFileSync(path.join(dir, "spool", "b.wav"), "x");
    deleteRecordingFile("/var/spool/asterisk/recording/b.wav");
    expect(locatedRecording("/var/spool/asterisk/recording/b.wav")).toBeNull();
  });

  it("ignores paths it cannot unlink (e.g. a directory)", () => {
    mkdirSync(path.join(dir, "data", "d.wav"));
    mkdirSync(path.join(dir, "spool", "d.wav"));
    expect(() => deleteRecordingFile("/data/recordings/d.wav")).not.toThrow();
    expect(locatedRecording("/data/recordings/d.wav")?.path).toBe("/data/recordings/d.wav");
    const other = path.join(dir, "plain-dir.wav");
    mkdirSync(other);
    expect(() => deleteRecordingFile(other)).not.toThrow();
  });

  it("finds a recording at its sibling path and reports size 0 when stat fails", () => {
    writeFileSync(path.join(dir, "spool", "c.wav"), "12345");
    expect(locatedRecording("/data/recordings/c.wav")).toEqual({ path: "/var/spool/asterisk/recording/c.wav", size: 5 });
    fsMap.statFails.add("/var/spool/asterisk/recording/c.wav");
    expect(locatedRecording("/data/recordings/c.wav")).toEqual({ path: "/var/spool/asterisk/recording/c.wav", size: 0 });
    expect(locatedRecording("")).toBeNull();
  });
});

describe("browserWavBytes", () => {
  const pcmOut = wav({ samples: 200 });
  const ok = (out: Buffer) => (c: FakeChild) => {
    c.stdout.write(out);
    setImmediate(() => c.emit("close", 0));
  };
  const fail = (code: number, stderr = "") => (c: FakeChild) => {
    if (stderr) c.stderr.write(stderr);
    setImmediate(() => c.emit("close", code));
  };

  it("pipes the repaired original through ffmpeg and returns PCM", async () => {
    const src = file("in.wav", wav({ samples: 100, dataSize: 0 }));
    spawnPlan.steps.push(ok(pcmOut));
    const out = await browserWavBytes(src);
    expect(out.equals(pcmOut)).toBe(true);
    expect(spawnPlan.calls).toHaveLength(1);
    expect(spawnPlan.calls[0]!.input).toBe("pipe:0");
    // ffmpeg got the repaired header (data size filled in).
    expect(Buffer.concat(spawnPlan.calls[0]!.stdinData).readUInt32LE(40)).toBe(200);
  });

  it("keeps the repaired original when the piped result is not PCM or too short", async () => {
    const src = file("in.wav", wav({ samples: 100 }));
    spawnPlan.steps.push(ok(wav({ samples: 100, format: 6 })));
    expect((await browserWavBytes(src)).equals(wav({ samples: 100 }))).toBe(true);
    spawnPlan.steps.push(ok(Buffer.alloc(50)));
    expect((await browserWavBytes(src)).equals(wav({ samples: 100 }))).toBe(true);
    expect(spawnPlan.calls).toHaveLength(2);
  });

  it("retries with the file path when piping fails", async () => {
    const src = file("in.wav", wav({ samples: 100 }));
    spawnPlan.steps.push(fail(1, "pipe: invalid data"), ok(pcmOut));
    expect((await browserWavBytes(src)).equals(pcmOut)).toBe(true);
    expect(spawnPlan.calls.map((c) => [c.input, c.stdio[0]])).toEqual([
      ["pipe:0", "pipe"],
      [src, "ignore"],
    ]);
  });

  it("returns the original when the file-path retry is not usable PCM", async () => {
    const src = file("in.wav", wav({ samples: 100 }));
    spawnPlan.steps.push(fail(1), ok(wav({ samples: 100, format: 49 })));
    expect((await browserWavBytes(src)).equals(wav({ samples: 100 }))).toBe(true);
  });

  it("returns the original when ffmpeg is missing or prints nothing", async () => {
    const src = file("in.wav", wav({ samples: 100 }));
    spawnPlan.steps.push(
      (c) => c.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" })),
      fail(0), // exit 0 with no output is still a failure
    );
    expect((await browserWavBytes(src)).equals(wav({ samples: 100 }))).toBe(true);
    expect(spawnPlan.calls).toHaveLength(2);
  });

  it("detects the PCM tag past leading chunks and rejects outputs without one", async () => {
    const pcm = wav({ samples: 100 });
    const src = file("in.wav", pcm);
    // LIST chunk before fmt: still PCM.
    const list = Buffer.alloc(12);
    list.write("LIST", 0);
    list.writeUInt32LE(4, 4);
    const withList = Buffer.concat([pcm.subarray(0, 12), list, pcm.subarray(12)]);
    spawnPlan.steps.push(ok(withList));
    expect((await browserWavBytes(src)).equals(withList)).toBe(true);

    // A chunk whose size runs past the buffer: no format tag.
    const runaway = Buffer.from(pcm);
    runaway.write("JUNK", 12);
    runaway.writeUInt32LE(0xffffff, 16);
    spawnPlan.steps.push(ok(runaway));
    expect((await browserWavBytes(src)).equals(pcm)).toBe(true);

    // Not RIFF at all.
    spawnPlan.steps.push(ok(Buffer.alloc(200, 0x41)));
    expect((await browserWavBytes(src)).equals(pcm)).toBe(true);

    // fmt header in the last 8 bytes: too short to read the tag; loop ends without one.
    const tail = Buffer.alloc(200);
    tail.write("RIFF", 0);
    tail.write("WAVE", 8);
    tail.write("JUNK", 12);
    tail.writeUInt32LE(200 - 12 - 8 - 8, 16);
    tail.write("fmt ", 192);
    tail.writeUInt32LE(0, 196);
    spawnPlan.steps.push(ok(tail));
    expect((await browserWavBytes(src)).equals(pcm)).toBe(true);
  });

  describe("a stuck or abandoned ffmpeg", () => {
    const hang = () => undefined;
    const spawned = () => new Promise<void>((resolve) => setImmediate(resolve));

    afterEach(() => {
      vi.useRealTimers();
    });

    it("is killed after the timeout, for the piped attempt and the file retry alike", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const src = file("in.wav", wav({ samples: 100 }));
      let first: FakeChild | undefined;
      spawnPlan.steps.push((c) => {
        first = c;
      }, hang);
      const pending = browserWavBytes(src);
      await spawned();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(spawnPlan.calls[0]!.killed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(spawnPlan.calls[0]!.killed).toEqual(["SIGKILL"]);
      // The killed child's exit arrives afterwards and changes nothing.
      first!.emit("close", null);
      await spawned();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(spawnPlan.calls[1]!.killed).toEqual(["SIGKILL"]);
      expect((await pending).equals(wav({ samples: 100 }))).toBe(true);
    });

    it("is killed when the caller aborts, and no retry is started", async () => {
      const src = file("in.wav", wav({ samples: 100 }));
      const ac = new AbortController();
      spawnPlan.steps.push(hang);
      const pending = browserWavBytes(src, ac.signal);
      await spawned();
      ac.abort();
      expect((await pending).equals(wav({ samples: 100 }))).toBe(true);
      expect(spawnPlan.calls).toHaveLength(1);
      expect(spawnPlan.calls[0]!.killed).toEqual(["SIGKILL"]);
    });

    it("is never started for a caller that is already gone", async () => {
      const src = file("in.wav", wav({ samples: 100 }));
      const ac = new AbortController();
      ac.abort();
      expect((await browserWavBytes(src, ac.signal)).equals(wav({ samples: 100 }))).toBe(true);
      expect(spawnPlan.calls).toHaveLength(0);
    });

    it("is killed when its output pipe fails", async () => {
      const src = file("in.wav", wav({ samples: 100 }));
      spawnPlan.steps.push((c) => c.stdout.emit("error", new Error("EPIPE")), ok(pcmOut));
      expect((await browserWavBytes(src)).equals(pcmOut)).toBe(true);
      expect(spawnPlan.calls[0]!.killed).toEqual(["SIGKILL"]);
      expect(spawnPlan.calls[1]!.killed).toEqual([]);
    });

    it("a finished run keeps no timer and ignores a late error or abort", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const src = file("in.wav", wav({ samples: 100 }));
      const ac = new AbortController();
      let child: FakeChild | undefined;
      spawnPlan.steps.push((c) => {
        child = c;
        ok(pcmOut)(c);
      });
      expect((await browserWavBytes(src, ac.signal)).equals(pcmOut)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      child!.emit("error", new Error("late"));
      ac.abort();
      expect(spawnPlan.calls[0]!.killed).toEqual([]);
    });
  });
});
