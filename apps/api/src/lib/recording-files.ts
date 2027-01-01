import { existsSync, openSync, readFileSync, readSync, closeSync, unlinkSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { eq, lt, or, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr, recordings } from "../db/schema.js";

/**
 * Shortest clip we keep in the Recordings panel. MixMonitor starts before answer,
 * so a missed/abandoned call still writes ~1 s of ringback/silence; those must
 * not become rows. Same for announce calls that hang up before any speech.
 */
export const MIN_KEEP_RECORDING_SECONDS = 2;

/** Tiny WAVs are headers only; ~0.5 s of 8 kHz PCM is already past this. */
export const MIN_KEEP_RECORDING_BYTES = 500;

/** True when duration/size look like a real conversation (or announcement). */
export function isKeepableRecording(opts: {
  durationSec: number;
  sizeBytes: number;
}): boolean {
  return opts.durationSec >= MIN_KEEP_RECORDING_SECONDS && opts.sizeBytes >= MIN_KEEP_RECORDING_BYTES;
}

/** Duration in whole seconds from a WAV file; 0 if unreadable/empty. */
export function wavDurationSeconds(filePath: string): number {
  try {
    if (!existsSync(filePath)) return 0;
    const st = statSync(filePath);
    if (st.size < 44) return 0;

    const fd = openSync(filePath, "r");
    try {
      const hdr = Buffer.alloc(12);
      readSync(fd, hdr, 0, 12, 0);
      if (hdr.toString("ascii", 0, 4) !== "RIFF" || hdr.toString("ascii", 8, 12) !== "WAVE") {
        // Compressed recordings (MP3/OGG at 32 kbps) hold ~4 KB a second. Reading
        // them as 16 KB/s PCM made every clip under ~4 s look empty, and the boot
        // purge deleted it.
        return Math.max(0, Math.floor(st.size / 4000));
      }
      let offset = 12;
      let sampleRate = 8000;
      let channels = 1;
      let bits = 16;
      let dataSize = 0;
      const chunkHdr = Buffer.alloc(8);
      while (offset + 8 <= st.size) {
        readSync(fd, chunkHdr, 0, 8, offset);
        const id = chunkHdr.toString("ascii", 0, 4);
        const size = chunkHdr.readUInt32LE(4);
        if (id === "fmt ") {
          const fmt = Buffer.alloc(Math.min(size, 40));
          readSync(fd, fmt, 0, fmt.length, offset + 8);
          channels = fmt.readUInt16LE(2) || 1;
          sampleRate = fmt.readUInt32LE(4) || 8000;
          bits = fmt.readUInt16LE(14) || 16;
        } else if (id === "data") {
          // Asterisk leaves the data size at 0 (or past EOF) when it did not close
          // the file cleanly; repairWavHeader() fixes that for playback. Measure the
          // bytes that are really there, or the boot purge deletes a real call.
          const available = st.size - (offset + 8);
          dataSize = size === 0 || size > available ? available : size;
          break;
        }
        offset += 8 + size + (size % 2); // word-align
      }
      const bytesPerSec = sampleRate * channels * Math.max(1, bits / 8);
      // sampleRate, channels and bytes/sample all fall back to ≥1, so bytesPerSec > 0.
      if (dataSize <= 0) return 0;
      return Math.floor(dataSize / bytesPerSec);
    } finally {
      closeSync(fd);
    }
  } catch {
    return 0;
  }
}

/** Delete empty / 0-second recording file from disk. */
export function deleteRecordingFile(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    /* ignore */
  }
  // Also try the sibling path on the shared volume
  const alt = siblingRecordingPath(filePath);
  if (alt !== filePath) {
    try {
      if (existsSync(alt)) unlinkSync(alt);
    } catch {
      /* ignore */
    }
  }
}

function siblingRecordingPath(filePath: string): string {
  return filePath.includes("/data/recordings/")
    ? filePath.replace("/data/recordings/", "/var/spool/asterisk/recording/")
    : filePath.replace("/var/spool/asterisk/recording/", "/data/recordings/");
}

/** Spool and /data/recordings are the same volume; use whichever path exists. */
export function locatedRecording(filePath: string): { path: string; size: number } | null {
  for (const candidate of [filePath, siblingRecordingPath(filePath)]) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      return { path: candidate, size: statSync(candidate).size };
    } catch {
      return { path: candidate, size: 0 };
    }
  }
  return null;
}

/**
 * Re-measure one recording row from its file. A keepable clip gets its real
 * duration/size and the /data/recordings path stored; an empty or too-short one
 * loses its file and row. Returns true when it was discarded.
 */
async function keepOrDiscardRecording(rec: typeof recordings.$inferSelect): Promise<boolean> {
  const found = locatedRecording(rec.filePath);
  const dur = Math.max(rec.duration ?? 0, found ? wavDurationSeconds(found.path) : 0);
  const size = Math.max(rec.sizeBytes ?? 0, found?.size ?? 0);
  // IVR rows are inserted with duration 0 and size 0 before the wav is measured.
  // Keep them only when the file itself has enough audio.
  if (isKeepableRecording({ durationSec: dur, sizeBytes: size })) {
    const stored = found ? found.path.replace("/var/spool/asterisk/recording/", "/data/recordings/") : rec.filePath;
    await db
      .update(recordings)
      .set({ duration: dur, sizeBytes: size, filePath: stored })
      .where(eq(recordings.id, rec.id));
    return false;
  }
  deleteRecordingFile(found ? found.path : rec.filePath);
  await db.delete(recordings).where(eq(recordings.id, rec.id));
  return true;
}

