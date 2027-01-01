import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { Readable } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { extensions, mohClasses, prompts, recordings, voicemails } from "../db/schema.js";
import { config } from "../config.js";
import { mohClassDir } from "../lib/moh-audio.js";
import { voicemailDir } from "../lib/voicemail-inbox.js";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";

/**
 * Audio files of the admin API: byte ranges on every stream, uploads that are
 * too large or not audio, hold-music classes that would share a directory, and
 * the dialplan hooks that take a file path.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const TONE = path.join(repoRoot, ".temp_files", "fixtures", "tone-8k-mono.wav");
const REC_DIR = config.recordingsDir;
const SOUNDS_DIR = path.join(config.asterisk.configDir, "sounds", "monosip");
const OUTSIDE = path.join(os.tmpdir(), `monosip-outside-${process.pid}`);

let app: FastifyInstance;
let fx: Fixtures;
let seq = 0;
const uniq = () => `${Date.now().toString(36)}${seq++}`;
const made = { prompts: [] as string[], moh: [] as string[], recordings: [] as string[], files: [] as string[] };

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  mkdirSync(REC_DIR, { recursive: true });
  mkdirSync(voicemailDir(), { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });
});

afterAll(async () => {
  rmSync(OUTSIDE, { recursive: true, force: true });
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
});

afterEach(async () => {
  if (made.prompts.length) await db.delete(prompts).where(inArray(prompts.id, made.prompts));
  for (const id of made.moh) {
    const [row] = await db.select().from(mohClasses).where(eq(mohClasses.id, id));
    if (row) rmSync(mohClassDir(row.name), { recursive: true, force: true });
    await db.delete(mohClasses).where(eq(mohClasses.id, id));
  }
  if (made.recordings.length) await db.delete(recordings).where(inArray(recordings.id, made.recordings));
  for (const f of made.files) rmSync(f, { force: true });
  for (const list of Object.values(made)) list.length = 0;
  await cleanupActors(fx);
});

const H = () => auth(fx.adminToken);
const get = (url: string, range?: string) =>
  app.inject({ method: "GET", url: `/api/v1/admin${url}`, headers: { ...H(), ...(range ? { range } : {}) } });
const post = (url: string, payload: unknown) => app.inject({ method: "POST", url: `/api/v1/admin${url}`, headers: H(), payload });
const internal = (url: string, payload: unknown) =>
  app.inject({ method: "POST", url: `/api/v1/internal${url}`, headers: { "x-monosip-internal": config.internalApiSecret }, payload });

function multipart(filename: string, body: Buffer) {
  const boundary = `----monosiptest${uniq()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: audio/wav\r\n\r\n`,
  );
  return {
    payload: Buffer.concat([head, body, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers: { ...H(), "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}
const upload = (url: string, filename: string, body: Buffer) =>
  app.inject({ method: "POST", url: `/api/v1/admin${url}`, ...multipart(filename, body) });

/**
 * The same upload arriving the way a socket delivers it, in 64 KiB reads. The
 * file part is laid out so that a read ends exactly on the size limit: the
 * parser then has nothing left to hand over when it notices the overflow.
 */
function uploadInReads(url: string, filename: string, body: Buffer) {
  const { payload, headers } = multipart(filename, body);
  const headLength = payload.indexOf("\r\n\r\n") + 4;
  const reads = [payload.subarray(0, headLength)];
  for (let at = headLength; at < payload.length; at += 65536) reads.push(payload.subarray(at, at + 65536));
  return app.inject({ method: "POST", url: `/api/v1/admin${url}`, headers, payload: Readable.from(reads) });
}

/** A WAV of exactly `bytes` bytes: the tone's header followed by silence. */
function wavOfSize(bytes: number): Buffer {
  const buf = Buffer.alloc(bytes);
  readFileSync(TONE).copy(buf, 0, 0, 44);
  buf.writeUInt32LE(bytes - 8, 4);
  buf.writeUInt32LE(bytes - 44, 40);
  return buf;
}

async function expectRanges(url: string, size: number) {
  const whole = await get(url);
  expect(whole.statusCode).toBe(200);
  expect(whole.headers["accept-ranges"]).toBe("bytes");
  expect(whole.rawPayload.length).toBe(size);

  const part = await get(url, "bytes=10-109");
  expect(part.statusCode).toBe(206);
  expect(part.headers["content-range"]).toBe(`bytes 10-109/${size}`);
  expect(part.headers["accept-ranges"]).toBe("bytes");
  expect(part.rawPayload.equals(whole.rawPayload.subarray(10, 110))).toBe(true);

  const tail = await get(url, "bytes=-20");
  expect(tail.statusCode).toBe(206);
  expect(tail.rawPayload.equals(whole.rawPayload.subarray(size - 20))).toBe(true);

  const beyond = await get(url, `bytes=${size + 5}-`);
  expect(beyond.statusCode).toBe(416);
  expect(beyond.headers["content-range"]).toBe(`bytes */${size}`);
}

