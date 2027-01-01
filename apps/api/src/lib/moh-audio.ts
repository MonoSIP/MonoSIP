import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { convertWavToAsterisk8k, isLikelyWav } from "./tts.js";
import { config } from "../config.js";
import { mohDirName } from "./moh-class.js";

/** Shared MOH root (API + Asterisk via asterisk_config volume). */
export function mohClassDir(className: string): string {
  return path.join(config.asterisk.configDir, "moh", mohDirName(className));
}

/** A refusal whose message is written for the person uploading: safe to send as it is. */
export class AudioFormatError extends Error {}

/**
 * What an upload route tells the client when audio could not be stored. A
 * converter failure carries ffmpeg's output and the server's file paths, and
 * any other failure its own internals: those go to the log, never the reply.
 */
export function audioErrorForClient(e: unknown): string {
  if (e instanceof AudioFormatError) return e.message;
  console.warn("[audio] upload not stored:", e);
  return "This file is not usable audio";
}

function ffmpegAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn("ffmpeg", ["-version"], { stdio: "ignore" });
    p.on("error", () => resolve(false));
    p.on("close", (code) => resolve(code === 0));
  });
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr?.on("data", (c) => {
      err += String(c);
    });
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.slice(-500) || `ffmpeg exit ${code}`));
    });
  });
}

/**
 * Any uploaded prompt (MP3, OGG, M4A, WAV) as 8 kHz mono PCM WAV bytes.
 * Asterisk has no MP3 player here: a prompt stored as .mp3 failed to play and the
 * IVR went straight to its next node (often hangup) in silence.
 */
export async function promptAudioToWav(buf: Buffer, ext: string): Promise<Buffer> {
  if (isLikelyWav(buf)) return convertWavToAsterisk8k(buf);
  if (!(await ffmpegAvailable())) {
    throw new AudioFormatError("This audio format needs ffmpeg in the API image. Upload a WAV file instead.");
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "monosip-prompt-"));
  const input = path.join(dir, `in.${ext.replace(/[^\w]/g, "") || "bin"}`);
  const output = path.join(dir, "out.wav");
  try {
    await writeFile(input, buf);
    await runFfmpeg(["-y", "-i", input, "-ac", "1", "-ar", "8000", "-c:a", "pcm_s16le", output]);
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Normalize any common audio upload to Asterisk-friendly 8 kHz mono PCM WAV.
 * Returns the stored filename (always `.wav`).
 */
export async function writeMohAudioFile(
  className: string,
  originalName: string,
  buf: Buffer,
): Promise<{ file: string; converted: boolean; path: string }> {
  const dir = mohClassDir(className);
  await mkdir(dir, { recursive: true });

  const base =
    originalName
      .replace(/\.[^.]+$/, "")
      .replace(/[^\w.-]/g, "_")
      .slice(0, 80) || "moh";
  const outName = `${base}.wav`;
  const outPath = path.join(dir, outName);

  const ext = originalName.split(".").pop()!.toLowerCase().replace(/[^\w]/g, "");
  const alreadyOkWav =
    (ext === "wav" || isLikelyWav(buf)) &&
    isLikelyWav(buf) &&
    isAsteriskFriendlyWav(buf);

  if (alreadyOkWav) {
    await writeFile(outPath, buf);
    return { file: outName, converted: false, path: outPath };
  }

  const hasFf = await ffmpegAvailable();
  if (hasFf) {
    const tmpIn = path.join(dir, `.upload-${Date.now()}-${base}.${ext || "bin"}`);
    await writeFile(tmpIn, buf);
    try {
      await runFfmpeg([
        "-y",
        "-i",
        tmpIn,
        "-ac",
        "1",
        "-ar",
        "8000",
        "-c:a",
        "pcm_s16le",
        outPath,
      ]);
      return { file: outName, converted: true, path: outPath };
    } finally {
      await unlink(tmpIn).catch(() => undefined);
    }
  }

  // No ffmpeg: only WAV can be resampled in-process
  if (isLikelyWav(buf)) {
    const converted = convertWavToAsterisk8k(buf);
    await writeFile(outPath, converted);
    return {
      file: outName,
      converted: !converted.equals(buf),
      path: outPath,
    };
  }

  throw new AudioFormatError(
    "Unsupported audio format without ffmpeg. Upload WAV, or install ffmpeg in the API image (MP3/OGG/M4A).",
  );
}

function isAsteriskFriendlyWav(buf: Buffer): boolean {
  if (!isLikelyWav(buf) || buf.length < 44) return false;
  let offset = 12;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt " && size >= 16) {
      channels = buf.readUInt16LE(start + 2);
      sampleRate = buf.readUInt32LE(start + 4);
      bits = buf.readUInt16LE(start + 14);
      break;
    }
    offset = start + size + (size % 2);
  }
  return channels === 1 && sampleRate === 8000 && bits === 16;
}
