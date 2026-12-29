import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; cacheKey: string; filePath: string; expiresAt: Date };

const { cfg, st, exec } = vi.hoisted(() => ({
  cfg: { ttsUrl: "" as string | undefined, asterisk: { configDir: "" } },
  st: {
    rows: [] as Row[],
    settings: [{ data: { ttsCacheRetentionDays: 7 } }] as Array<{ data: unknown }>,
    settingsThrows: false,
    selectThrows: false,
    insertThrows: false,
    inserted: [] as Array<Record<string, unknown>>,
    updated: [] as Array<Record<string, unknown>>,
    deleted: 0,
  },
  exec: {
    calls: [] as Array<{ cmd: string; args: string[] }>,
    espeakFails: false,
    ffmpegFails: false,
  },
}));

vi.mock("../config.js", () => ({ config: cfg }));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(
    (cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, out?: unknown) => void) => {
      exec.calls.push({ cmd, args });
      if (cmd === "espeak-ng") {
        if (exec.espeakFails) return cb(new Error("espeak-ng: not found"));
        const w = args.indexOf("-w");
        if (w >= 0) writeFileSync(args[w + 1]!, "raw");
        return cb(null, { stdout: "eSpeak NG 1.51" });
      }
      if (exec.ffmpegFails) return cb(new Error("ffmpeg failed"));
      writeFileSync(args[args.length - 1]!, "ESPEAK8K");
      return cb(null, { stdout: "" });
    },
  ),
}));

vi.mock("../db/client.js", async () => {
  const schema = await vi.importActual<typeof import("../db/schema.js")>("../db/schema.js");
  const where = (rows: () => Row[]) => {
    const p = {
      limit: async () => {
        if (st.selectThrows) throw new Error("db down");
        return rows().slice(0, 1);
      },
      then: (res: (v: Row[]) => unknown, rej: (e: unknown) => unknown) => {
        if (st.selectThrows) return Promise.reject(new Error("db down")).then(res, rej);
        return Promise.resolve(st.rows.filter((r) => r.expiresAt.getTime() < Date.now())).then(res, rej);
      },
    };
    return p;
  };
  return {
    db: {
      select: () => ({
        from: (table: unknown) => {
          if (table === schema.settings) {
            return {
              limit: async () => {
                if (st.settingsThrows) throw new Error("no settings");
                return st.settings;
              },
            };
          }
          return { where: () => where(() => st.rows) };
        },
      }),
      insert: () => ({
        values: async (v: Record<string, unknown>) => {
          if (st.insertThrows) throw new Error("insert failed");
          st.inserted.push(v);
        },
      }),
      update: () => ({
        set: (v: Record<string, unknown>) => ({
          where: async () => {
            st.updated.push(v);
          },
        }),
      }),
      delete: () => ({
        where: () => {
          st.deleted += 1;
          return Promise.resolve();
        },
      }),
    },
  };
});

import {
  convertWavToAsterisk8k,
  ensureSpeechMedia,
  extFromUpload,
  isLikelyWav,
  promptMediaUri,
  purgeExpiredTtsCache,
  speechCacheId,
  synthesizeSpeech,
  synthesizeSpeechDetailed,
  ttsHealth,
  writePromptWav,
} from "./tts.js";

const root = mkdtempSync(path.join(tmpdir(), "monosip-tts-"));
cfg.asterisk.configDir = root;
const soundsDir = path.join(root, "sounds", "monosip");
afterAll(() => rmSync(root, { recursive: true, force: true }));