describe("byte ranges", () => {
  it("serves parts of a recording, streamed or downloaded", async () => {
    const file = path.join(REC_DIR, `range-${uniq()}.wav`);
    writeFileSync(file, readFileSync(TONE));
    made.files.push(file);
    const size = readFileSync(file).length;
    const [rec] = await db.insert(recordings).values({ callId: `range-${uniq()}`, filePath: file, duration: 5, sizeBytes: size }).returning();
    made.recordings.push(rec.id);
    await expectRanges(`/recordings/${rec.id}/stream`, size);
    await expectRanges(`/recordings/${rec.id}/download`, size);
    const download = await get(`/recordings/${rec.id}/download`, "bytes=0-9");
    expect(String(download.headers["content-disposition"])).toContain("attachment");
  });

  it("serves parts of a prompt", async () => {
    const created = await upload("/prompts/upload", "tone.wav", readFileSync(TONE));
    expect(created.statusCode).toBe(200);
    const row = created.json() as { id: string; filePath: string };
    made.prompts.push(row.id);
    made.files.push(row.filePath);
    await expectRanges(`/prompts/${row.id}/stream`, readFileSync(row.filePath).length);
  });

  it("serves parts of a hold-music track", async () => {
    const moh = await post("/moh", { name: `range-${uniq()}` });
    const id = moh.json().id as string;
    made.moh.push(id);
    const up = await upload(`/moh/${id}/upload`, "tone.wav", readFileSync(TONE));
    expect(up.statusCode).toBe(200);
    const stored = path.join(mohClassDir(moh.json().name), up.json().file);
    await expectRanges(`/moh/${id}/files/${up.json().file}/stream`, readFileSync(stored).length);
  });
});

describe("uploads that are too large", () => {
  const LIMIT = 25 * 1024 * 1024;

  it("refuses a new prompt over the size limit and stores nothing", async () => {
    const before = existsSync(SOUNDS_DIR) ? readdirSync(SOUNDS_DIR).length : 0;
    const name = `big-${uniq()}`;
    const res = await uploadInReads("/prompts/upload", `${name}.wav`, wavOfSize(LIMIT + 4096));
    expect(res.statusCode).toBe(413);
    expect(await db.select().from(prompts).where(eq(prompts.name, name))).toHaveLength(0);
    expect(existsSync(SOUNDS_DIR) ? readdirSync(SOUNDS_DIR).length : 0).toBe(before);
  });

  it("refuses replacement audio over the size limit and keeps the prompt as it was", async () => {
    const created = await post("/prompts", { name: `keep-${uniq()}`, ttsText: "Hello" });
    const id = created.json().id as string;
    made.prompts.push(id);
    const res = await uploadInReads(`/prompts/${id}/upload`, "big.wav", wavOfSize(LIMIT + 4096));
    expect(res.statusCode).toBe(413);
    expect((await db.select().from(prompts).where(eq(prompts.id, id)))[0].filePath).toBeNull();
    expect(existsSync(path.join(SOUNDS_DIR, `${id}.wav`))).toBe(false);
  });

  it("refuses a hold-music track over the size limit and stores nothing", async () => {
    const moh = await post("/moh", { name: `big-${uniq()}` });
    const id = moh.json().id as string;
    made.moh.push(id);
    const res = await uploadInReads(`/moh/${id}/upload`, "big.wav", wavOfSize(40 * 1024 * 1024 + 4096));
    expect(res.statusCode).toBe(413);
    expect((await db.select().from(mohClasses).where(eq(mohClasses.id, id)))[0].files).toEqual([]);
    const dir = mohClassDir(moh.json().name);
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });
});

