import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const AST = "/var/lib/asterisk/sounds";

const { cfg, st } = vi.hoisted(() => ({
  cfg: { ttsUrl: "http://tts" as string | undefined, asterisk: { configDir: "" } },
  st: {
    queues: [] as Array<{ language: string | null; voice: string | null }>,
    queuesThrow: false,
    synth: [] as Array<{ text: string; lang: string; scale: number; voice?: string }>,
    failText: null as RegExp | null,
    fallbackText: null as RegExp | null,
    failVoice: null as string | null,
    astExists: false,
    astLinks: new Set<string>(),
    astCreated: [] as Array<{ target: string; link: string }>,
    symlinkError: null as NodeJS.ErrnoException | null,
    gate: null as Promise<void> | null,
  },
}));

vi.mock("../config.js", () => ({ config: cfg }));

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => (st.queuesThrow ? Promise.reject(new Error("db down")) : Promise.resolve(st.queues)),
    }),
  },
}));

vi.mock("./tts.js", () => ({
  synthesizeSpeechDetailed: vi.fn(async (text: string, lang: string, scale: number, voice?: string) => {
    if (st.gate) await st.gate;
    st.synth.push({ text, lang, scale, voice });
    if (st.failText?.test(text)) throw new Error(`synth failed: ${text}`);
    if (st.failVoice && voice === st.failVoice) throw new Error(`voice ${voice} down`);
    return { wav: Buffer.alloc(300, text.length % 256), fallback: Boolean(st.fallbackText?.test(text)) };
  }),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (p: string) => (p === "/var/lib/asterisk/sounds" ? st.astExists : actual.existsSync(p)),
    lstatSync: (p: string) => {
      if (String(p).startsWith("/var/lib/asterisk/sounds/")) {
        if (st.astLinks.has(String(p))) return {} as ReturnType<typeof actual.lstatSync>;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return actual.lstatSync(p);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    symlink: async (target: string, link: string) => {
      if (String(link).startsWith("/var/lib/asterisk/sounds/")) {
        st.astCreated.push({ target, link });
        if (link.endsWith("_fail")) throw new Error("EACCES");
        return;
      }
      if (st.symlinkError) throw st.symlinkError;
      return actual.symlink(target, link);
    },
  };
});

import { ensureQueueAnnounceSounds } from "./queue-announce-tts.js";

const tmpRoots: string[] = [];
function freshRoot(): string {
  const r = mkdtempSync(path.join(tmpdir(), "monosip-qtts-"));
  tmpRoots.push(r);
  cfg.asterisk.configDir = r;
  return path.join(r, "sounds");
}
afterAll(() => {
  for (const r of tmpRoots) rmSync(r, { recursive: true, force: true });
});

const PER_PACK = 11 + 29 + 30 + 30;

beforeEach(() => {
  cfg.ttsUrl = "http://tts";
  st.queues = [];
  st.queuesThrow = false;
  st.synth = [];
  st.failText = null;
  st.fallbackText = null;
  st.failVoice = null;
  st.astExists = false;
  st.astLinks = new Set();
  st.astCreated = [];
  st.symlinkError = null;
  st.gate = null;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("ensureQueueAnnounceSounds — base packs", () => {
  it("writes the TR and EN packs with sentences, digits and version stamps", async () => {
    const sounds = freshRoot();
    const r = await ensureQueueAnnounceSounds();
    expect(r).toEqual({ written: 2 * PER_PACK, skipped: 0 });

    expect(existsSync(path.join(sounds, "tr", "queue-callback-offer.wav"))).toBe(true);
    expect(existsSync(path.join(sounds, "en", "digits", "100.wav"))).toBe(true);
    expect(existsSync(path.join(sounds, "tr", "qhold", "30.wav"))).toBe(true);
    // TR follows PACK_VERSION; EN has no stamp
    expect(readFileSync(path.join(sounds, "tr", ".announce-version"), "utf8").trim()).toMatch(/v\d+$/);
    expect(existsSync(path.join(sounds, "tr", "qpos", ".version"))).toBe(true);
    expect(existsSync(path.join(sounds, "en", ".announce-version"))).toBe(false);

    const texts = st.synth.map((s) => s.text);
    expect(texts).toContain("Bekleyenler arasında 3. sıradasınız.");
    expect(texts).toContain("You are number one in the queue.");
    expect(texts).toContain("You are number 7 in the queue.");
    expect(texts).toContain("Tahmini bekleme süreniz yaklaşık 1 dakika.");
    expect(texts).toContain("Tahmini bekleme süreniz yaklaşık 5 dakika.");
    expect(texts).toContain("The estimated hold time is about 1 minute.");
    expect(texts).toContain("The estimated hold time is about 9 minutes.");
    expect(st.synth.find((s) => s.lang === "tr")!.scale).toBe(0.98);
    expect(st.synth.find((s) => s.lang === "en")!.scale).toBe(1);
    expect(st.synth.every((s) => s.voice === undefined)).toBe(true);

    // say_number digits/N in <pack>_ann → the full position sentence
    for (const lang of ["tr", "en"]) {
      const link = path.join(sounds, `${lang}_ann`, "digits", "20.wav");
      expect(readlinkSync(link)).toBe(path.join("..", "..", lang, "qpos", "20.wav"));
      expect(statSync(link).size).toBe(300);
      expect(existsSync(path.join(sounds, `${lang}_ann`, "digits", "21.wav"))).toBe(false);
    }
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`written=${2 * PER_PACK}`));
  });

  it("reuses cached clips on the next build and stays quiet", async () => {
    freshRoot();
    await ensureQueueAnnounceSounds();
    st.synth = [];
    vi.mocked(console.log).mockClear();
    expect(await ensureQueueAnnounceSounds()).toEqual({ written: 0, skipped: 2 * PER_PACK });
    expect(st.synth).toHaveLength(0);
    expect(console.log).not.toHaveBeenCalled();
  });

  it("re-synthesizes a truncated clip (≤200 bytes)", async () => {
    const sounds = freshRoot();
    await ensureQueueAnnounceSounds();
    writeFileSync(path.join(sounds, "en", "queue-thankyou.wav"), "tiny");
    st.synth = [];
    expect(await ensureQueueAnnounceSounds()).toEqual({ written: 1, skipped: 2 * PER_PACK - 1 });
    expect(st.synth.map((s) => s.text)).toEqual(["Thank you for your patience."]);
  });

  it("rebuilds the whole TR pack when its version stamp is stale, but not EN", async () => {
    const sounds = freshRoot();
    await ensureQueueAnnounceSounds();
    writeFileSync(path.join(sounds, "tr", ".announce-version"), "old\n");
    st.synth = [];
    expect(await ensureQueueAnnounceSounds()).toEqual({ written: PER_PACK, skipped: PER_PACK });
    expect(st.synth.every((s) => s.lang === "tr")).toBe(true);
  });

  it("keeps rebuilding a stale pack when an old clip cannot be removed", async () => {
    const sounds = freshRoot();
    // A directory where a clip should be: unlink fails, then the write fails and is logged
    for (const rel of ["queue-thankyou.wav", "digits/7.wav", "qpos/7.wav", "qhold/7.wav"]) {
      mkdirSync(path.join(sounds, "tr", rel), { recursive: true });
    }
    const r = await ensureQueueAnnounceSounds();
    expect(r.written).toBe(2 * PER_PACK - 4);
    expect(console.warn).toHaveBeenCalledWith("[queue-tts] tr/queue-thankyou:", expect.any(String));
    expect(console.warn).toHaveBeenCalledWith("[queue-tts] tr/qhold/7:", expect.any(String));
  });

  it("logs a failed clip and keeps building the rest of a base pack", async () => {
    const sounds = freshRoot();
    st.failText = /^(Önünüzde|sıfır|You are number 2 |The estimated hold time is about 2 )/;
    const r = await ensureQueueAnnounceSounds();
    expect(r.written).toBe(2 * PER_PACK - 4);
    expect(console.warn).toHaveBeenCalledWith("[queue-tts] tr/queue-thereare:", expect.any(String));
    expect(console.warn).toHaveBeenCalledWith("[queue-tts] tr/digits/0:", expect.any(String));
    expect(console.warn).toHaveBeenCalledWith("[queue-tts] en/qpos/2:", expect.any(String));
    expect(console.warn).toHaveBeenCalledWith("[queue-tts] en/qhold/2:", expect.any(String));
    expect(existsSync(path.join(sounds, "tr", "queue-thereare.wav"))).toBe(false);
  });

  it("does not cache an espeak fallback clip, so the next build retries the real voice", async () => {
    const sounds = freshRoot();
    st.fallbackText = /^Thank you for your patience\.$/;
    const r = await ensureQueueAnnounceSounds();
    expect(r.written).toBe(2 * PER_PACK - 1);
    expect(existsSync(path.join(sounds, "en", "queue-thankyou.wav"))).toBe(false);
    st.fallbackText = null;
    st.synth = [];
    expect((await ensureQueueAnnounceSounds()).written).toBe(1);
    expect(existsSync(path.join(sounds, "en", "queue-thankyou.wav"))).toBe(true);
  });
});

describe("ensureQueueAnnounceSounds — voice variants", () => {
  it("builds one pack per queue voice/language and links it for Asterisk", async () => {
    const sounds = freshRoot();
    st.astExists = true;
    st.astLinks.add(`${AST}/tr_male`); // already linked
    st.queues = [
      { language: "tr", voice: "male" },
      { language: null, voice: "ema-lightning" },
      { language: "en", voice: "female" },
      { language: "tr", voice: "male" },
    ];
    const r = await ensureQueueAnnounceSounds();
    expect(r.written).toBe(4 * PER_PACK);
    expect(readFileSync(path.join(sounds, "tr_male", ".announce-version"), "utf8")).toMatch(/v\d+/);
    expect(existsSync(path.join(sounds, "tr_ema", "qpos", "30.wav"))).toBe(true);
    expect(existsSync(path.join(sounds, "en_male"))).toBe(false);
    expect(st.synth.filter((s) => s.voice === "ema-lightning").every((s) => s.lang === "tr")).toBe(true);
    const links = st.astCreated.map((c) => path.basename(c.link)).sort();
    expect(links).toEqual(["en_ann", "tr_ann", "tr_ema", "tr_ema_ann", "tr_male_ann"]);
    expect(st.astCreated.find((c) => c.link.endsWith("/tr_ema"))!.target).toBe(path.join(sounds, "tr_ema"));
  });

  it("skips a variant whose voice fails without stamping it, and retries it next time", async () => {
    const sounds = freshRoot();
    st.queues = [{ language: "en", voice: "male" }];
    st.failVoice = "male";
    const r = await ensureQueueAnnounceSounds();
    expect(r.written).toBe(2 * PER_PACK);
    expect(console.warn).toHaveBeenCalledWith(
      "[queue-tts] en_male skipped (falls back to en):",
      "voice male down",
    );
    expect(existsSync(path.join(sounds, "en_male", ".announce-version"))).toBe(false);
    st.failVoice = null;
    expect((await ensureQueueAnnounceSounds()).written).toBe(PER_PACK);
  });

  it("aborts a variant pack on a failing digit, sentence or hold clip", async () => {
    for (const [re, label] of [
      [/^beş$/, "digits"],
      [/^Bekleyenler arasında 4\./, "qpos"],
      [/yaklaşık 4 dakika/, "qhold"],
    ] as const) {
      const sounds = freshRoot();
      st.queues = [{ language: "tr", voice: "male" }];
      st.failText = re;
      await ensureQueueAnnounceSounds();
      expect(existsSync(path.join(sounds, "tr_male", ".announce-version")), label).toBe(false);
      expect(console.warn).toHaveBeenCalledWith("[queue-tts] tr_male skipped (falls back to tr):", expect.any(String));
    }
  });

  it("treats an unreadable queues table as no variants", async () => {
    freshRoot();
    st.queuesThrow = true;
    expect((await ensureQueueAnnounceSounds()).written).toBe(2 * PER_PACK);
  });

  it("ignores a failing Asterisk-side symlink", async () => {
    const sounds = freshRoot();
    st.astExists = true;
    mkdirSync(path.join(sounds, "x_fail", "qpos"), { recursive: true });
    writeFileSync(path.join(sounds, "x_fail", "qpos", "1.wav"), "x");
    cfg.ttsUrl = undefined;
    await expect(ensureQueueAnnounceSounds()).resolves.toEqual({ written: 0, skipped: 0 });
  });
});

describe("ensureQueueAnnounceSounds — no TTS / position wiring", () => {
  it("only wires existing position sentences when TTS_URL is unset", async () => {
    const sounds = freshRoot();
    cfg.ttsUrl = undefined;
    mkdirSync(path.join(sounds, "tr", "qpos"), { recursive: true });
    writeFileSync(path.join(sounds, "tr", "qpos", "1.wav"), "x");
    mkdirSync(path.join(sounds, "en"), { recursive: true }); // no qpos → not wired
    mkdirSync(path.join(sounds, "old_ann", "qpos"), { recursive: true });
    writeFileSync(path.join(sounds, "old_ann", "qpos", "1.wav"), "x"); // *_ann never re-wired
    writeFileSync(path.join(sounds, "stray.wav"), "x"); // plain file ignored
    symlinkSync(path.join(sounds, "tr"), path.join(sounds, "tr_link")); // linked packs count

    expect(await ensureQueueAnnounceSounds()).toEqual({ written: 0, skipped: 0 });
    expect(st.synth).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledWith("[queue-tts] TTS_URL unset — skip announce pack");
    expect(readlinkSync(path.join(sounds, "tr_ann", "digits", "1.wav"))).toBe(path.join("..", "..", "tr", "qpos", "1.wav"));
    expect(existsSync(path.join(sounds, "tr_link_ann", "digits", "1.wav"))).toBe(true);
    expect(existsSync(path.join(sounds, "en_ann"))).toBe(false);
    expect(existsSync(path.join(sounds, "old_ann_ann"))).toBe(false);
  });

  it("returns quietly when the sounds root does not exist yet", async () => {
    freshRoot();
    cfg.ttsUrl = undefined;
    await expect(ensureQueueAnnounceSounds()).resolves.toEqual({ written: 0, skipped: 0 });
  });

  it("replaces a stale link or plain file in <pack>_ann/digits, keeping correct links", async () => {
    const sounds = freshRoot();
    cfg.ttsUrl = undefined;
    mkdirSync(path.join(sounds, "tr", "qpos"), { recursive: true });
    writeFileSync(path.join(sounds, "tr", "qpos", "1.wav"), "x");
    const digits = path.join(sounds, "tr_ann", "digits");
    mkdirSync(digits, { recursive: true });
    symlinkSync("../../tr/qpos/1.wav", path.join(digits, "1.wav")); // correct
    symlinkSync("../../tr/digits/2.wav", path.join(digits, "2.wav")); // stale
    writeFileSync(path.join(digits, "3.wav"), "plain");
    await ensureQueueAnnounceSounds();
    expect(readlinkSync(path.join(digits, "2.wav"))).toBe(path.join("..", "..", "tr", "qpos", "2.wav"));
    expect(lstatSync(path.join(digits, "3.wav")).isSymbolicLink()).toBe(true);
  });

  it("tolerates a link appearing concurrently (EEXIST) but surfaces other symlink errors", async () => {
    const sounds = freshRoot();
    cfg.ttsUrl = undefined;
    mkdirSync(path.join(sounds, "tr", "qpos"), { recursive: true });
    writeFileSync(path.join(sounds, "tr", "qpos", "1.wav"), "x");
    st.symlinkError = Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    await expect(ensureQueueAnnounceSounds()).resolves.toEqual({ written: 0, skipped: 0 });
    st.symlinkError = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    await expect(ensureQueueAnnounceSounds()).rejects.toThrow("EPERM");
    // a failed build does not wedge the queue for the next caller
    st.symlinkError = null;
    await expect(ensureQueueAnnounceSounds()).resolves.toEqual({ written: 0, skipped: 0 });
  });
});

describe("ensureQueueAnnounceSounds — serialization", () => {
  it("runs one build at a time", async () => {
    freshRoot();
    let release!: () => void;
    st.gate = new Promise<void>((r) => (release = r));
    const first = ensureQueueAnnounceSounds();
    const second = ensureQueueAnnounceSounds();
    await new Promise((r) => setTimeout(r, 20));
    expect(st.synth).toHaveLength(0);
    st.gate = null;
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.written).toBe(2 * PER_PACK);
    // the second build starts after the first finished, so everything is cached
    expect(b).toEqual({ written: 0, skipped: 2 * PER_PACK });
  });
});
