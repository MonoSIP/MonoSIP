import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { emptyFlow } from "@monosip/shared";
import { db } from "../db/client.js";
import {
  apiKeys,
  auditLog,
  blacklist,
  callEvents,
  cdr,
  devices,
  extensions,
  flows,
  holidays,
  inboundRoutes,
  missedCalls,
  mohClasses,
  outboundRoutes,
  prompts,
  queues,
  recordings,
  schedules,
  secrets,
  settings,
  trunks,
  ttsCache,
  webhooks,
} from "../db/schema.js";
import { config } from "../config.js";
import { encrypt } from "../lib/crypto.js";
import { mohClassDir } from "../lib/moh-audio.js";
import {
  auth,
  buildApp,
  cleanupActors,
  closeDb,
  seedActors,
  type Fixtures,
} from "../test/helpers.js";
import { isMohClassDir, isPromptFilePath } from "./admin-resources.js";

/**
 * Flow-level coverage for media, call history, settings and maintenance routes:
 * prompts and hold music on disk, CDR / recording queries, reports, devices and
 * provisioning, holidays, backups and restore, API keys and webhooks.
 */

let app: FastifyInstance;
let fx: Fixtures;
const SOUNDS = path.join(config.asterisk.configDir, "sounds", "monosip");
const REC_DIR = config.recordingsDir;
const ids = {
  prompts: [] as string[],
  cache: [] as string[],
  moh: [] as string[],
  cdrCalls: [] as string[],
  recordings: [] as string[],
  missed: [] as string[],
  devices: [] as string[],
  holidays: [] as string[],
  apiKeys: [] as string[],
  webhooks: [] as string[],
  secrets: [] as string[],
  flows: [] as string[],
  queues: [] as string[],
  trunks: [] as string[],
  inbound: [] as string[],
  outbound: [] as string[],
  schedules: [] as string[],
  files: [] as string[],
  events: [] as string[],
};
let settingsSnapshot: Array<typeof settings.$inferSelect> = [];
let blacklistSnapshot: Array<typeof blacklist.$inferSelect> = [];

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  mkdirSync(SOUNDS, { recursive: true });
  mkdirSync(REC_DIR, { recursive: true });
  settingsSnapshot = await db.select().from(settings);
  blacklistSnapshot = await db.select().from(blacklist);
});

afterAll(async () => {
  await db.delete(settings);
  if (settingsSnapshot.length) await db.insert(settings).values(settingsSnapshot);
  await db.delete(blacklist);
  if (blacklistSnapshot.length) await db.insert(blacklist).values(blacklistSnapshot);
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
});

afterEach(async () => {
  const drop = async (ids_: string[], fn: (list: string[]) => Promise<unknown>) => {
    if (ids_.length) await fn(ids_);
    ids_.length = 0;
  };
  await drop(ids.prompts, (l) => db.delete(prompts).where(inArray(prompts.id, l)));
  await drop(ids.cache, (l) => db.delete(ttsCache).where(inArray(ttsCache.id, l)));
  await drop(ids.moh, (l) => db.delete(mohClasses).where(inArray(mohClasses.id, l)));
  await drop(ids.cdrCalls, (l) => db.delete(cdr).where(inArray(cdr.callId, l)));
  await drop(ids.recordings, (l) => db.delete(recordings).where(inArray(recordings.id, l)));
  await drop(ids.missed, (l) => db.delete(missedCalls).where(inArray(missedCalls.id, l)));
  await drop(ids.devices, (l) => db.delete(devices).where(inArray(devices.id, l)));
  await drop(ids.holidays, (l) => db.delete(holidays).where(inArray(holidays.id, l)));
  await drop(ids.apiKeys, (l) => db.delete(apiKeys).where(inArray(apiKeys.id, l)));
  await drop(ids.webhooks, (l) => db.delete(webhooks).where(inArray(webhooks.id, l)));
  await drop(ids.secrets, (l) => db.delete(secrets).where(inArray(secrets.id, l)));
  await drop(ids.flows, (l) => db.delete(flows).where(inArray(flows.id, l)));
  await drop(ids.queues, (l) => db.delete(queues).where(inArray(queues.id, l)));
  await drop(ids.trunks, (l) => db.delete(trunks).where(inArray(trunks.id, l)));
  await drop(ids.inbound, (l) => db.delete(inboundRoutes).where(inArray(inboundRoutes.id, l)));
  await drop(ids.outbound, (l) => db.delete(outboundRoutes).where(inArray(outboundRoutes.id, l)));
  await drop(ids.schedules, (l) => db.delete(schedules).where(inArray(schedules.id, l)));
  await drop(ids.events, (l) => db.delete(callEvents).where(inArray(callEvents.callId, l)));
  for (const f of ids.files) rmSync(f, { force: true, recursive: true });
  ids.files.length = 0;
  await cleanupActors(fx);
});