describe("prompt audio sent as base64", () => {
  it("refuses bytes that are not audio", async () => {
    const name = `junk-${uniq()}`;
    for (const bytes of [Buffer.from("this is certainly not a sound file ".repeat(8)), Buffer.from("tiny")]) {
      const res = await post("/prompts", { name, audioBase64: bytes.toString("base64") });
      expect(res.statusCode).toBe(400);
    }
    expect(await db.select().from(prompts).where(eq(prompts.name, name))).toHaveLength(0);
  });

  it("stores real audio", async () => {
    const res = await post("/prompts", { name: `tone-${uniq()}`, audioBase64: readFileSync(TONE).toString("base64") });
    expect(res.statusCode).toBe(200);
    const row = res.json() as { id: string; filePath: string };
    made.prompts.push(row.id);
    made.files.push(row.filePath);
    expect(readFileSync(row.filePath).subarray(0, 4).toString()).toBe("RIFF");
  });
});

describe("hold-music classes", () => {
  it("refuses a class whose files would land in another class's directory", async () => {
    const base = `coll${uniq()}`;
    const first = await post("/moh", { name: `${base} a` });
    expect(first.statusCode).toBe(200);
    made.moh.push(first.json().id);
    // A name that differs only in what the directory name drops or folds.
    const sameDir = mohClassDir(`${base} a`).toLowerCase() === mohClassDir(`${base}_a`).toLowerCase();
    const second = await post("/moh", { name: `${base}_a` });
    expect(second.statusCode).toBe(sameDir ? 409 : 200);
    if (!sameDir) made.moh.push(second.json().id);
    const sameName = await post("/moh", { name: `${base.toUpperCase()} A` });
    expect(sameName.statusCode).toBe(409);
    expect(sameName.json().error).toContain(`${base} a`);
  });

  it("answers 404 when deleting a track the class does not have", async () => {
    const moh = await post("/moh", { name: `del-${uniq()}` });
    const id = moh.json().id as string;
    made.moh.push(id);
    const missing = await app.inject({ method: "DELETE", url: `/api/v1/admin/moh/${id}/files/nothing.wav`, headers: H() });
    expect(missing.statusCode).toBe(404);
    const up = await upload(`/moh/${id}/upload`, "tone.wav", readFileSync(TONE));
    const removed = await app.inject({ method: "DELETE", url: `/api/v1/admin/moh/${id}/files/${up.json().file}`, headers: H() });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ ok: true, files: [] });
    // Listed in the row but already gone from disk: still removable from the list.
    await db.update(mohClasses).set({ files: ["ghost.wav"] }).where(eq(mohClasses.id, id));
    const ghost = await app.inject({ method: "DELETE", url: `/api/v1/admin/moh/${id}/files/ghost.wav`, headers: H() });
    expect(ghost.statusCode).toBe(200);
  });
});

describe("file paths given by the dialplan hooks", () => {
  it("does not delete a file outside the recordings directory", async () => {
    const canary = path.join(OUTSIDE, "canary.wav");
    writeFileSync(canary, readFileSync(TONE));
    const res = await internal("/recording", { callId: `out-${uniq()}`, file: canary, duration: 0 });
    expect(res.statusCode).toBe(400);
    expect(existsSync(canary)).toBe(true);
    const kept = await internal("/recording", { callId: `out-${uniq()}`, file: canary, duration: 30 });
    expect(kept.statusCode).toBe(400);
    expect(await db.select().from(recordings).where(eq(recordings.filePath, canary))).toHaveLength(0);
  });

  it("does not follow a link out of the recordings directory", async () => {
    const canary = path.join(OUTSIDE, "linked.wav");
    writeFileSync(canary, readFileSync(TONE));
    const link = path.join(REC_DIR, `link-${uniq()}.wav`);
    symlinkSync(canary, link);
    made.files.push(link);
    const res = await internal("/recording", { callId: `out-${uniq()}`, file: link, duration: 0 });
    expect(res.statusCode).toBe(400);
    expect(existsSync(canary)).toBe(true);
  });

  it("does not register a voicemail file outside the voicemail directory", async () => {
    const [ext] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    const canary = path.join(OUTSIDE, "vm-canary.wav");
    writeFileSync(canary, readFileSync(TONE));
    const res = await internal("/voicemail", { extension: ext.number, file: canary });
    expect(res.statusCode).toBe(400);
    expect(await db.select().from(voicemails).where(eq(voicemails.extensionId, ext.id))).toHaveLength(0);

    const inside = path.join(voicemailDir(), `${ext.number}-${uniq()}.wav`);
    writeFileSync(inside, readFileSync(TONE));
    made.files.push(inside);
    const ok = await internal("/voicemail", { extension: ext.number, file: inside });
    expect(ok.statusCode).toBe(200);
    expect(await db.select().from(voicemails).where(eq(voicemails.extensionId, ext.id))).toHaveLength(1);
  });
});