/** Remove DB row + file for a call when recording is empty / too short. */
export async function discardEmptyRecordingsForCall(callId: string): Promise<number> {
  const rows = await db.select().from(recordings).where(eq(recordings.callId, callId));
  let n = 0;
  for (const rec of rows) {
    if (await keepOrDiscardRecording(rec)) n++;
  }
  if (n) {
    await db.update(cdr).set({ recordingId: null }).where(eq(cdr.callId, callId));
  }
  return n;
}

/**
 * Purge empty and sub-minimum recording rows (boot + ops). Also re-measures
 * duration when a row was inserted as 0 before the file was closed.
 */
export async function purgeZeroSecondRecordings(): Promise<number> {
  const rows = await db
    .select()
    .from(recordings)
    .where(or(lt(recordings.duration, MIN_KEEP_RECORDING_SECONDS), isNull(recordings.duration)));
  let n = 0;
  for (const rec of rows) {
    if (!(await keepOrDiscardRecording(rec))) continue;
    await db.update(cdr).set({ recordingId: null }).where(eq(cdr.callId, rec.callId));
    n++;
  }
  if (n) console.log(`[recording] purged ${n} empty/short recording(s)`);
  return n;
}

/** Asterisk sometimes leaves the WAV sizes at 0. Browsers then refuse to play the file. */
export function repairWavHeader(buf: Buffer): void {
  if (buf.length < 44) return;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return;
  if (buf.readUInt32LE(4) !== buf.length - 8) buf.writeUInt32LE(buf.length - 8, 4);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "data") {
      const available = buf.length - (offset + 8);
      if (size === 0 || size > available) buf.writeUInt32LE(available, offset + 4);
      return;
    }
    if (size > buf.length) return;
    offset += 8 + size + (size % 2);
  }
}

function wavFormatTag(buf: Buffer): number | null {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt " && offset + 10 <= buf.length) return buf.readUInt16LE(offset + 8);
    if (size > buf.length) return null;
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** Telephone audio converts in milliseconds; past this ffmpeg is stuck, not busy. */
const TRANSCODE_TIMEOUT_MS = 15_000;

/**
 * The ffmpeg child never outlives its caller: it is killed when it runs past
 * the timeout, when `signal` aborts (the client went away) and when one of its
 * pipes fails. A child left running spun at full CPU for minutes.
 */
function transcodeToPcmWav(source: string | Buffer, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("transcode aborted"));
      return;
    }
    const fromBuffer = Buffer.isBuffer(source);
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      fromBuffer ? "pipe:0" : source,
      "-f",
      "wav",
      "-acodec",
      "pcm_s16le",
      "-ar",
      "8000",
      "-ac",
      "1",
      "pipe:1",
    ];
    // Concrete stdio tuples so @types/node resolves the non-null-stream overloads
    // (stdin is piped only when transcoding from a buffer). The previous inline
    // ternary widened the first element to a union that matches no tuple
    // overload, so spawn fell back to the nullable base ChildProcess type and
    // tsc --noEmit failed on every stream access here.
    const child = fromBuffer
      ? spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] })
      : spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    if (fromBuffer) {
      // Piped stdin exists exactly when stdio[0] is "pipe" (the buffer branch).
      const stdin = child.stdin as NonNullable<typeof child.stdin>;
      stdin.on("error", () => undefined);
      stdin.end(source);
    }
    const chunks: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const settle = () => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const stop = (why: Error) => {
      if (settled) return;
      settle();
      child.kill("SIGKILL");
      reject(why);
    };
    const onAbort = () => stop(new Error("transcode aborted"));
    const timer = setTimeout(
      () => stop(new Error(`ffmpeg timed out after ${TRANSCODE_TIMEOUT_MS} ms`)),
      TRANSCODE_TIMEOUT_MS,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdout.on("error", stop);
    child.on("error", stop);
    child.on("close", (code) => {
      if (settled) return;
      settle();
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(Buffer.concat(err).toString("utf8") || `ffmpeg exit ${code}`));
    });
  });
}

/**
 * Bytes a browser can decode. Asterisk mailbox files are often a WAV with a
 * zero data-chunk size, or GSM inside a wav container. Either one decodes as
 * silence in the browser, so the file is rewritten to 8 kHz PCM first.
 */
export async function browserWavBytes(filePath: string, signal?: AbortSignal): Promise<Buffer> {
  const raw = readFileSync(filePath);
  repairWavHeader(raw);
  try {
    const wav = await transcodeToPcmWav(raw, signal);
    if (wav.length >= 128 && wavFormatTag(wav) === 1) return wav;
  } catch {
    try {
      const wav = await transcodeToPcmWav(filePath, signal);
      if (wav.length >= 128 && wavFormatTag(wav) === 1) return wav;
    } catch {
      /* repaired original */
    }
  }
  return raw;
}