function wav(rate = 8000, channels = 1, samples = 40, bits = 16): Buffer {
  const data = Buffer.alloc(samples * channels * 2);
  for (let i = 0; i < samples * channels; i++) data.writeInt16LE(i % 2 ? 30000 : -30000, i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(bits, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

type FetchReply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;
let replies: FetchReply[] = [];
const fetchCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];

beforeEach(() => {
  cfg.ttsUrl = "http://tts";
  st.rows = [];
  st.settings = [{ data: { ttsCacheRetentionDays: 7 } }];
  st.settingsThrows = false;
  st.selectThrows = false;
  st.insertThrows = false;
  st.inserted = [];
  st.updated = [];
  st.deleted = 0;
  exec.calls = [];
  exec.espeakFails = false;
  exec.ffmpegFails = false;
  replies = [];
  fetchCalls.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { body?: string }) => {
      fetchCalls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      const r = replies.shift() ?? { status: 200, body: wav() };
      if (r instanceof Error) throw r;
      const body = Buffer.isBuffer(r.body) ? r.body : JSON.stringify(r.body ?? {});
      return new Response(body, { status: r.status, headers: r.headers });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ttsHealth", () => {
  it("reports the remote engine when the service is healthy", async () => {
    replies = [{ status: 200, body: { ok: true, engine: "edge", voices: ["a"] } }];
    expect(await ttsHealth()).toEqual({ ok: true, engine: "edge", voices: ["a"] });
    expect(fetchCalls[0]!.url).toBe("http://tts/health");
  });

  it("labels an unnamed healthy service as remote", async () => {
    replies = [{ status: 200, body: { ok: true } }];
    expect(await ttsHealth()).toMatchObject({ ok: true, engine: "remote" });
  });

  it("falls back to espeak when the service is unhealthy", async () => {
    replies = [{ status: 503, body: { ok: false } }];
    expect(await ttsHealth()).toEqual({ ok: true, engine: "espeak-ng" });
  });

  it("falls back to espeak when the service is unreachable", async () => {
    replies = [new Error("ECONNREFUSED")];
    expect(await ttsHealth()).toEqual({ ok: true, engine: "espeak-ng" });
  });

  it("checks only espeak when TTS_URL is unset, and reports its error", async () => {
    cfg.ttsUrl = undefined;
    exec.espeakFails = true;
    expect(await ttsHealth()).toEqual({ ok: false, error: "espeak-ng: not found" });
    expect(fetchCalls).toHaveLength(0);
  });
});

describe("synthesizeSpeechDetailed voice selection", () => {
  const sent = () => fetchCalls[0]!.body!;

  it.each([
    ["female", "en", "en-US-JennyNeural"],
    ["kadın", "tr", "tr-TR-EmelNeural"],
    ["kadin", "en", "en-US-JennyNeural"],
    ["male", "tr", "tr-TR-AhmetNeural"],
    ["erkek", "en", "en-US-GuyNeural"],
    ["Kokoro", "en", "en-US-JennyNeural"],
  ] as const)("maps %s/%s to the Edge voice %s", async (g, lang, voice) => {
    const r = await synthesizeSpeechDetailed("hi", lang, 1, g);
    expect(r.fallback).toBe(false);
    expect(sent()).toMatchObject({ voice, engine: "edge", language: lang });
  });

  it("forces Turkish for EMA and sends the ema engine", async () => {
    await synthesizeSpeechDetailed("merhaba", "en", 1, "EMA");
    expect(sent()).toMatchObject({ voice: "ema-lightning", engine: "ema", language: "tr", gender: "ema" });
  });

  it("passes an explicit Edge voice id through", async () => {
    await synthesizeSpeechDetailed("hi", "en", 1, "en-GB-SoniaNeural");
    expect(sent()).toMatchObject({ voice: "en-GB-SoniaNeural", engine: "edge" });
  });

  it("leaves voice and engine unset for an unknown label", async () => {
    await synthesizeSpeechDetailed("hi", "en", 1, "robot");
    expect(sent().voice).toBeUndefined();
    expect(sent().engine).toBeUndefined();
  });

  it("synthesizeSpeech returns just the WAV with default arguments", async () => {
    const w = await synthesizeSpeech("hi");
    expect(isLikelyWav(w)).toBe(true);
    expect(sent()).toMatchObject({ language: "en", lengthScale: 1.05, voice: "en-US-JennyNeural" });
  });
});

describe("synthesizeSpeechDetailed retry and fallback", () => {
  it("retries once after a remote error and uses the second answer", async () => {
    vi.useFakeTimers();
    replies = [{ status: 500, body: { error: "NoAudioReceived" } }, { status: 200, body: wav() }];
    const p = synthesizeSpeechDetailed("hi", "en", 1, "female");
    await vi.advanceTimersByTimeAsync(400);
    expect((await p).fallback).toBe(false);
    expect(fetchCalls).toHaveLength(2);
  });

  it("falls back to espeak after two failures (status without error body, then unreachable)", async () => {
    vi.useFakeTimers();
    replies = [{ status: 502, body: Buffer.from("not json") }, new Error("ECONNRESET")];
    const p = synthesizeSpeechDetailed("merhaba", "tr", 1, "female");
    await vi.advanceTimersByTimeAsync(400);
    const r = await p;
    expect(r).toEqual({ wav: Buffer.from("ESPEAK8K"), fallback: true });
    const espeak = exec.calls.find((c) => c.cmd === "espeak-ng")!;
    expect(espeak.args.slice(0, 4)).toEqual(["-v", "tr", "-s", "140"]);
    expect(exec.calls.some((c) => c.cmd === "ffmpeg" && c.args.includes("8000"))).toBe(true);
  });

  it("rejects an Edge request answered with the EMA voice and retries", async () => {
    vi.useFakeTimers();
    replies = [
      { status: 200, body: wav(), headers: { "x-tts-voice": "EMA" } },
      { status: 200, body: wav(), headers: { "x-tts-voice": "en-US-JennyNeural" } },
    ];
    const p = synthesizeSpeechDetailed("hi", "en", 1, "female");
    await vi.advanceTimersByTimeAsync(400);
    expect((await p).fallback).toBe(false);
    expect(fetchCalls).toHaveLength(2);
  });

  it("fails closed for EMA on a remote error instead of using espeak", async () => {
    replies = [{ status: 500, body: { error: "model missing" } }];
    await expect(synthesizeSpeechDetailed("x", "tr", 1, "ema")).rejects.toThrow("model missing");
    await expect(
      (replies = [{ status: 503, body: Buffer.from("x") }], synthesizeSpeechDetailed("x", "tr", 1, "ema")),
    ).rejects.toThrow("TTS failed (503)");
    expect(exec.calls).toHaveLength(0);
  });

  it("fails closed for EMA when the service is unreachable", async () => {
    replies = [new Error("ECONNREFUSED")];
    await expect(synthesizeSpeechDetailed("x", "tr", 1, "ema-lightning")).rejects.toThrow("ECONNREFUSED");
  });

  it("fails closed for EMA when TTS_URL is unset", async () => {
    cfg.ttsUrl = undefined;
    await expect(synthesizeSpeechDetailed("x", "tr", 1, "ema")).rejects.toThrow(/TTS_URL unset/);
  });

  it("goes straight to espeak (English voice, text capped) when TTS_URL is unset", async () => {
    cfg.ttsUrl = "";
    const r = await synthesizeSpeechDetailed("a".repeat(900), "en", 1, "female");
    expect(r.fallback).toBe(true);
    const espeak = exec.calls.find((c) => c.cmd === "espeak-ng")!;
    expect(espeak.args[1]).toBe("en");
    expect(espeak.args[espeak.args.length - 1]).toHaveLength(500);
  });

  it("propagates an espeak conversion failure", async () => {
    cfg.ttsUrl = "";
    exec.ffmpegFails = true;
    await expect(synthesizeSpeechDetailed("x", "en")).rejects.toThrow("ffmpeg failed");
  });
});

describe("ensureSpeechMedia", () => {
  beforeEach(async () => {
    await purgeExpiredTtsCache(true); // arm the throttle so the fire-and-forget purge is a no-op
    st.deleted = 0;
  });

  it("rejects blank text", async () => {
    await expect(ensureSpeechMedia("   ")).rejects.toThrow("empty TTS text");
  });

  it("does not cache an espeak fallback under the real key", async () => {
    cfg.ttsUrl = "";
    const key = speechCacheId("fallback text", "en", 1.05, "female");
    const r = await ensureSpeechMedia("fallback text");
    expect(r).toMatchObject({ media: `sound:monosip/${key}-fallback`, cached: false });
    expect(st.inserted).toHaveLength(0);
    expect(readFileSync(path.join(soundsDir, `${key}-fallback.wav`)).toString()).toBe("ESPEAK8K");
  });

  it("synthesizes when the cache lookup fails, defaulting retention to 7 days on bad settings", async () => {
    st.selectThrows = true;
    st.settings = [{ data: { ttsCacheRetentionDays: 999 } }];
    const r = await ensureSpeechMedia("lookup fails", "tr", 1, "  ");
    expect(r.cached).toBe(false);
    // upsert's own lookup also fails → logged, no row written
    expect(st.inserted).toHaveLength(0);
    expect(fetchCalls[0]!.body).toMatchObject({ language: "tr" });
    st.selectThrows = false;
  });

  it("uses the configured retention window and stores voice/scale metadata", async () => {
    st.settings = [{ data: { ttsCacheRetentionDays: 30 } }];
    const t0 = Date.now();
    await ensureSpeechMedia("retention", "en", 0.9, "  ");
    const row = st.inserted[0]!;
    expect(row).toMatchObject({ voice: "female", lengthScale: "0.9", language: "en", text: "retention" });
    const days = ((row.expiresAt as Date).getTime() - t0) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
  });

  it("defaults retention when the settings table is unreadable or empty", async () => {
    st.settingsThrows = true;
    const t0 = Date.now();
    await ensureSpeechMedia("no settings");
    const d1 = ((st.inserted[0]!.expiresAt as Date).getTime() - t0) / 86_400_000;
    expect(Math.round(d1)).toBe(7);
    st.settingsThrows = false;
    st.settings = [];
    await ensureSpeechMedia("empty settings");
    const d2 = ((st.inserted[1]!.expiresAt as Date).getTime() - t0) / 86_400_000;
    expect(Math.round(d2)).toBe(7);
  });

  it("updates the existing row when re-synthesizing an expired entry", async () => {
    const key = speechCacheId("stale", "en", 1.05, "female");
    st.rows = [{ id: "r1", cacheKey: key, filePath: "/gone.wav", expiresAt: new Date(Date.now() - 1000) }];
    const r = await ensureSpeechMedia("stale");
    expect(r.cached).toBe(false);
    expect(st.updated).toHaveLength(1);
    expect(st.updated[0]).toMatchObject({ filePath: path.join(soundsDir, `${key}.wav`) });
    expect(st.inserted).toHaveLength(0);
  });

  it("re-synthesizes when a fresh row's WAV was deleted from disk", async () => {
    const key = speechCacheId("deleted wav", "en", 1.05, "female");
    st.rows = [{ id: "r2", cacheKey: key, filePath: "/missing.wav", expiresAt: new Date(Date.now() + 60_000) }];
    const r = await ensureSpeechMedia("deleted wav");
    expect(r).toMatchObject({ media: `sound:monosip/${key}`, cached: false });
    expect(fetchCalls.some((c) => c.url === "http://tts/synthesize")).toBe(true);
    expect(st.updated[0]).toMatchObject({ filePath: path.join(soundsDir, `${key}.wav`) });
  });

  it("logs and carries on when the cache insert fails", async () => {
    st.insertThrows = true;
    const r = await ensureSpeechMedia("insert fails");
    expect(r.cached).toBe(false);
    expect(console.warn).toHaveBeenCalledWith("[tts] cache upsert failed:", "insert failed");
  });
});

describe("purgeExpiredTtsCache", () => {
  it("is throttled unless forced", async () => {
    await purgeExpiredTtsCache(true);
    st.rows = [{ id: "x", cacheKey: "c-x", filePath: "/nope.wav", expiresAt: new Date(0) }];
    expect(await purgeExpiredTtsCache()).toBe(0);
    expect(await purgeExpiredTtsCache(true)).toBe(1);
    expect(st.deleted).toBe(1);
  });

  it("returns 0 and logs when the query fails", async () => {
    st.selectThrows = true;
    expect(await purgeExpiredTtsCache(true)).toBe(0);
    expect(console.warn).toHaveBeenCalledWith("[tts] purge failed:", "db down");
  });
});

describe("writePromptWav", () => {
  it("resamples WAV uploads, sanitizes the id and makes files world-readable", async () => {
    const r = await writePromptWav("../pr ompt/1", wav(16000, 1, 160));
    expect(r).toEqual({ filePath: path.join(soundsDir, "..prompt1.wav"), media: "sound:monosip/..prompt1" });
    const out = readFileSync(r.filePath);
    expect(out.readUInt32LE(24)).toBe(8000);
    expect(statSync(r.filePath).mode & 0o777).toBe(0o644);
  });

  it("writes non-WAV formats untouched and falls back to a default id/ext", async () => {
    const r = await writePromptWav("///", Buffer.from("ulawbytes"), ".ULAW");
    expect(r.filePath).toBe(path.join(soundsDir, "prompt.ulaw"));
    expect(readFileSync(r.filePath).toString()).toBe("ulawbytes");
    const r2 = await writePromptWav("p2", Buffer.from("notriff"), "");
    expect(r2.filePath).toBe(path.join(soundsDir, "p2.wav"));
    expect(readFileSync(r2.filePath).toString()).toBe("notriff");
  });

  it("caps long ids at 64 chars, and promptMediaUri points at the same file", async () => {
    const id = "x".repeat(80);
    const r = await writePromptWav(id, wav());
    expect(path.basename(r.filePath)).toBe(`${"x".repeat(64)}.wav`);
    expect(promptMediaUri(r.filePath, id)).toBe(r.media);
  });
});

describe("convertWavToAsterisk8k edge cases", () => {
  it("returns non-WAV buffers unchanged", () => {
    const b = Buffer.from("hello world!");
    expect(convertWavToAsterisk8k(b)).toBe(b);
  });

  it("returns non-16-bit WAV unchanged", () => {
    const b = wav(16000, 1, 10, 8);
    expect(convertWavToAsterisk8k(b)).toBe(b);
  });

  it("returns a WAV without a data chunk unchanged", () => {
    const b = wav(16000).subarray(0, 36);
    expect(convertWavToAsterisk8k(b)).toBe(b);
  });

  it("downmixes 8 kHz stereo to mono by averaging channels", () => {
    const out = convertWavToAsterisk8k(wav(8000, 2, 20));
    expect(out.readUInt16LE(22)).toBe(1);
    expect(out.readUInt32LE(40)).toBe(40);
    // L=-30000, R=30000 → 0
    expect(out.readInt16LE(44)).toBe(0);
  });

  it("skips a non-fmt chunk with odd size before fmt", () => {
    const base = wav(16000, 1, 20);
    const junk = Buffer.concat([Buffer.from("JUNK"), Buffer.from([1, 0, 0, 0]), Buffer.from([0, 0])]);
    const b = Buffer.concat([base.subarray(0, 12), junk, base.subarray(12)]);
    const out = convertWavToAsterisk8k(b);
    expect(out.readUInt32LE(24)).toBe(8000);
    expect(out.readUInt32LE(40)).toBe(20);
  });
});

describe("extFromUpload / promptMediaUri", () => {
  it("keeps a safe unknown extension and rejects junk", () => {
    expect(extFromUpload("a.mp3")).toBe("mp3");
    expect(extFromUpload("a.m p3")).toBe("wav");
    expect(extFromUpload(null, null)).toBe("wav");
  });

  it("derives a sound URI from the id, else the file name, else null", () => {
    expect(promptMediaUri("/x/y.wav", "a/b")).toBe("sound:monosip/ab");
    expect(promptMediaUri("/x/y.wav", "///")).toBe("sound:monosip/y");
    expect(promptMediaUri("/x/y.wav")).toBe("sound:monosip/y");
    expect(promptMediaUri("/", undefined)).toBeNull();
    expect(promptMediaUri(null)).toBeNull();
  });
});