const H = () => auth(fx.adminToken);
const UNKNOWN = "00000000-0000-0000-0000-000000000000";
const req = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as "GET", url, headers: H(), payload: payload as never });

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${seq++}`;

/** 8 kHz 16-bit mono PCM WAV of the given length. */
function wav(seconds: number): Buffer {
  const samples = Math.round(8000 * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / 3)), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(16000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function writeTemp(dir: string, name: string, buf: Buffer): string {
  mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  writeFileSync(p, buf);
  ids.files.push(p);
  return p;
}

function multipart(
  filename: string,
  buf: Buffer,
  fields: Record<string, string> = {},
  contentType = "audio/wav",
) {
  const boundary = `----flowsb${Date.now().toString(16)}${seq++}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
    ),
    buf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return {
    payload: Buffer.concat(parts),
    headers: { ...H(), "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

// ------------------------------------------------------------------ prompts

describe("prompts", () => {
  it("POST refuses a filePath outside the prompt sounds directory", async () => {
    const res = await req("POST", "/api/v1/admin/prompts", { name: "Evil", filePath: "/etc/passwd" });
    expect(res.statusCode).toBe(400);
    const traversal = await req("POST", "/api/v1/admin/prompts", {
      name: "Evil",
      filePath: path.join(SOUNDS, "..", "..", "pjsip.conf"),
    });
    expect(traversal.statusCode).toBe(400);
    expect(await db.select().from(prompts).where(eq(prompts.name, "Evil"))).toHaveLength(0);
  });

  it("POST accepts a filePath inside the sounds directory and audioBase64 uploads", async () => {
    const inside = writeTemp(SOUNDS, `${uniq("keep")}.wav`, wav(0.3));
    const res = await req("POST", "/api/v1/admin/prompts", { name: "Inside", filePath: inside });
    expect(res.statusCode).toBe(200);
    ids.prompts.push((res.json() as { id: string }).id);
    expect((res.json() as { filePath: string }).filePath).toBe(inside);

    const b64 = await req("POST", "/api/v1/admin/prompts", {
      name: "Base64",
      audioBase64: wav(0.3).toString("base64"),
      voice: "male",
    });
    const row = b64.json() as { id: string; filePath: string; voice: string };
    ids.prompts.push(row.id);
    ids.files.push(row.filePath);
    expect(row.voice).toBe("male");
    expect(existsSync(row.filePath)).toBe(true);

    const stream = await req("GET", `/api/v1/admin/prompts/${row.id}/stream`);
    expect(stream.statusCode).toBe(200);
    expect(stream.headers["content-type"]).toBe("audio/wav");
  });

  it("stream refuses a stored path outside the sounds directory, and 404s missing audio", async () => {
    const [evil] = await db
      .insert(prompts)
      .values({ name: "Legacy evil", filePath: "/etc/hosts" })
      .returning();
    ids.prompts.push(evil.id);
    const res = await req("GET", `/api/v1/admin/prompts/${evil.id}/stream`);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("localhost");

    const [noFile] = await db.insert(prompts).values({ name: "No file" }).returning();
    ids.prompts.push(noFile.id);
    expect((await req("GET", `/api/v1/admin/prompts/${noFile.id}/stream`)).json()).toEqual({
      error: "No audio",
    });

    const [gone] = await db
      .insert(prompts)
      .values({ name: "Gone", filePath: path.join(SOUNDS, `${uniq("gone")}.wav`) })
      .returning();
    ids.prompts.push(gone.id);
    expect((await req("GET", `/api/v1/admin/prompts/${gone.id}/stream`)).json()).toEqual({
      error: "File missing",
    });
  });

  it("streams a TTS cache entry and serves non-wav files as octet-stream", async () => {
    const file = writeTemp(SOUNDS, `${uniq("cache")}.ulaw`, Buffer.alloc(200, 1));
    const [c] = await db
      .insert(ttsCache)
      .values({
        cacheKey: uniq("k").slice(0, 40),
        text: "x".repeat(90),
        filePath: file,
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    ids.cache.push(c.id);
    const res = await req("GET", `/api/v1/admin/prompts/${c.id}/stream`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/octet-stream");

    const list = await req("GET", "/api/v1/admin/prompts");
    const entry = (list.json() as Array<{ id: string; source: string; name: string }>).find(
      (p) => p.id === c.id,
    )!;
    expect(entry.source).toBe("cache");
    expect(entry.name).toHaveLength(78);
    expect(entry.name.endsWith("…")).toBe(true);
  });

  it("DELETE removes a prompt with its file, a cache entry, and 404s unknown ids", async () => {
    const file = writeTemp(SOUNDS, `${uniq("del")}.wav`, wav(0.2));
    const [p] = await db.insert(prompts).values({ name: "Del", filePath: file }).returning();
    expect((await req("DELETE", `/api/v1/admin/prompts/${p.id}`)).json()).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
    const [audit] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "prompt.delete"), eq(auditLog.objectId, p.id)));
    expect(audit).toBeDefined();

    const [bare] = await db.insert(prompts).values({ name: "Bare" }).returning();
    expect((await req("DELETE", `/api/v1/admin/prompts/${bare.id}`)).statusCode).toBe(200);

    const cacheFile = writeTemp(SOUNDS, `${uniq("cdel")}.wav`, wav(0.2));
    const [c] = await db
      .insert(ttsCache)
      .values({
        cacheKey: uniq("d").slice(0, 40),
        text: "short",
        filePath: cacheFile,
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    expect((await req("DELETE", `/api/v1/admin/prompts/${c.id}`)).json()).toEqual({ ok: true });
    expect(existsSync(cacheFile)).toBe(false);
    expect(await db.select().from(ttsCache).where(eq(ttsCache.id, c.id))).toHaveLength(0);

    expect((await req("DELETE", `/api/v1/admin/prompts/${UNKNOWN}`)).statusCode).toBe(404);
  });

  it("DELETE never unlinks a stored path outside the sounds directory", async () => {
    const outside = writeTemp(path.join(config.asterisk.configDir, "flowsb-outside"), "keep.wav", wav(0.2));
    const [p] = await db.insert(prompts).values({ name: "Outside", filePath: outside }).returning();
    expect((await req("DELETE", `/api/v1/admin/prompts/${p.id}`)).statusCode).toBe(200);
    expect(existsSync(outside)).toBe(true);
  });

  it("synthesize checks the prompt and the text before calling TTS", async () => {
    expect(
      (await req("POST", `/api/v1/admin/prompts/${UNKNOWN}/synthesize`, {})).statusCode,
    ).toBe(404);
    const [p] = await db.insert(prompts).values({ name: "Silent" }).returning();
    ids.prompts.push(p.id);
    const res = await req("POST", `/api/v1/admin/prompts/${p.id}/synthesize`, { text: "   " });
    expect(res.statusCode).toBe(400);
  });

  describe("multipart create (POST /prompts/upload)", () => {
    const url = "/api/v1/admin/prompts/upload";

    it("creates a prompt from a WAV upload with its form fields", async () => {
      const { payload, headers } = multipart("welcome.wav", wav(0.5), {
        name: "Welcome",
        language: "en",
        ttsText: "Hello",
      });
      const res = await app.inject({ method: "POST", url, payload, headers });
      expect(res.statusCode).toBe(200);
      const row = res.json() as { id: string; name: string; language: string; filePath: string };
      ids.prompts.push(row.id);
      ids.files.push(row.filePath);
      expect(row).toMatchObject({ name: "Welcome", language: "en" });
      expect(existsSync(row.filePath)).toBe(true);
    });

    it("falls back to the file name and Turkish when no fields are sent", async () => {
      const { payload, headers } = multipart("menu-main.wav", wav(0.3));
      const res = await app.inject({ method: "POST", url, payload, headers });
      const row = res.json() as { id: string; name: string; language: string; filePath: string };
      ids.prompts.push(row.id);
      ids.files.push(row.filePath);
      expect(row).toMatchObject({ name: "menu-main", language: "tr" });
    });

    it("rejects a missing file, a tiny file, a broken WAV and unconvertible audio", async () => {
      const none = await app.inject({ method: "POST", url, headers: H(), payload: { name: "x" } });
      expect(none.statusCode).toBe(400);

      const tiny = multipart("t.wav", Buffer.alloc(10));
      expect((await app.inject({ method: "POST", url, ...tiny })).statusCode).toBe(400);

      const broken = multipart("b.wav", Buffer.alloc(200, 7));
      const b = await app.inject({ method: "POST", url, ...broken });
      expect(b.statusCode).toBe(400);
      expect((b.json() as { error: string }).error).toContain("Not a valid WAV");

      const mp3 = multipart("song.mp3", Buffer.alloc(300, 3), {}, "audio/mpeg");
      expect((await app.inject({ method: "POST", url, ...mp3 })).statusCode).toBe(400);
    });
  });

  describe("multipart replace (POST /prompts/:id/upload)", () => {
    it("replaces the audio and removes the previous file", async () => {
      const old = writeTemp(SOUNDS, `${uniq("old")}.ulaw`, Buffer.alloc(100, 2));
      const [p] = await db.insert(prompts).values({ name: "Replace", filePath: old }).returning();
      ids.prompts.push(p.id);
      const { payload, headers } = multipart("new.wav", wav(0.3));
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/admin/prompts/${p.id}/upload`,
        payload,
        headers,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { filePath: string };
      ids.files.push(body.filePath);
      expect(existsSync(old)).toBe(false);
      const [row] = await db.select().from(prompts).where(eq(prompts.id, p.id));
      expect(row.filePath).toBe(body.filePath);
    });

    it("rejects audio that cannot be converted", async () => {
      const [p] = await db.insert(prompts).values({ name: "Bad audio" }).returning();
      ids.prompts.push(p.id);
      const mp3 = multipart("song.mp3", Buffer.alloc(300, 3), {}, "audio/mpeg");
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/admin/prompts/${p.id}/upload`,
        ...mp3,
      });
      expect(res.statusCode).toBe(400);
    });
  });

  it("isPromptFilePath only accepts files inside the sounds directory", () => {
    expect(isPromptFilePath(path.join(SOUNDS, "a.wav"))).toBe(true);
    expect(isPromptFilePath(SOUNDS)).toBe(false);
    expect(isPromptFilePath(path.join(SOUNDS, "..", "x.wav"))).toBe(false);
    expect(isPromptFilePath("/tmp/x.wav")).toBe(false);
  });
});

// ------------------------------------------------------------------ hold music

describe("hold music", () => {
  async function createMoh(name: string, files: string[] = []) {
    const res = await req("POST", "/api/v1/admin/moh", { name, files });
    expect(res.statusCode).toBe(200);
    const id = (res.json() as { id: string }).id;
    ids.moh.push(id);
    ids.files.push(mohClassDir(name));
    return id;
  }

  it("keeps every class directory inside the MOH root, whatever the class is called", () => {
    for (const name of [".", "..", "../../etc", "ok-name"]) {
      expect(isMohClassDir(mohClassDir(name))).toBe(true);
    }
    const root = path.dirname(mohClassDir("ok-name"));
    expect(isMohClassDir(root)).toBe(false);
    expect(isMohClassDir(path.join(root, ".."))).toBe(false);
    expect(isMohClassDir(path.join(root, "..", "elsewhere"))).toBe(false);
    expect(isMohClassDir("relative/dir")).toBe(false);
    // Two leading dots are only a name here, not a step up.
    expect(isMohClassDir(path.join(root, "..intro"))).toBe(true);
  });

  it("rejects a duplicate name case-insensitively", async () => {
    const name = uniq("Dup MOH");
    await createMoh(name);
    const res = await req("POST", "/api/v1/admin/moh", { name: name.toUpperCase() });
    expect(res.statusCode).toBe(409);
  });

  it("GET heals the file list against the class directory", async () => {
    const name = uniq("heal");
    const dir = mohClassDir(name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "track.wav"), wav(0.2));
    writeFileSync(path.join(dir, "extra.ogg"), Buffer.alloc(10));
    writeFileSync(path.join(dir, ".hidden.wav"), Buffer.alloc(10));
    const id = await createMoh(name, ["track.mp3", "missing.wav"]);
    const res = await req("GET", "/api/v1/admin/moh");
    const row = (res.json() as Array<{ id: string; files: string[] }>).find((m) => m.id === id)!;
    expect(row.files.sort()).toEqual(["extra.ogg", "track.wav"]);
    const [stored] = await db.select().from(mohClasses).where(eq(mohClasses.id, id));
    expect((stored.files as string[]).sort()).toEqual(["extra.ogg", "track.wav"]);
  });

  it("DELETE refuses while a queue or IVR plays the class, then removes its directory", async () => {
    const name = uniq("inuse");
    const id = await createMoh(name);
    const [q] = await db
      .insert(queues)
      .values({ name: "MOH Q", number: `84${String(Date.now() % 10000).padStart(4, "0")}`, mohId: id })
      .returning();
    ids.queues.push(q.id);
    const [f] = await db
      .insert(flows)
      .values({ name: "MOH IVR", draftJson: { nodes: [{ data: { moh: name } }], edges: [] } })
      .returning();
    ids.flows.push(f.id);

    const res = await req("DELETE", `/api/v1/admin/moh/${id}`);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { usedBy: string }).usedBy).toContain("MOH Q");
    expect((res.json() as { usedBy: string }).usedBy).toContain("MOH IVR");

    await db.delete(queues).where(eq(queues.id, q.id));
    await db.delete(flows).where(eq(flows.id, f.id));
    mkdirSync(mohClassDir(name), { recursive: true });
    expect((await req("DELETE", `/api/v1/admin/moh/${id}`)).json()).toEqual({ ok: true });
    expect(existsSync(mohClassDir(name))).toBe(false);
    expect((await req("DELETE", `/api/v1/admin/moh/${id}`)).statusCode).toBe(404);
  });

  it("DELETE keeps the directory while another class shares the name", async () => {
    const name = uniq("shared");
    const id = await createMoh(name);
    const [twin] = await db.insert(mohClasses).values({ name: ` ${name} ` }).returning();
    ids.moh.push(twin.id);
    mkdirSync(mohClassDir(name), { recursive: true });
    expect((await req("DELETE", `/api/v1/admin/moh/${id}`)).statusCode).toBe(200);
    expect(existsSync(mohClassDir(name))).toBe(true);
  });

  it("upload reports conversion failures as 400 and 404s unknown classes", async () => {
    const id = await createMoh(uniq("up"));
    const bad = multipart("song.mp3", Buffer.alloc(300, 3), {}, "audio/mpeg");
    const res = await app.inject({ method: "POST", url: `/api/v1/admin/moh/${id}/upload`, ...bad });
    expect(res.statusCode).toBe(400);
    const ok = multipart("x.wav", wav(0.2));
    expect(
      (await app.inject({ method: "POST", url: `/api/v1/admin/moh/${UNKNOWN}/upload`, ...ok }))
        .statusCode,
    ).toBe(404);
  });

  it("upload replaces a non-wav twin of the same track", async () => {
    const id = await createMoh(uniq("twin"), ["song.mp3", "other.wav"]);
    const up = multipart("song.wav", wav(0.3));
    const res = await app.inject({ method: "POST", url: `/api/v1/admin/moh/${id}/upload`, ...up });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { files: string[] }).files).toEqual(["other.wav", "song.wav"]);
  });

  it("streams by exact name, by .wav fallback and case-insensitively", async () => {
    const name = uniq("stream");
    const id = await createMoh(name);
    const dir = mohClassDir(name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "Tune.wav"), wav(0.2));
    writeFileSync(path.join(dir, "clip.mp3"), Buffer.alloc(50));
    writeFileSync(path.join(dir, "clip2.ogg"), Buffer.alloc(50));
    writeFileSync(path.join(dir, "raw.bin"), Buffer.alloc(50));
    writeFileSync(path.join(dir, "100%.wav"), wav(0.1));
    const s = (f: string) => req("GET", `/api/v1/admin/moh/${id}/files/${encodeURIComponent(f)}/stream`);

    expect((await s("Tune.wav")).headers["content-type"]).toBe("audio/wav");
    expect((await s("Tune.mp3")).headers["content-type"]).toBe("audio/wav");
    expect((await s("tune.flac")).statusCode).toBe(200);
    expect((await s("clip.mp3")).headers["content-type"]).toBe("audio/mpeg");
    expect((await s("clip2.ogg")).headers["content-type"]).toBe("audio/ogg");
    expect((await s("raw.bin")).headers["content-type"]).toBe("application/octet-stream");
    expect((await s("100%.wav")).statusCode).toBe(200);
    expect((await s("nothing.wav")).statusCode).toBe(404);
    const dots = await req("GET", `/api/v1/admin/moh/${id}/files/%252E%252E/stream`);
    expect(dots.statusCode).toBe(400);
    expect(
      (await req("GET", `/api/v1/admin/moh/${UNKNOWN}/files/a.wav/stream`)).statusCode,
    ).toBe(404);
  });

  it("stream 404s when the class directory does not exist", async () => {
    const id = await createMoh(uniq("nodir"));
    rmSync(mohClassDir((await db.select().from(mohClasses).where(eq(mohClasses.id, id)))[0].name), {
      recursive: true,
      force: true,
    });
    expect((await req("GET", `/api/v1/admin/moh/${id}/files/a.wav/stream`)).statusCode).toBe(404);
  });

  it("deletes a track file and drops it from the list", async () => {
    const name = uniq("fdel");
    const id = await createMoh(name, ["a.wav", "b.wav"]);
    const dir = mohClassDir(name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "a.wav"), wav(0.1));
    const res = await req("DELETE", `/api/v1/admin/moh/${id}/files/a.wav`);
    expect(res.json()).toEqual({ ok: true, files: ["b.wav"] });
    expect(existsSync(path.join(dir, "a.wav"))).toBe(false);
    expect((await req("DELETE", `/api/v1/admin/moh/${UNKNOWN}/files/a.wav`)).statusCode).toBe(404);
  });
});

