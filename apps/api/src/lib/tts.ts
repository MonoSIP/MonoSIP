import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq, lt } from "drizzle-orm";
import { SettingsSchema } from "@monosip/shared";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { settings, ttsCache } from "../db/schema.js";

const execFileAsync = promisify(execFile);

let lastPurgeAt = 0;
const PURGE_INTERVAL_MS = 5 * 60_000;

export type TtsLanguage = "en" | "tr";

export async function ttsHealth(): Promise<{
  ok: boolean;
  engine?: string;
  voices?: unknown;
  error?: string;
}> {
  if (config.ttsUrl) {
    try {
      const res = await fetch(`${config.ttsUrl}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      const body = (await res.json()) as { ok?: boolean; engine?: string; voices?: unknown };
      if (res.ok && body.ok) {
        return { ok: true, engine: body.engine ?? "remote", voices: body.voices };
      }
    } catch {
      /* fall through to espeak */
    }
  }
  try {
    await execFileAsync("espeak-ng", ["--version"], { timeout: 3000 });
    return { ok: true, engine: "espeak-ng" };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Last-resort fallback when embedded TTS (127.0.0.1:5500) is unreachable. */
async function synthesizeWithEspeak(text: string, language: TtsLanguage): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "monosip-tts-"));
  const raw = path.join(dir, "raw.wav");
  const out = path.join(dir, "8k.wav");
  try {
    const voice = language === "tr" ? "tr" : "en";
    await execFileAsync(
      "espeak-ng",
      ["-v", voice, "-s", "140", "-w", raw, text.slice(0, 500)],
      { timeout: 30_000 },
    );
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", raw, "-ac", "1", "-ar", "8000", "-sample_fmt", "s16", out],
      { timeout: 30_000 },
    );
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function isEmaVoice(v: string): boolean {
  const g = v.toLowerCase();
  return g === "ema" || g === "ema-lightning";
}

/** Explicit offline neural voices must not silently degrade to robotic espeak. */
function isFailClosedVoice(v: string): boolean {
  return isEmaVoice(v);
}

export async function synthesizeSpeech(
  text: string,
  language: TtsLanguage = "en",
  lengthScale = 1.05,
  genderOrVoice: string = "female",
): Promise<Buffer> {
  return (await synthesizeSpeechDetailed(text, language, lengthScale, genderOrVoice)).wav;
}

/** Like synthesizeSpeech, but says whether the robotic espeak fallback produced the audio. */
export async function synthesizeSpeechDetailed(
  text: string,
  language: TtsLanguage = "en",
  lengthScale = 1.05,
  genderOrVoice: string = "female",
): Promise<{ wav: Buffer; fallback: boolean }> {
  // "kokoro" (English offline model, removed) may still be stored on old flows,
  // prompts or settings: it plays as the default female Edge voice.
  const g = genderOrVoice.toLowerCase() === "kokoro" ? "female" : genderOrVoice.toLowerCase();
  // EMA is Turkish-only — force lang so a mismatched UI choice does not 500
  // inside the TTS service and then fall through to espeak.
  const lang: TtsLanguage = isEmaVoice(g) ? "tr" : language;
  let voice: string | undefined;
  // Male and female are Edge voices. Sending the engine stops a TTS service
  // whose default is EMA from speaking those requests with EMA.
  let engine: "edge" | "ema" | undefined;
  if (isEmaVoice(g)) {
    voice = "ema-lightning";
    engine = "ema";
  } else if (g === "male" || g === "erkek") {
    voice = lang === "tr" ? "tr-TR-AhmetNeural" : "en-US-GuyNeural";
    engine = "edge";
  } else if (g === "female" || g === "kadin" || g === "kadın") {
    voice = lang === "tr" ? "tr-TR-EmelNeural" : "en-US-JennyNeural";
    engine = "edge";
  } else if (genderOrVoice.includes("-")) {
    voice = genderOrVoice;
    engine = "edge"; // EMA ids were matched above
  }
  if (config.ttsUrl) {
    // Edge sometimes answers one request with NoAudioReceived; a second try usually
    // speaks. Without it that sentence went to espeak (robotic) for good.
    for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${config.ttsUrl}/synthesize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, language: lang, lengthScale, voice, gender: g, engine }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) {
        const used = (res.headers.get("x-tts-voice") || "").toLowerCase();
        if (engine === "edge" && isEmaVoice(used)) {
          throw new Error(`TTS returned ${used} for ${g}`);
        }
        return { wav: Buffer.from(await res.arrayBuffer()), fallback: false };
      }
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      console.warn(`[tts] remote failed (try ${attempt}):`, err.error ?? res.status);
      if (isFailClosedVoice(g)) {
        throw new Error(err.error ?? `TTS failed (${res.status})`);
      }
    } catch (e) {
      if (isFailClosedVoice(g)) throw e;
      console.warn(`[tts] remote unreachable (try ${attempt}):`, (e as Error).message);
    }
    if (attempt === 1) await new Promise((r) => setTimeout(r, 400));
    }
  } else if (isFailClosedVoice(g)) {
    throw new Error("EMA TTS unavailable: TTS_URL unset");
  }
  return { wav: await synthesizeWithEspeak(text, lang), fallback: true };
}

/** Content-addressed cache id for live IVR speech (stable across calls/retries). */
export function speechCacheId(
  text: string,
  language: TtsLanguage,
  lengthScale: number,
  genderOrVoice: string,
): string {
  const digest = createHash("sha1")
    .update(`${language}|${lengthScale}|${genderOrVoice}|${text}`)
    .digest("hex")
    .slice(0, 24);
  return `c-${digest}`;
}

async function ttsCacheRetentionDays(): Promise<number> {
  try {
    const [row] = await db.select().from(settings).limit(1);
    const parsed = SettingsSchema.partial().safeParse(row?.data ?? {});
    const days = parsed.success ? parsed.data.ttsCacheRetentionDays : undefined;
    if (typeof days === "number" && days >= 1 && days <= 90) return days;
  } catch {
    /* defaults */
  }
  return 7;
}

function expiresFromNow(retentionDays: number): Date {
  return new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000);
}

/** Delete expired TTS cache rows and their WAV files. Throttled to every 5 minutes. */
export async function purgeExpiredTtsCache(force = false): Promise<number> {
  const now = Date.now();
  if (!force && now - lastPurgeAt < PURGE_INTERVAL_MS) return 0;
  lastPurgeAt = now;
  try {
    const expired = await db.select().from(ttsCache).where(lt(ttsCache.expiresAt, new Date()));
    for (const row of expired) {
      await unlink(row.filePath).catch(() => undefined);
      await db.delete(ttsCache).where(eq(ttsCache.id, row.id)).catch(() => undefined);
    }
    return expired.length;
  } catch (e) {
    console.warn("[tts] purge failed:", (e as Error).message);
    return 0;
  }
}

/**
 * Synthesize once and reuse the WAV on disk (+ DB metadata / expiry).
 * Live IVR was re-synthesizing on every announce/menu (~8–16s); cache makes hits instant.
 */
export async function ensureSpeechMedia(
  text: string,
  language: TtsLanguage = "en",
  lengthScale = 1.05,
  genderOrVoice: string = "female",
): Promise<{ media: string; cached: boolean; ms: number }> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty TTS text");
  void purgeExpiredTtsCache();

  const cacheKey = speechCacheId(trimmed, language, lengthScale, genderOrVoice);
  const voice = genderOrVoice.trim() || "female";
  const scaleStr = String(lengthScale);
  const t0 = Date.now();
  const now = new Date();

  try {
    const [row] = await db.select().from(ttsCache).where(eq(ttsCache.cacheKey, cacheKey)).limit(1);
    if (row && row.expiresAt > now) {
      try {
        await access(row.filePath);
        return { media: `sound:monosip/${cacheKey}`, cached: true, ms: Date.now() - t0 };
      } catch {
        /* file missing — fall through to resynth */
      }
    }
  } catch (e) {
    console.warn("[tts] cache lookup failed:", (e as Error).message);
  }

  // Orphan file from pre-DB cache: adopt into DB without resynth
  const soundsDir = path.join(config.asterisk.configDir, "sounds", "monosip");
  const filePath = path.join(soundsDir, `${cacheKey}.wav`);
  const retentionDays = await ttsCacheRetentionDays();
  const expiresAt = expiresFromNow(retentionDays);
  try {
    await access(filePath);
    await upsertTtsCacheRow({
      cacheKey,
      text: trimmed,
      language,
      voice,
      lengthScale: scaleStr,
      filePath,
      expiresAt,
    });
    return { media: `sound:monosip/${cacheKey}`, cached: true, ms: Date.now() - t0 };
  } catch {
    /* miss */
  }

  const { wav, fallback } = await synthesizeSpeechDetailed(trimmed, language, lengthScale, genderOrVoice);
  if (fallback) {
    // Play the robotic fallback this once, but never cache it under the real key:
    // the next call asks the neural voice again instead of keeping espeak forever.
    const once = await writePromptWav(`${cacheKey}-fallback`, wav);
    console.warn(`[tts] espeak fallback not cached: ${trimmed.slice(0, 60)}`);
    return { media: once.media, cached: false, ms: Date.now() - t0 };
  }
  const written = await writePromptWav(cacheKey, wav);
  await upsertTtsCacheRow({
    cacheKey,
    text: trimmed,
    language,
    voice,
    lengthScale: scaleStr,
    filePath: written.filePath,
    expiresAt,
  });
  return { media: written.media, cached: false, ms: Date.now() - t0 };
}

async function upsertTtsCacheRow(opts: {
  cacheKey: string;
  text: string;
  language: string;
  voice: string;
  lengthScale: string;
  filePath: string;
  expiresAt: Date;
}): Promise<void> {
  try {
    const [existing] = await db
      .select()
      .from(ttsCache)
      .where(eq(ttsCache.cacheKey, opts.cacheKey))
      .limit(1);
    if (existing) {
      await db
        .update(ttsCache)
        .set({
          text: opts.text,
          language: opts.language,
          voice: opts.voice,
          lengthScale: opts.lengthScale,
          filePath: opts.filePath,
          createdAt: new Date(),
          expiresAt: opts.expiresAt,
        })
        .where(eq(ttsCache.id, existing.id));
    } else {
      await db.insert(ttsCache).values({
        cacheKey: opts.cacheKey,
        text: opts.text,
        language: opts.language,
        voice: opts.voice,
        lengthScale: opts.lengthScale,
        filePath: opts.filePath,
        expiresAt: opts.expiresAt,
      });
    }
  } catch (e) {
    console.warn("[tts] cache upsert failed:", (e as Error).message);
  }
}

/**
 * Asterisk's native WAV player expects 8 kHz mono 16-bit PCM.
 * Many uploads are 22.05 kHz — resample before writing.
 */
export function convertWavToAsterisk8k(buf: Buffer): Buffer {
  if (!isLikelyWav(buf)) return buf;

  let offset = 12;
  let channels = 1;
  let sampleRate = 8000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt " && size >= 16) {
      channels = buf.readUInt16LE(start + 2);
      sampleRate = buf.readUInt32LE(start + 4);
      bitsPerSample = buf.readUInt16LE(start + 14);
    } else if (id === "data") {
      dataOffset = start;
      dataSize = size;
      break;
    }
    offset = start + size + (size % 2);
  }

  if (dataOffset < 0 || bitsPerSample !== 16) return buf;
  // A truncated upload's data-chunk size can exceed the actual bytes; clamp it
  // (same repair as recording-files.ts repairWavHeader) so the resample loop
  // never reads past the buffer, and reject degenerate channel counts.
  dataSize = Math.min(dataSize, buf.length - dataOffset);
  if (dataSize <= 0 || channels < 1) return buf;
  if (sampleRate === 8000 && channels === 1) return buf;

  const frameCount = Math.floor(dataSize / (channels * 2));
  const mono = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += buf.readInt16LE(dataOffset + (i * channels + c) * 2);
    }
    mono[i] = Math.max(-32768, Math.min(32767, Math.round(sum / channels)));
  }

  const outLen = Math.max(1, Math.round((frameCount * 8000) / sampleRate));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = (i * (frameCount - 1)) / Math.max(1, outLen - 1);
    const i0 = Math.floor(src);
    const i1 = Math.min(frameCount - 1, i0 + 1);
    const t = src - i0;
    out[i] = Math.round(mono[i0]! * (1 - t) + mono[i1]! * t);
  }

  const dataBytes = Buffer.alloc(outLen * 2);
  for (let i = 0; i < outLen; i++) dataBytes.writeInt16LE(out[i]!, i * 2);

  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000 * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes.length, 40);
  return Buffer.concat([header, dataBytes]);
}

/** Write audio under Asterisk sounds path; returns absolute path and play media URI. */
export async function writePromptWav(
  promptId: string,
  wav: Buffer,
  ext = "wav",
): Promise<{ filePath: string; media: string }> {
  const safeExt = ext.replace(/^\./, "").toLowerCase() || "wav";
  const soundsDir = path.join(config.asterisk.configDir, "sounds", "monosip");
  await mkdir(soundsDir, { recursive: true });
  // Asterisk runs as non-root — keep dirs/files world-readable (API may run as root).
  await chmod(soundsDir, 0o755).catch(() => undefined);
  const safeId = promptId.replace(/[^\w.-]/g, "").slice(0, 64) || "prompt";
  const filePath = path.join(soundsDir, `${safeId}.${safeExt}`);
  const out = safeExt === "wav" && isLikelyWav(wav) ? convertWavToAsterisk8k(wav) : wav;
  await writeFile(filePath, out);
  await chmod(filePath, 0o644).catch(() => undefined);
  // Relative to Asterisk sounds/ (symlink sounds/monosip → monosip/sounds/monosip)
  const media = `sound:monosip/${safeId}`;
  return { filePath, media };
}

export function isLikelyWav(buf: Buffer): boolean {
  return buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE";
}

export function extFromUpload(filename?: string | null, mime?: string | null, buf?: Buffer): string {
  const fromName = filename?.split(".").pop()?.toLowerCase();
  if (fromName && ["wav", "ulaw", "alaw", "gsm", "sln", "sln16"].includes(fromName)) return fromName;
  if (mime?.includes("wav")) return "wav";
  if (buf && isLikelyWav(buf)) return "wav";
  return fromName && /^[a-z0-9]+$/i.test(fromName) ? fromName : "wav";
}

export function promptMediaUri(filePath: string | null | undefined, promptId?: string): string | null {
  // Prefer sound:monosip/<id> (works with Asterisk sounds path + symlink)
  if (promptId) {
    // Same id rule as writePromptWav, so the URI names the file it wrote.
    const safeId = promptId.replace(/[^\w.-]/g, "").slice(0, 64);
    if (safeId) return `sound:monosip/${safeId}`;
  }
  if (filePath) {
    const base = path.basename(filePath).replace(/\.[^.]+$/i, "");
    if (base) return `sound:monosip/${base}`;
  }
  return null;
}