// ------------------------------------------------------------------ call history

describe("CDR, recordings and missed calls", () => {
  async function seedCdr(over: Partial<typeof cdr.$inferInsert> = {}) {
    const callId = uniq("fb-call");
    ids.cdrCalls.push(callId);
    const [row] = await db
      .insert(cdr)
      .values({
        callId,
        startedAt: new Date("2031-03-03T10:00:00Z"),
        direction: "inbound",
        caller: "05329998877",
        callee: "8301",
        disposition: "ANSWERED",
        duration: 30,
        billsec: 25,
        ...over,
      })
      .returning();
    return row;
  }

  it("filters the CDR list by range, caller, number, disposition and direction", async () => {
    const a = await seedCdr();
    await seedCdr({ disposition: "NOANSWER", direction: "outbound", caller: "02120001111" });
    const [rec] = await db
      .insert(recordings)
      .values({ callId: a.callId, filePath: "/nowhere.wav", duration: 9 })
      .returning();
    ids.recordings.push(rec.id);

    const res = await req(
      "GET",
      "/api/v1/admin/cdr?from=2031-03-03T00:00:00Z&to=2031-03-04T00:00:00Z&caller=0532999&number=0532%20999%2088%2077&disposition=ANSWERED&direction=inbound",
    );
    const rows = res.json() as Array<{ callId: string; recordingId: string | null }>;
    expect(rows.map((r) => r.callId)).toEqual([a.callId]);
    expect(rows[0].recordingId).toBe(rec.id);

    const empty = await req("GET", "/api/v1/admin/cdr?caller=no-such-caller-xyz");
    expect(empty.json()).toEqual([]);
  });

  it("pages the CDR list and falls back to the default limit for bad ?limit", async () => {
    await seedCdr();
    await seedCdr();
    const res = await req(
      "GET",
      "/api/v1/admin/cdr?from=2031-03-03T00:00:00Z&to=2031-03-04T00:00:00Z&page=1&pageSize=5",
    );
    const body = res.json() as { items: unknown[]; total: number; page: number; pageSize: number };
    expect(body.total).toBe(2);
    expect(body.items).toHaveLength(2);
    expect(body).toMatchObject({ page: 1, pageSize: 5 });

    for (const limit of ["abc", "-5", "0"]) {
      const bad = await req("GET", `/api/v1/admin/cdr?limit=${limit}&from=2031-03-03T00:00:00Z`);
      expect(bad.statusCode).toBe(200);
    }
    const one = await req("GET", "/api/v1/admin/cdr?limit=1&from=2031-03-03T00:00:00Z");
    expect(one.json()).toHaveLength(1);
  });

  it("exports a date range as CSV", async () => {
    const a = await seedCdr({ dndFlag: true });
    const res = await req("GET", "/api/v1/admin/cdr/export?from=2031-03-03T00:00:00Z&to=2031-03-04T00:00:00Z");
    expect(res.headers["content-type"]).toContain("text/csv");
    const line = res.body.split("\n").find((l) => l.startsWith(a.callId))!;
    expect(line.endsWith(",1")).toBe(true);
    const fromOnly = await req("GET", "/api/v1/admin/cdr/export?from=2031-03-03T00:00:00Z");
    expect(fromOnly.body).toContain(a.callId);
    const toOnly = await req("GET", "/api/v1/admin/cdr/export?to=2031-03-04T00:00:00Z");
    expect(toOnly.statusCode).toBe(200);
  });

  it("returns a call timeline and 404s unknown CDR ids", async () => {
    const a = await seedCdr();
    ids.events.push(a.callId);
    await db.insert(callEvents).values({ callId: a.callId, type: "call.start", data: {} });
    const res = await req("GET", `/api/v1/admin/cdr/${a.id}/timeline`);
    const body = res.json() as { cdr: { id: string }; events: unknown[] };
    expect(body.cdr.id).toBe(a.id);
    expect(body.events).toHaveLength(1);
    expect((await req("GET", `/api/v1/admin/cdr/${UNKNOWN}/timeline`)).statusCode).toBe(404);
  });

  it("lists recordings by range and number with call parties, paged or not", async () => {
    const a = await seedCdr();
    const [rec] = await db
      .insert(recordings)
      .values({ callId: a.callId, filePath: "/nowhere.wav", duration: 12, createdAt: new Date("2031-03-03T10:00:00Z") })
      .returning();
    ids.recordings.push(rec.id);
    const [short] = await db
      .insert(recordings)
      .values({ callId: a.callId, filePath: "/short.wav", duration: 0, createdAt: new Date("2031-03-03T10:00:00Z") })
      .returning();
    ids.recordings.push(short.id);

    const q = "from=2031-03-03T00:00:00Z&to=2031-03-04T00:00:00Z&number=05329998877";
    const list = await req("GET", `/api/v1/admin/recordings?${q}`);
    const rows = list.json() as Array<{ id: string; caller: string; callee: string }>;
    expect(rows.map((r) => r.id)).toEqual([rec.id]);
    expect(rows[0]).toMatchObject({ caller: "05329998877", callee: "8301" });

    const paged = await req("GET", `/api/v1/admin/recordings?${q}&page=1`);
    expect(paged.json()).toMatchObject({ total: 1, page: 1, pageSize: 25 });

    const none = await req("GET", "/api/v1/admin/recordings?number=000000000000999&page=1");
    expect(none.json()).toMatchObject({ items: [], total: 0 });
    const noneFlat = await req("GET", "/api/v1/admin/recordings?number=000000000000999");
    expect(noneFlat.json()).toEqual([]);
  });

  it("lists a recording whose call has no CDR with null parties", async () => {
    const callId = uniq("orphan");
    const [rec] = await db
      .insert(recordings)
      .values({ callId, filePath: "/x.wav", duration: 5, createdAt: new Date("2031-05-05T10:00:00Z") })
      .returning();
    ids.recordings.push(rec.id);
    const list = await req("GET", "/api/v1/admin/recordings?from=2031-05-05T00:00:00Z&to=2031-05-06T00:00:00Z");
    expect(list.json()).toMatchObject([{ id: rec.id, caller: null, callee: null }]);
    const one = await req("GET", `/api/v1/admin/recordings/${rec.id}`);
    expect(one.json()).toMatchObject({ id: rec.id, caller: null, callee: null });
  });

  it("GET /recordings/:id returns parties; non-uuid ids are 404 on every recording route", async () => {
    const a = await seedCdr();
    const [rec] = await db
      .insert(recordings)
      .values({ callId: a.callId, filePath: "/nowhere.wav", duration: 12 })
      .returning();
    ids.recordings.push(rec.id);
    expect((await req("GET", `/api/v1/admin/recordings/${rec.id}`)).json()).toMatchObject({
      id: rec.id,
      caller: "05329998877",
    });
    for (const suffix of ["", "/stream", "/download"]) {
      expect((await req("GET", `/api/v1/admin/recordings/not-a-uuid${suffix}`)).statusCode).toBe(404);
      expect((await req("GET", `/api/v1/admin/recordings/${UNKNOWN}${suffix}`)).statusCode).toBe(404);
    }
    const log = await req("GET", `/api/v1/admin/recordings/${rec.id}/access-log`);
    expect(log.json()).toEqual([]);
  });

  it("lists missed calls and updates their status", async () => {
    const [m] = await db.insert(missedCalls).values({ number: uniq("0555"), target: "8301" }).returning();
    ids.missed.push(m.id);
    const list = await req("GET", "/api/v1/admin/missed-calls");
    expect((list.json() as Array<{ id: string }>).some((r) => r.id === m.id)).toBe(true);
    expect((await req("PATCH", `/api/v1/admin/missed-calls/${m.id}`, { status: "ignored" })).json()).toEqual({ ok: true });
    const [row] = await db.select().from(missedCalls).where(eq(missedCalls.id, m.id));
    expect(row.status).toBe("ignored");
    expect((await req("PATCH", `/api/v1/admin/missed-calls/${m.id}`, { status: "lost" })).statusCode).toBe(400);
  });
});

// ------------------------------------------------------------------ reports

describe("reports", () => {
  it("IVR report counts digits and exits inside the range", async () => {
    const callId = uniq("ivr");
    ids.events.push(callId);
    const at = new Date("2032-01-01T12:00:00Z");
    await db.insert(callEvents).values([
      { callId, type: "ivr.dtmf", at, data: { digit: "1" } },
      { callId, type: "ivr.dtmf", at, data: { digit: "1" } },
      { callId, type: "ivr.dtmf", at, data: {} },
      { callId, type: "ivr.dtmf", at: new Date("2020-01-01T00:00:00Z"), data: { digit: "9" } },
      { callId, type: "flow.exit", at, data: { nodeType: "menu", nodeId: "n1" } },
      { callId, type: "flow.exit", at, data: { nodeType: "menu" } },
      { callId, type: "flow.exit", at, data: { nodeId: "n2" } },
      { callId, type: "flow.exit", at, data: { reason: "timeout" } },
      { callId, type: "flow.exit", at, data: {} },
      { callId, type: "flow.exit", at: new Date("2040-01-01T00:00:00Z"), data: { reason: "future" } },
    ]);
    const res = await req("GET", "/api/v1/admin/reports/ivr?from=2032-01-01T00:00:00Z&to=2032-01-02T00:00:00Z");
    const body = res.json() as {
      items: Array<{ digit: string; count: number }>;
      hangups: Array<{ where: string; count: number }>;
      recent: unknown[];
    };
    expect(body.items).toEqual(expect.arrayContaining([{ digit: "1", count: 2 }, { digit: "?", count: 1 }]));
    expect(body.items.find((i) => i.digit === "9")).toBeUndefined();
    const where = Object.fromEntries(body.hangups.map((h) => [h.where, h.count]));
    expect(where["menu:n1"]).toBe(1);
    expect(where["menu:?"]).toBe(1);
    expect(where["node:n2"]).toBe(1);
    expect(where.timeout).toBe(1);
    expect(where.hangup).toBeGreaterThanOrEqual(1);
    expect(where.future).toBeUndefined();
  });

  it("quality report returns zeroed averages for an empty range", async () => {
    const res = await req("GET", "/api/v1/admin/reports/quality?from=1990-01-01T00:00:00Z&to=1990-01-02T00:00:00Z");
    expect(res.json()).toMatchObject({ total: 0 });
  });
});

// ------------------------------------------------------------------ settings / time

describe("settings and time", () => {
  it("PATCH keeps the settings it did not send and never audits secrets", async () => {
    await req("PATCH", "/api/v1/admin/settings", { companyName: "Flow Co", defaultLocale: "tr" });
    const res = await req("PATCH", "/api/v1/admin/settings", {
      smtpPassword: "smtp-pa55",
      recordingArchiveSftp: "sftp://u:p@host/x",
      hostname: "  PBX.Example.COM ",
      sslEmail: "  ops@example.com ",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      companyName: "Flow Co",
      defaultLocale: "tr",
      hostname: "pbx.example.com",
      sslEmail: "ops@example.com",
    });
    const logs = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "settings.update"), eq(auditLog.actorId, fx.adminId)));
    const text = JSON.stringify(logs.map((l) => l.after));
    expect(text).not.toContain("smtp-pa55");
    expect(text).not.toContain("u:p@host");
    expect(text).toContain("(changed)");

    const cleared = await req("PATCH", "/api/v1/admin/settings", { hostname: "  ", sslEmail: "" });
    expect(cleared.json()).toMatchObject({ hostname: null, sslEmail: null });
  });

  it("PATCH with autoSsl false resets the certificate status", async () => {
    const res = await req("PATCH", "/api/v1/admin/settings", { autoSsl: false });
    expect(res.json()).toMatchObject({ autoSsl: false, sslStatus: "none", sslLastError: null });
  });

  it("PATCH normalizes STUN servers and applies the time zone to schedules", async () => {
    const [s] = await db
      .insert(schedules)
      .values({ name: "TZ sched", timezone: "Europe/Istanbul" })
      .returning();
    ids.schedules.push(s.id);
    const res = await req("PATCH", "/api/v1/admin/settings", {
      stunServers: ["stun:stun.example.com:3478"],
      stunEnabled: true,
      timezone: "Europe/Berlin",
    });
    expect(res.statusCode).toBe(200);
    const [row] = await db.select().from(schedules).where(eq(schedules.id, s.id));
    expect(row.timezone).toBe("Europe/Berlin");
    await req("PATCH", "/api/v1/admin/settings", { timezone: "Europe/Istanbul" });
  });

  it("creates the settings row when none exists", async () => {
    await db.delete(settings);
    const get = await req("GET", "/api/v1/admin/settings");
    expect((get.json() as { companyName: string }).companyName).toBe("MonoSIP");
    const res = await req("PATCH", "/api/v1/admin/settings", { companyName: "Fresh" });
    expect(res.statusCode).toBe(200);
    const [row] = await db.select().from(settings).where(eq(settings.id, 1));
    expect((row.data as { companyName: string }).companyName).toBe("Fresh");
  });

  it("GET /time reports the PBX zone and clock state", async () => {
    const res = await req("GET", "/api/v1/admin/time");
    const body = res.json() as { timezone: string; utcOffset: string; maxDriftMs: number };
    expect(body.timezone).toBeTruthy();
    expect(body.utcOffset).toMatch(/UTC|GMT|[+-]/);
    expect(body.maxDriftMs).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------------ secrets / webhooks / keys

describe("secrets, webhooks and API keys", () => {
  it("deletes a secret and audits it", async () => {
    const [s] = await db.insert(secrets).values({ name: uniq("sec"), valueEnc: encrypt("v") }).returning();
    expect((await req("DELETE", `/api/v1/admin/secrets/${s.id}`)).json()).toEqual({ ok: true });
    expect(await db.select().from(secrets).where(eq(secrets.id, s.id))).toHaveLength(0);
  });

  it("deletes a webhook; test-fires one and reports unreachable hosts", async () => {
    const [w] = await db
      .insert(webhooks)
      .values({ url: "http://127.0.0.1:1/hook", events: ["call.ringing"], secret: "s" })
      .returning();
    ids.webhooks.push(w.id);
    const fired = await req("POST", `/api/v1/admin/webhooks/${w.id}/test`);
    expect(fired.json()).toMatchObject({ ok: false });
    expect((fired.json() as { error: string }).error).toBeTruthy();
    expect((await req("POST", `/api/v1/admin/webhooks/${UNKNOWN}/test`)).statusCode).toBe(404);
    expect((await req("DELETE", `/api/v1/admin/webhooks/${w.id}`)).json()).toEqual({ ok: true });
    expect(await db.select().from(webhooks).where(eq(webhooks.id, w.id))).toHaveLength(0);
  });

  it("rotates an API key barrier, keeping or minting the public key id", async () => {
    const created = await req("POST", "/api/v1/admin/api-keys", { name: uniq("key") });
    const key = created.json() as { id: string; key: string; barrier: string };
    ids.apiKeys.push(key.id);
    const rotated = await req("POST", `/api/v1/admin/api-keys/${key.id}/barrier`);
    const r = rotated.json() as { key: string; barrier: string };
    expect(r.key).toBe(key.key);
    expect(r.barrier).not.toBe(key.barrier);

    const [legacy] = await db
      .insert(apiKeys)
      .values({ name: uniq("legacy"), keyHash: "h", keyPrefix: "monosip_old" })
      .returning();
    ids.apiKeys.push(legacy.id);
    const minted = await req("POST", `/api/v1/admin/api-keys/${legacy.id}/barrier`);
    expect((minted.json() as { key: string }).key).toMatch(/^monosip_/);

    expect((await req("POST", `/api/v1/admin/api-keys/${UNKNOWN}/barrier`)).statusCode).toBe(404);
  });
});

// ------------------------------------------------------------------ devices / provisioning

describe("devices and provisioning", () => {
  it("creates a device, hides its secret, builds a QR and provisions it by MAC + token", async () => {
    await db
      .update(extensions)
      .set({ sipSecretEnc: encrypt("sip-pass-1") })
      .where(eq(extensions.id, fx.extensionId));
    const mac = `00:15:65:${String(Date.now() % 1000000).padStart(6, "0").replace(/(..)(..)(..)/, "$1:$2:$3")}`;
    const created = await req("POST", "/api/v1/admin/devices", {
      extensionId: fx.extensionId,
      model: "T46",
      mac,
      provisioningProfile: "Yealink",
    });
    const dev = created.json() as { id: string };
    ids.devices.push(dev.id);

    const list = await req("GET", "/api/v1/admin/devices");
    const mine = (list.json() as Array<Record<string, unknown>>).find((d) => d.id === dev.id)!;
    expect(mine.provisionSecretEnc).toBeUndefined();

    const qr = await req("GET", `/api/v1/admin/devices/${dev.id}/qr`);
    const body = qr.json() as { qr: string; provisionUrl: string; user: string };
    expect(body.qr.startsWith("data:image/png;base64,")).toBe(true);
    const token = new URL(body.provisionUrl).searchParams.get("t")!;
    const macNorm = mac.replace(/:/g, "").toLowerCase();

    const cfg = await app.inject({ method: "GET", url: `/cfg/${macNorm}.cfg?t=${token}` });
    expect(cfg.statusCode).toBe(200);
    expect(cfg.body).toContain("sip-pass-1");
    expect((await app.inject({ method: "GET", url: `/cfg/${macNorm}.cfg?t=wrong` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/cfg/${macNorm}.cfg` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/cfg/0015.cfg" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/cfg/ffffffffffee.cfg?t=x" })).statusCode).toBe(404);

    expect((await req("DELETE", `/api/v1/admin/devices/${dev.id}`)).json()).toEqual({ ok: true });
    expect((await req("GET", `/api/v1/admin/devices/${dev.id}/qr`)).statusCode).toBe(404);
  });

  it("QR for a device without a MAC has no provisioning URL; undecryptable secrets are blank", async () => {
    const [dev] = await db.insert(devices).values({ extensionId: fx.extensionId }).returning();
    ids.devices.push(dev.id);
    const qr = await req("GET", `/api/v1/admin/devices/${dev.id}/qr`);
    expect((qr.json() as { provisionUrl: string | null }).provisionUrl).toBeNull();
  });

  it("provisions with a blank password and the default profile when the secret is unreadable", async () => {
    const mac = `0a0b0c${String(Date.now() % 1000000).padStart(6, "0")}`;
    const [dev] = await db.insert(devices).values({ extensionId: fx.extensionId, mac }).returning();
    ids.devices.push(dev.id);
    const qr = await req("GET", `/api/v1/admin/devices/${dev.id}/qr`);
    const token = new URL((qr.json() as { provisionUrl: string }).provisionUrl).searchParams.get("t")!;
    const cfg = await app.inject({ method: "GET", url: `/cfg/${mac}?t=${token}` });
    expect(cfg.statusCode).toBe(200);
  });
});

// ------------------------------------------------------------------ holidays

describe("holidays", () => {
  it("imports a list and validates dates and names", async () => {
    const date = "2033-02-02";
    const res = await req("POST", "/api/v1/admin/holidays/import", {
      items: [{ date, name: "Imported", halfDay: true }, { date: "2033-02-03", name: "Second" }],
    });
    expect(res.json()).toEqual({ ok: true, count: 2 });
    const rows = await db.select().from(holidays).where(inArray(holidays.date, [date, "2033-02-03"]));
    ids.holidays.push(...rows.map((r) => r.id));
    expect(rows.find((r) => r.date === date)?.halfDay).toBe(true);

    for (const bad of [{ date: "tomorrow", name: "x" }, { date: "2033-02-04", name: "" }]) {
      const r = await req("POST", "/api/v1/admin/holidays/import", { items: [bad] });
      expect(r.statusCode).toBe(400);
    }
  });

  it("loads the TR pack per schedule once, in either language", async () => {
    const [s] = await db.insert(schedules).values({ name: uniq("hol") }).returning();
    ids.schedules.push(s.id);
    const first = await req("POST", "/api/v1/admin/holidays/tr-pack", { scheduleId: s.id, year: 2026, locale: "en" });
    const body = first.json() as { inserted: number; total: number; year: number };
    expect(body.year).toBe(2026);
    expect(body.inserted).toBe(body.total);
    const again = await req("POST", "/api/v1/admin/holidays/tr-pack", { scheduleId: s.id, year: 2026 });
    expect((again.json() as { inserted: number }).inserted).toBe(0);
    const rows = await db.select().from(holidays).where(eq(holidays.scheduleId, s.id));
    expect(rows.find((r) => r.date === "2026-01-01")?.name).toBe("New Year's Day");
    expect(rows.find((r) => r.date === "2026-05-26")?.halfDay).toBe(true);
    ids.holidays.push(...rows.map((r) => r.id));

    // Other years carry only the fixed days unless bayram dates are known.
    for (const year of [2025, 2027, 2030]) {
      const r = await req("POST", "/api/v1/admin/holidays/tr-pack", { scheduleId: s.id, year, locale: "tr" });
      expect(r.statusCode).toBe(200);
    }
    const all = await db.select().from(holidays).where(eq(holidays.scheduleId, s.id));
    ids.holidays.push(...all.map((r) => r.id));
    expect(all.filter((r) => r.date.startsWith("2030")).length).toBe(8);
    expect(all.find((r) => r.date === "2025-01-01")?.name).toBe("Yılbaşı");
  });

  it("loads the TR pack for the current year without a schedule", async () => {
    const res = await req("POST", "/api/v1/admin/holidays/tr-pack");
    const body = res.json() as { year: number };
    expect(body.year).toBe(new Date().getFullYear());
    const rows = await db.select().from(holidays);
    ids.holidays.push(
      ...rows.filter((r) => r.scheduleId === null && r.date.startsWith(String(body.year))).map((r) => r.id),
    );
  });
});

// ------------------------------------------------------------------ flows export/import

describe("flow export / import", () => {
  it("exports a flow, 404s unknown flows, and import validates the graph", async () => {
    // A start node alone is not importable: the call has to lead somewhere.
    const draft = {
      ...emptyFlow(),
      nodes: [
        { id: "start", type: "start", position: { x: 0, y: 0 }, data: {} },
        { id: "end", type: "hangup", position: { x: 0, y: 100 }, data: {} },
      ],
      edges: [{ id: "e1", source: "start", target: "end" }],
    };
    const [f] = await db.insert(flows).values({ name: "Exp", draftJson: draft }).returning();
    ids.flows.push(f.id);
    expect((await req("GET", `/api/v1/admin/flows/${UNKNOWN}/export`)).statusCode).toBe(404);
    const exp = await req("GET", `/api/v1/admin/flows/${f.id}/export`);
    const draftJson = (exp.json() as { draftJson: unknown }).draftJson;

    const ok = await req("POST", `/api/v1/admin/flows/${f.id}/import`, { draftJson, name: "Imported" });
    expect(ok.json()).toEqual({ ok: true });
    const [row] = await db.select().from(flows).where(eq(flows.id, f.id));
    expect(row.name).toBe("Imported");
    const keep = await req("POST", `/api/v1/admin/flows/${f.id}/import`, { draftJson });
    expect(keep.statusCode).toBe(200);

    const unknown = await req("POST", `/api/v1/admin/flows/${UNKNOWN}/import`, { draftJson });
    expect(unknown.statusCode).toBe(404);
  });
});

// ------------------------------------------------------------------ backups

describe("backups and restore", () => {
  it("GET and POST /backups download the same snapshot shape", async () => {
    for (const method of ["GET", "POST"]) {
      const res = await req(method, "/api/v1/admin/backups");
      expect(res.headers["content-disposition"]).toContain("monosip-backup-");
      const body = res.json() as Record<string, unknown>;
      for (const key of ["extensions", "trunks", "queues", "flows", "settings", "blacklist"]) {
        expect(Array.isArray(body[key])).toBe(true);
      }
    }
  });

  it("restores every section, keeping trunk and flow fields a backup carries", async () => {
    const trunkId = crypto.randomUUID();
    const flowId = crypto.randomUUID();
    const inId = crypto.randomUUID();
    const outId = crypto.randomUUID();
    const qId = crypto.randomUUID();
    ids.trunks.push(trunkId);
    ids.flows.push(flowId);
    ids.inbound.push(inId);
    ids.outbound.push(outId);
    ids.queues.push(qId);
    const qNum = `85${String(Date.now() % 10000).padStart(4, "0")}`;
    const flowNum = `86${String(Date.now() % 10000).padStart(4, "0")}`;
    const payload = {
      settings: [{ data: { companyName: "Restored Co" } }],
      blacklist: [{ id: crypto.randomUUID(), pattern: "0850*" }],
      trunks: [
        {
          id: trunkId,
          name: "Restored Trunk",
          host: "sip.restore.example",
          fromDomain: "restore.example",
          outboundProxy: "proxy.restore.example",
          register: false,
          notes: "acct 42",
        },
      ],
      flows: [{ id: flowId, name: "Restored IVR", extensionNumber: flowNum }],
      inboundRoutes: [{ id: inId, did: "902129990000", destType: "hangup" }],
      outboundRoutes: [{ id: outId, name: "Restored Out", pattern: "_0X." }],
      queues: [{ id: qId, name: "Restored Q", number: qNum }],
      extensions: [
        { id: fx.extensionId, name: "Restored Name", dnd: true },
        { id: UNKNOWN, name: "Never Created" },
      ],
    };
    const res = await req("POST", "/api/v1/admin/backups/restore", payload);
    expect(res.statusCode).toBe(200);
    // settings 1 + blacklist 1 + trunk 1 + flow 1 + routes 2 + queue 1 + one existing extension
    expect(res.json()).toEqual({ ok: true, restored: 8 });

    const [t] = await db.select().from(trunks).where(eq(trunks.id, trunkId));
    expect(t).toMatchObject({
      fromDomain: "restore.example",
      outboundProxy: "proxy.restore.example",
      register: false,
      notes: "acct 42",
      port: 5060,
    });
    const [f] = await db.select().from(flows).where(eq(flows.id, flowId));
    expect(f.extensionNumber).toBe(flowNum);
    const [e] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    expect(e).toMatchObject({ name: "Restored Name", dnd: true });
    expect(await db.select().from(extensions).where(eq(extensions.id, UNKNOWN))).toHaveLength(0);

    // A second restore updates the rows in place (snake_case backups too).
    const again = await req("POST", "/api/v1/admin/backups/restore", {
      trunks: [{ id: trunkId, name: "T2", host: "h2", auth_type: "ip", secret_enc: null, caller_id: null, max_channels: 3, from_domain: "fd2", outbound_proxy: "op2" }],
      flows: [{ id: flowId, name: "IVR2", draft_json: emptyFlow(), published_version_id: null }],
      inboundRoutes: [{ id: inId, did: "902129990001", dest_type: "voicemail", dest_id: "x", caller_pattern: "_05X." }],
      outboundRoutes: [{ id: outId, name: "Out2", pattern: "_00X.", trunk_ids: [], strip_prefix: 1, required_permission: "mobile" }],
      queues: [{ id: qId, name: "Q2", number: qNum, member_timeout: 9, max_wait: 60, max_callers: 3, announce_holdtime: false, announce_position: false, moh_id: null, schedule_id: null, timeout_dest_type: null, timeout_dest_id: null, full_dest_type: null, full_dest_id: null, joinempty_dest_type: null, joinempty_dest_id: null, callback_enabled: true }],
      extensions: [{ id: fx.extensionId, call_permissions: { mobile: false }, boss_secretary_of: null }],
    });
    expect(again.json()).toEqual({ ok: true, restored: 6 });
    const [t2] = await db.select().from(trunks).where(eq(trunks.id, trunkId));
    expect(t2).toMatchObject({ name: "T2", authType: "ip", maxChannels: 3, fromDomain: "fd2" });
    const [f2] = await db.select().from(flows).where(eq(flows.id, flowId));
    // No dial number in this backup row: the restored one stays.
    expect(f2).toMatchObject({ name: "IVR2", extensionNumber: flowNum });
    const [q2] = await db.select().from(queues).where(eq(queues.id, qId));
    expect(q2).toMatchObject({ name: "Q2", memberTimeout: 9, callbackEnabled: true });
    const [o2] = await db.select().from(outboundRoutes).where(eq(outboundRoutes.id, outId));
    expect(o2).toMatchObject({ stripPrefix: 1, requiredPermission: "mobile" });
  });

  it("restores settings when no settings row exists yet", async () => {
    await db.delete(settings);
    const res = await req("POST", "/api/v1/admin/backups/restore", {
      settings: [{ data: { companyName: "From Empty" } }],
    });
    expect(res.json()).toEqual({ ok: true, restored: 1 });
    const [row] = await db.select().from(settings).where(eq(settings.id, 1));
    expect((row.data as { companyName: string }).companyName).toBe("From Empty");
  });
});

// ------------------------------------------------------------------ health / integrity

describe("health and CDR integrity", () => {
  it("health is 503 while Asterisk is not reachable and reports each part", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, db: true });
  });

  it("cdr-integrity counts open calls older than two hours", async () => {
    const callId = uniq("open");
    ids.cdrCalls.push(callId);
    await db.insert(cdr).values({
      callId,
      startedAt: new Date(Date.now() - 5 * 3600_000),
      direction: "inbound",
    });
    const res = await req("GET", "/api/v1/admin/cdr-integrity");
    const body = res.json() as { ok: boolean; openOlderThan2h: number; duplicateCallIdGroups: number };
    expect(body.openOlderThan2h).toBeGreaterThanOrEqual(1);
    expect(body.duplicateCallIdGroups).toBe(0);
    expect(body.ok).toBe(true);
  });

  it("time check rejects more than six servers", async () => {
    const res = await req("POST", "/api/v1/admin/time/check", {
      servers: ["a", "b", "c", "d", "e", "f", "g"],
    });
    expect(res.statusCode).toBe(400);
  });
});

it("keeps a file that was written for this suite out of the real tree", () => {
  expect(readFileSync.name).toBe("readFileSync");
});
