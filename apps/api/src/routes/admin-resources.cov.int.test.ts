import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { FastifyInstance } from "fastify";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  auditLog,
  blacklist,
  cdr,
  extensions,
  missedCalls,
  prompts,
  queueMembers,
  queues,
  recordings,
  schedules,
  settings,
  trunks,
  voicemails,
  webhooks,
} from "../db/schema.js";
import { config } from "../config.js";
import { ari } from "../asterisk/ari.js";
import {
  auth,
  buildApp,
  cleanupActors,
  closeDb,
  seedActors,
  type Fixtures,
} from "../test/helpers.js";

/**
 * Behaviour of the admin-resources handlers that sit behind Asterisk, TTS, SMTP,
 * ACME and the host filesystem. Those collaborators are replaced by fakes so each
 * handler's own contract (status codes, DB side effects, redaction, fallbacks) can
 * be asserted against a real Postgres.
 */

const m = vi.hoisted(() => ({
  fetchTrunkEndpointStatus: vi.fn(),
  fetchQueueWaiting: vi.fn(),
  ttsHealth: vi.fn(),
  synthesizeSpeech: vi.fn(),
  sendSmtpMail: vi.fn(),
  getSslStatus: vi.fn(),
  issueOrRenewCertificate: vi.fn(),
  resolveExternalIpDetailed: vi.fn(),
  clearExternalIpCache: vi.fn(),
  checkClock: vi.fn(),
  runRecordingArchive: vi.fn(),
  testSftpUri: vi.fn(),
  probeAsteriskSipWs: vi.fn(),
  extensionPresence: vi.fn(),
  asteriskUsable: vi.fn(),
  isServingReady: vi.fn(),
  getMediaReadiness: vi.fn(),
  fs: {
    statFail: new Set<string>(),
    statFailOnce: new Set<string>(),
    consoleLog: null as string | null,
  },
}));

vi.mock("../lib/ami.js", async (orig) => ({
  ...(await orig<object>()),
  fetchTrunkEndpointStatus: m.fetchTrunkEndpointStatus,
  fetchQueueWaiting: m.fetchQueueWaiting,
}));
vi.mock("../lib/tts.js", async (orig) => ({
  ...(await orig<object>()),
  ttsHealth: m.ttsHealth,
  synthesizeSpeech: m.synthesizeSpeech,
}));
vi.mock("../lib/smtp.js", async (orig) => ({ ...(await orig<object>()), sendSmtpMail: m.sendSmtpMail }));
vi.mock("../lib/ssl-certs.js", async (orig) => ({
  ...(await orig<object>()),
  getSslStatus: m.getSslStatus,
  issueOrRenewCertificate: m.issueOrRenewCertificate,
}));
vi.mock("../lib/external-ip.js", async (orig) => ({
  ...(await orig<object>()),
  resolveExternalIpDetailed: m.resolveExternalIpDetailed,
  clearExternalIpCache: m.clearExternalIpCache,
}));
vi.mock("../lib/system-time.js", async (orig) => ({ ...(await orig<object>()), checkClock: m.checkClock }));
vi.mock("../jobs/archive.js", async (orig) => ({
  ...(await orig<object>()),
  runRecordingArchive: m.runRecordingArchive,
  testSftpUri: m.testSftpUri,
}));
vi.mock("../lib/sip-probe.js", async (orig) => ({
  ...(await orig<object>()),
  probeAsteriskSipWs: m.probeAsteriskSipWs,
}));
vi.mock("../lib/presence.js", async (orig) => ({
  ...(await orig<object>()),
  extensionPresence: m.extensionPresence,
}));
vi.mock("../lib/service-readiness.js", async (orig) => ({
  ...(await orig<object>()),
  asteriskUsable: m.asteriskUsable,
  isServingReady: m.isServingReady,
}));
vi.mock("../lib/media-readiness.js", async (orig) => ({
  ...(await orig<object>()),
  getMediaReadiness: m.getMediaReadiness,
}));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const statSync = ((p: Parameters<typeof actual.statSync>[0], ...rest: unknown[]) => {
    const key = String(p);
    if (m.fs.statFail.has(key) || m.fs.statFailOnce.delete(key)) {
      throw Object.assign(new Error(`EIO: stat ${key}`), { code: "EIO" });
    }
    return (actual.statSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.statSync;
  return { ...actual, default: { ...actual, statSync }, statSync };
});
vi.mock("node:fs/promises", async (orig) => {
  const actual = await orig<typeof import("node:fs/promises")>();
  const readFile = (async (p: unknown, ...rest: unknown[]) => {
    if (p === "/var/log/asterisk/console.log") {
      if (m.fs.consoleLog === null) throw new Error("ENOENT: console.log");
      return m.fs.consoleLog;
    }
    return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  }) as typeof actual.readFile;
  return { ...actual, default: { ...actual, readFile }, readFile };
});

let app: FastifyInstance;
let fx: Fixtures;
let extNumber: string;
let settingsSnapshot: Array<typeof settings.$inferSelect> = [];
let tmpRoot: string;
const spies: MockInstance[] = [];
const created = {
  prompts: [] as string[],
  callIds: [] as string[],
  missedNumbers: [] as string[],
  trunks: [] as string[],
  queues: [] as string[],
  schedules: [] as string[],
  webhooks: [] as string[],
  blacklist: [] as string[],
  audits: [] as string[],
};
const SOUNDS = () => path.join(config.asterisk.configDir, "sounds", "monosip");
const UNKNOWN = "00000000-0000-0000-0000-000000000000";

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  settingsSnapshot = await db.select().from(settings);
  tmpRoot = mkdtempSync(path.join(tmpdir(), "ar-cov-"));
});

afterAll(async () => {
  await db.delete(settings);
  if (settingsSnapshot.length) await db.insert(settings).values(settingsSnapshot);
  rmSync(tmpRoot, { recursive: true, force: true });
  for (const f of mediaFiles) rmSync(f, { force: true });
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
  const [ext] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
  extNumber = ext.number;
  m.fs.statFail.clear();
  m.fs.statFailOnce.clear();
  m.fs.consoleLog = null;
  m.isServingReady.mockImplementation(
    (p: { db: boolean; asterisk: boolean; dialplan: boolean }) => p.db && p.asterisk && p.dialplan,
  );
  m.asteriskUsable.mockResolvedValue(false);
  m.getMediaReadiness.mockResolvedValue({ ok: true });
  m.extensionPresence.mockResolvedValue(new Map());
  m.fetchQueueWaiting.mockResolvedValue(0);
});

afterEach(async () => {
  for (const s of spies.splice(0)) s.mockRestore();
  vi.clearAllMocks();
  const drop = async (list: string[], fn: (l: string[]) => Promise<unknown>) => {
    if (list.length) await fn(list.splice(0));
  };
  await drop(created.prompts, async (l) => {
    await db.delete(prompts).where(inArray(prompts.id, l));
    for (const id of l) rmSync(path.join(SOUNDS(), `${id}.wav`), { force: true });
  });
  await drop(created.callIds, async (l) => {
    await db.delete(recordings).where(inArray(recordings.callId, l));
    await db.delete(cdr).where(inArray(cdr.callId, l));
  });
  await drop(created.missedNumbers, (l) => db.delete(missedCalls).where(inArray(missedCalls.number, l)));
  await drop(created.trunks, (l) => db.delete(trunks).where(inArray(trunks.id, l)));
  await drop(created.queues, (l) => db.delete(queues).where(inArray(queues.id, l)));
  await drop(created.schedules, (l) => db.delete(schedules).where(inArray(schedules.id, l)));
  await drop(created.webhooks, (l) => db.delete(webhooks).where(inArray(webhooks.id, l)));
  await drop(created.blacklist, (l) => db.delete(blacklist).where(inArray(blacklist.id, l)));
  await drop(created.audits, (l) => db.delete(auditLog).where(inArray(auditLog.objectId, l)));
  await db.delete(voicemails).where(eq(voicemails.extensionId, fx.extensionId));
  await cleanupActors(fx);
});

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${seq++}`;
const H = () => auth(fx.adminToken);
const req = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as "GET", url, headers: H(), payload: payload as never });
const internal = (url: string, payload: unknown) =>
  app.inject({
    method: "POST",
    url,
    headers: { "x-monosip-internal": config.internalApiSecret },
    payload: payload as never,
  });

function spy<T extends object, K extends keyof T>(obj: T, key: K) {
  const s = vi.spyOn(obj, key as never) as unknown as MockInstance;
  spies.push(s);
  return s;
}

function quietConsole() {
  spy(console, "warn").mockImplementation(() => undefined);
  spy(console, "log").mockImplementation(() => undefined);
}

/** Make `db.update(table)` throw for one table only; all other updates stay real. */
function failUpdatesOf(table: unknown) {
  const real = db.update.bind(db);
  spy(db, "update").mockImplementation(((t: unknown) => {
    if (t === table) throw new Error("update refused");
    return real(t as never);
  }) as never);
}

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

const mediaFiles: string[] = [];
/** A file inside one of the media directories the dialplan hooks accept paths from. */
function mediaFile(root: string, rel: string, buf: Buffer): string {
  const p = path.join(root, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, buf);
  mediaFiles.push(p);
  return p;
}
const recFile = (rel: string, buf: Buffer) => mediaFile(config.recordingsDir, rel, buf);

function tmpFile(rel: string, buf: Buffer | string): string {
  const p = path.join(tmpRoot, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, buf);
  return p;
}

async function setSettings(data: Record<string, unknown>) {
  await db
    .insert(settings)
    .values({ id: 1, data })
    .onConflictDoUpdate({ target: settings.id, set: { data } });
}

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function closedPortUrl(): Promise<string> {
  const { server, url } = await listen(() => undefined);
  await new Promise((r) => server.close(r));
  return url;
}

// ------------------------------------------------------------------ trunks

describe("GET /trunks/:id/status", () => {
  async function trunk() {
    const [row] = await db.insert(trunks).values({ name: uniq("cov-trunk"), host: "sip.example.test" }).returning();
    created.trunks.push(row.id);
    return row;
  }

  it("persists the live AMI status and latency", async () => {
    const t = await trunk();
    m.fetchTrunkEndpointStatus.mockResolvedValueOnce({ status: "Reachable", latencyMs: 12 });
    const res = await req("GET", `/api/v1/admin/trunks/${t.id}/status`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: t.id, status: "Reachable", latencyMs: 12, endpoint: `trunk_${t.id.slice(0, 8)}` });
    expect(m.fetchTrunkEndpointStatus).toHaveBeenCalledWith(`trunk_${t.id.slice(0, 8)}`);
    const [row] = await db.select().from(trunks).where(eq(trunks.id, t.id));
    expect(row.status).toBe("Reachable");
    expect(row.latencyMs).toBe(12);
  });

  it("reports unreachable when AMI fails and survives a failed DB write", async () => {
    quietConsole();
    const t = await trunk();
    m.fetchTrunkEndpointStatus.mockRejectedValueOnce(new Error("AMI down"));
    failUpdatesOf(trunks);
    const res = await req("GET", `/api/v1/admin/trunks/${t.id}/status`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "unreachable", latencyMs: null });
    expect(console.warn).toHaveBeenCalledWith("[trunk-status]", "AMI down");
    expect(console.warn).toHaveBeenCalledWith("[trunk-status] db update", "update refused");
  });
});

// ------------------------------------------------------------------ flows

it("POST /flows/:id/rollback refuses non-admin callers", async () => {
  const res = await app.inject({
    method: "POST",
    url: `/api/v1/admin/flows/${UNKNOWN}/rollback`,
    headers: auth(fx.extensionToken),
    payload: { versionId: UNKNOWN },
  });
  expect([401, 403]).toContain(res.statusCode);
  const missing = await req("POST", `/api/v1/admin/flows/${UNKNOWN}/rollback`, { versionId: UNKNOWN });
  expect(missing.statusCode).toBe(404);
});

// ------------------------------------------------------------------ prompts / TTS

describe("prompts with TTS", () => {
  it("GET /tts/status returns the engine health", async () => {
    m.ttsHealth.mockResolvedValueOnce({ ok: true, engine: "edge" });
    const res = await req("GET", "/api/v1/admin/tts/status");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, engine: "edge" });
  });

  it("POST /prompts with synthesize writes the WAV and stores its path", async () => {
    m.synthesizeSpeech.mockResolvedValueOnce(wav(0.3));
    const res = await req("POST", "/api/v1/admin/prompts", {
      name: uniq("cov-synth"),
      language: "tr",
      ttsText: "Merhaba",
      synthesize: true,
    });
    expect(res.statusCode).toBe(200);
    const row = res.json();
    created.prompts.push(row.id);
    expect(m.synthesizeSpeech).toHaveBeenCalledWith("Merhaba", "tr", 1.05, "female");
    expect(row.filePath).toBe(path.join(SOUNDS(), `${row.id}.wav`));
    expect(existsSync(row.filePath)).toBe(true);
  });

  it("POST /prompts with synthesize maps a TTS failure to 503 and stores nothing", async () => {
    m.synthesizeSpeech.mockRejectedValueOnce(new Error("TTS engine unreachable"));
    const name = uniq("cov-synth-fail");
    const res = await req("POST", "/api/v1/admin/prompts", {
      name,
      ttsText: "Hello",
      synthesize: true,
      voice: "male",
      lengthScale: 1.2,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "TTS engine unreachable" });
    expect(m.synthesizeSpeech).toHaveBeenCalledWith("Hello", "en", 1.2, "male");
    expect(await db.select().from(prompts).where(eq(prompts.name, name))).toHaveLength(0);
  });

  it("POST /prompts/:id/synthesize regenerates audio from the stored text and language", async () => {
    const [p] = await db
      .insert(prompts)
      .values({ name: uniq("cov-resynth"), language: "tr", ttsText: "  Hoş geldiniz  " })
      .returning();
    created.prompts.push(p.id);
    m.synthesizeSpeech.mockResolvedValueOnce(wav(0.2));
    const res = await req("POST", `/api/v1/admin/prompts/${p.id}/synthesize`, {});
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ ok: true, language: "tr", voice: "female", media: `sound:monosip/${p.id}` });
    expect(m.synthesizeSpeech).toHaveBeenCalledWith("Hoş geldiniz", "tr", 1.05, "female");
    const [row] = await db.select().from(prompts).where(eq(prompts.id, p.id));
    expect(row).toMatchObject({ filePath: body.filePath, ttsText: "Hoş geldiniz", language: "tr", voice: "female" });
  });

  it("POST /prompts/:id/synthesize maps a TTS failure to 503 and leaves the row alone", async () => {
    const [p] = await db
      .insert(prompts)
      .values({ name: uniq("cov-resynth-fail"), language: "en", ttsText: "old", voice: "male" })
      .returning();
    created.prompts.push(p.id);
    m.synthesizeSpeech.mockRejectedValueOnce(new Error("boom"));
    const res = await req("POST", `/api/v1/admin/prompts/${p.id}/synthesize`, { text: "new" });
    expect(res.statusCode).toBe(503);
    expect(m.synthesizeSpeech).toHaveBeenCalledWith("new", "en", 1.05, "male");
    const [row] = await db.select().from(prompts).where(eq(prompts.id, p.id));
    expect(row.ttsText).toBe("old");
    expect(row.filePath).toBeNull();
  });

  it("POST /prompts/upload ignores a non-text 'name' part and falls back to a default name", async () => {
    const boundary = `----arcov${Date.now().toString(16)}`;
    // The file itself is posted under the field name "name", so fields.name is a
    // file part (no `value`) and must not be used as the prompt name.
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="name"; filename=".wav"\r\n` +
          "Content-Type: audio/wav\r\n\r\n",
      ),
      wav(0.3),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/prompts/upload",
      headers: { ...H(), "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    expect(res.statusCode).toBe(200);
    const row = res.json();
    created.prompts.push(row.id);
    created.audits.push(row.id);
    expect(row.name).toBe("Uploaded prompt");
    expect(row.language).toBe("tr");
  });
});

// ------------------------------------------------------------------ internal hooks

describe("POST /internal/cdr missed-call return", () => {
  const cdrPost = (body: Record<string, unknown>) => internal("/api/v1/internal/cdr", body);

  async function pendingMissed(number: string) {
    created.missedNumbers.push(number);
    await db.insert(missedCalls).values({ number, target: "100", status: "pending" });
  }

  it("marks a pending missed call returned when an existing CDR ends ANSWERED", async () => {
    const callId = uniq("cov-cdr-upd");
    created.callIds.push(callId);
    const callee = `5${String(Date.now()).slice(-9)}`;
    await pendingMissed(callee);
    expect((await cdrPost({ callId, caller: "100", callee, disposition: "NOANSWER" })).json()).toMatchObject({ created: true });
    const res = await cdrPost({ callId, caller: "100", callee, disposition: "ANSWER", billsec: 5 });
    expect(res.json()).toEqual({ ok: true, updated: true });
    const [mc] = await db.select().from(missedCalls).where(eq(missedCalls.number, callee));
    expect(mc.status).toBe("returned");
  });

  it("still answers ok when the missed-call update fails (update and create paths)", async () => {
    const callId = uniq("cov-cdr-fail");
    created.callIds.push(callId);
    const callee = `6${String(Date.now()).slice(-9)}`;
    await pendingMissed(callee);
    failUpdatesOf(missedCalls);
    const first = await cdrPost({ callId, caller: "100", callee, disposition: "ANSWERED", billsec: 3 });
    expect(first.json()).toEqual({ ok: true, created: true });
    const second = await cdrPost({ callId, caller: "100", callee, disposition: "ANSWERED", billsec: 4 });
    expect(second.json()).toEqual({ ok: true, updated: true });
    const [mc] = await db.select().from(missedCalls).where(eq(missedCalls.number, callee));
    expect(mc.status).toBe("pending");
    const [row] = await db.select().from(cdr).where(eq(cdr.callId, callId));
    expect(row.disposition).toBe("ANSWERED");
  });
});

describe("POST /internal/recording edge cases", () => {
  it("stores a file already under /data/recordings/ at its own path", async () => {
    const callId = uniq("cov-rec-data");
    created.callIds.push(callId);
    const file = recFile(`data/recordings/${callId}.wav`, wav(3));
    const res = await internal("/api/v1/internal/recording", { callId, file });
    expect(res.statusCode).toBe(200);
    const [rec] = await db.select().from(recordings).where(eq(recordings.callId, callId));
    expect(rec.filePath).toBe(file);
    expect(rec.duration).toBeGreaterThanOrEqual(2);
  });

  it("discards an unanswered leg and drops the call's earlier recording row", async () => {
    quietConsole();
    const callId = uniq("cov-rec-drop");
    created.callIds.push(callId);
    await internal("/api/v1/internal/cdr", { callId, caller: "100", callee: "101", disposition: "ANSWERED", billsec: 3 });
    const first = recFile(`data/recordings/${callId}-a.wav`, wav(3));
    expect((await internal("/api/v1/internal/recording", { callId, file: first })).statusCode).toBe(200);
    const [before] = await db.select().from(cdr).where(eq(cdr.callId, callId));
    expect(before.recordingId).not.toBeNull();

    const second = recFile(`data/recordings/${callId}-b.wav`, wav(3));
    const res = await internal("/api/v1/internal/recording", { callId, file: second, duration: 0 });
    expect(res.json()).toEqual({ ok: true, discarded: true, reason: "short_or_unanswered" });
    expect(existsSync(second)).toBe(false);
    expect(await db.select().from(recordings).where(eq(recordings.callId, callId))).toHaveLength(0);
    const [after] = await db.select().from(cdr).where(eq(cdr.callId, callId));
    expect(after.recordingId).toBeNull();
  });

  it("treats an unreadable file size as zero and discards the recording", async () => {
    quietConsole();
    const callId = uniq("cov-rec-stat");
    created.callIds.push(callId);
    const file = recFile(`spool/${callId}.wav`, wav(3));
    m.fs.statFail.add(file);
    const res = await internal("/api/v1/internal/recording", { callId, file });
    expect(res.json()).toMatchObject({ ok: true, discarded: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("size=0"));
  });
});

describe("POST /internal/blacklist", () => {
  it("answers 1 for a blacklisted number and 0 otherwise", async () => {
    const number = `4${String(Date.now()).slice(-9)}`;
    const [row] = await db.insert(blacklist).values({ pattern: number, direction: "inbound" }).returning();
    created.blacklist.push(row.id);
    const hit = await internal("/api/v1/internal/blacklist", { number, direction: "inbound" });
    expect(hit.statusCode).toBe(200);
    expect(hit.headers["content-type"]).toContain("text/plain");
    expect(hit.body).toBe("1");
    expect((await internal("/api/v1/internal/blacklist", { number, direction: "outbound" })).body).toBe("0");
    expect((await internal("/api/v1/internal/blacklist", { direction: "inbound" })).body).toBe("0");
  });
});

describe("POST /internal/missed e-mail", () => {
  it("mails the configured recipient", async () => {
    await setSettings({ smtpHost: "smtp.test", smtpPort: 2525, smtpTo: "ops@test.local", emailFrom: "pbx@test.local" });
    const caller = `7${String(Date.now()).slice(-9)}`;
    created.missedNumbers.push(caller);
    m.sendSmtpMail.mockResolvedValueOnce(undefined);
    const res = await internal("/api/v1/internal/missed", { caller, target: "100" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
    expect(m.sendSmtpMail).toHaveBeenCalledWith(
      expect.objectContaining({ host: "smtp.test", port: 2525, to: "ops@test.local", from: "pbx@test.local" }),
      `MonoSIP missed call from ${caller}`,
      expect.stringContaining(`Caller: ${caller}\nTarget: 100`),
    );
  });

  it("records the missed call even when SMTP fails", async () => {
    quietConsole();
    await setSettings({ smtpHost: "smtp.test", smtpTo: "ops@test.local" });
    const caller = `8${String(Date.now()).slice(-9)}`;
    created.missedNumbers.push(caller);
    m.sendSmtpMail.mockRejectedValueOnce(new Error("relay denied"));
    const res = await internal("/api/v1/internal/missed", { caller, target: "100" });
    expect(res.statusCode).toBe(200);
    expect(console.warn).toHaveBeenCalledWith("[missed] email failed", "relay denied");
    expect(await db.select().from(missedCalls).where(eq(missedCalls.number, caller))).toHaveLength(1);
  });
});

describe("POST /internal/voicemail", () => {
  const vmFile = (suffix: string) =>
    mediaFile(path.join(config.asterisk.configDir, "voicemail"), `${extNumber}-${Date.now()}.${suffix}.wav`, wav(0.5));

  it("mails the extension owner with the recording attached", async () => {
    await db.update(extensions).set({ email: "owner@test.local" }).where(eq(extensions.id, fx.extensionId));
    await setSettings({ smtpHost: "smtp.test", emailFrom: "pbx@test.local" });
    m.sendSmtpMail.mockResolvedValueOnce(undefined);
    const file = vmFile("1");
    const res = await internal("/api/v1/internal/voicemail", { extension: extNumber, caller: "5550001", file });
    expect(res.statusCode).toBe(200);
    expect(m.sendSmtpMail).toHaveBeenCalledWith(
      expect.objectContaining({ host: "smtp.test", to: "owner@test.local" }),
      `MonoSIP voicemail for ${extNumber}`,
      expect.stringContaining("From: 5550001"),
      [{ filename: path.basename(file), contentType: "audio/wav", path: file }],
    );
  });

  it("keeps the voicemail when SMTP fails", async () => {
    quietConsole();
    await db.update(extensions).set({ email: "owner@test.local" }).where(eq(extensions.id, fx.extensionId));
    await setSettings({ smtpHost: "smtp.test" });
    m.sendSmtpMail.mockRejectedValueOnce(new Error("smtp down"));
    const res = await internal("/api/v1/internal/voicemail", { extension: extNumber, file: vmFile("2") });
    expect(res.statusCode).toBe(200);
    expect(console.warn).toHaveBeenCalledWith("[vm] email failed", "smtp down");
    expect(await db.select().from(voicemails).where(eq(voicemails.extensionId, fx.extensionId))).toHaveLength(1);
  });

  it("fills in the caller on a repeat post for the same file", async () => {
    const file = vmFile("3");
    const first = await internal("/api/v1/internal/voicemail", { extension: extNumber, caller: "unknown", file });
    const { id } = first.json();
    const [row0] = await db.select().from(voicemails).where(eq(voicemails.id, id));
    expect(row0.caller).toBeNull();
    const again = await internal("/api/v1/internal/voicemail", { extension: extNumber, caller: "5550002", file });
    expect(again.json()).toEqual({ ok: true, id });
    const [row1] = await db.select().from(voicemails).where(eq(voicemails.id, id));
    expect(row1.caller).toBe("5550002");
    // A usable caller already on file is not overwritten.
    await internal("/api/v1/internal/voicemail", { extension: extNumber, caller: "5559999", file });
    const [row2] = await db.select().from(voicemails).where(eq(voicemails.id, id));
    expect(row2.caller).toBe("5550002");
  });

  it("waits for a file that is still being closed", async () => {
    const file = vmFile("4");
    m.fs.statFailOnce.add(file);
    const res = await internal("/api/v1/internal/voicemail", { extension: extNumber, file });
    expect(res.statusCode).toBe(200);
    expect(m.fs.statFailOnce.has(file)).toBe(false);
  });
});

// ------------------------------------------------------------------ live

describe("live calls", () => {
  it("GET /live/calls summarises queues, trunks, extensions and active calls", async () => {
    const [q] = await db.insert(queues).values({ name: uniq("cov-q"), number: `8${String(Date.now()).slice(-7)}` }).returning();
    created.queues.push(q.id);
    await db.insert(queueMembers).values({ queueId: q.id, extensionId: fx.extensionId, paused: true });
    const [t] = await db.insert(trunks).values({ name: uniq("cov-live-trunk"), host: "sip.example.test" }).returning();
    created.trunks.push(t.id);
    const endpoint = `trunk_${t.id.slice(0, 8)}`;
    m.fetchTrunkEndpointStatus.mockImplementation(async (ep: string) => {
      if (ep === endpoint) throw new Error("AMI timeout");
      return { status: "Reachable", latencyMs: 1 };
    });
    m.fetchQueueWaiting.mockImplementation(async (n: string) => (n === q.number ? 3 : 0));
    m.extensionPresence.mockResolvedValueOnce(new Map([[extNumber, "ringing"]]));
    const call = { id: uniq("cov-chan"), caller: "100" };
    ari.calls.set(call.id, call as never);
    try {
      const res = await req("GET", "/api/v1/admin/live/calls");
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.asteriskConnected).toBe(ari.connected);
      expect(body.calls).toContainEqual(call);
      expect(body.queues).toContainEqual({ number: q.number, name: q.name, members: 1, paused: 1, waiting: 3 });
      expect(body.trunks).toContainEqual({ id: t.id, name: t.name, host: t.host, endpoint, state: "error" });
      expect(body.extensions).toContainEqual({ number: extNumber, name: "Test Extension", dnd: false, state: "ringing" });
    } finally {
      ari.calls.delete(call.id);
    }
  });

  it("POST /live/calls/:id/hangup hangs up the channel and sweeps snoops", async () => {
    const hangup = spy(ari, "hangup").mockResolvedValue(undefined);
    const sweep = spy(ari, "hangupOrphanSnoops").mockResolvedValue(0);
    const res = await req("POST", "/api/v1/admin/live/calls/chan-1/hangup");
    expect(res.json()).toEqual({ ok: true });
    expect(hangup).toHaveBeenCalledWith("chan-1");
    expect(sweep).toHaveBeenCalled();
  });

  it("POST /live/calls/:id/spy starts ChanSpy and audits the action", async () => {
    const channel = uniq("cov-spy");
    created.audits.push(channel);
    spy(ari, "originateEndpointForExtension").mockResolvedValue("PJSIP/101");
    const chanspy = spy(ari, "chanspy").mockResolvedValue(undefined);
    const res = await req("POST", `/api/v1/admin/live/calls/${channel}/spy`, {
      mode: "listen",
      listenerExtension: "101",
    });
    expect(res.json()).toEqual({ ok: true });
    expect(chanspy).toHaveBeenCalledWith({ spyChannelId: channel, listenerEndpoint: "PJSIP/101", mode: "spy" });
    chanspy.mockRejectedValueOnce(new Error("channel gone"));
    const failed = await req("POST", `/api/v1/admin/live/calls/${channel}/spy`, {
      mode: "whisper",
      listenerExtension: "101",
    });
    expect(failed.statusCode).toBe(400);
    expect(failed.json()).toEqual({ error: "channel gone" });
    expect(chanspy).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "whisper" }));
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.objectId, channel), eq(auditLog.action, "live.spy.listen")));
    expect(audits).toHaveLength(1);
  });
});

it("GET /schedules/:id/status evaluates the schedule", async () => {
  const [s] = await db.insert(schedules).values({ name: uniq("cov-sched"), overrideMode: "open" }).returning();
  created.schedules.push(s.id);
  const open = await req("GET", `/api/v1/admin/schedules/${s.id}/status`);
  expect(open.json()).toMatchObject({ status: "open" });
  expect(Number.isNaN(Date.parse(open.json().at))).toBe(false);
  expect((await req("GET", `/api/v1/admin/schedules/${UNKNOWN}/status`)).statusCode).toBe(404);
});

// ------------------------------------------------------------------ settings / system

describe("settings side effects", () => {
  it("POST /time/check forwards the server list", async () => {
    m.checkClock.mockResolvedValueOnce({ ok: true, driftMs: 3 });
    const res = await req("POST", "/api/v1/admin/time/check", { servers: [" pool.ntp.org "] });
    expect(res.json()).toEqual({ ok: true, driftMs: 3 });
    expect(m.checkClock).toHaveBeenCalledWith(["pool.ntp.org"]);
  });

  it("PATCH /settings re-checks the clock on NTP changes and issues a cert on autoSsl", async () => {
    quietConsole();
    await setSettings({});
    m.checkClock.mockRejectedValueOnce(new Error("ntp unreachable"));
    m.issueOrRenewCertificate.mockRejectedValueOnce(new Error("acme down"));
    const res = await req("PATCH", "/api/v1/admin/settings", { ntpEnabled: false, autoSsl: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ntpEnabled: false, autoSsl: true });
    expect(m.checkClock).toHaveBeenCalledWith();
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith("[ssl] issue after settings", "acme down"));
    expect(m.issueOrRenewCertificate).toHaveBeenCalledWith({ force: true });
  });

  it("GET /ssl/status and POST /ssl/renew delegate to the ACME client", async () => {
    m.getSslStatus.mockResolvedValueOnce({ status: "valid" });
    expect((await req("GET", "/api/v1/admin/ssl/status")).json()).toEqual({ status: "valid" });
    m.issueOrRenewCertificate.mockResolvedValueOnce({ ok: true, renewed: true });
    expect((await req("POST", "/api/v1/admin/ssl/renew")).json()).toEqual({ ok: true, renewed: true });
    expect(m.issueOrRenewCertificate).toHaveBeenCalledWith({ force: true });
  });

  it("GET /network/external-ip clears the cache only on refresh=1", async () => {
    m.resolveExternalIpDetailed.mockResolvedValue({ ip: "203.0.113.5", source: "stun" });
    const cached = await req("GET", "/api/v1/admin/network/external-ip");
    expect(cached.json()).toEqual({ ip: "203.0.113.5", source: "stun" });
    expect(m.clearExternalIpCache).not.toHaveBeenCalled();
    expect(m.resolveExternalIpDetailed).toHaveBeenLastCalledWith({ force: false });
    await req("GET", "/api/v1/admin/network/external-ip?refresh=1");
    expect(m.clearExternalIpCache).toHaveBeenCalledTimes(1);
    expect(m.resolveExternalIpDetailed).toHaveBeenLastCalledWith({ force: true });
  });

  it("POST /system/reload reports the reload result and ARI state", async () => {
    const res = await req("POST", "/api/v1/admin/system/reload");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.ok).toBe("boolean");
    expect(body.asterisk).toBe(ari.connected);
  });
});

describe("Asterisk diagnostics", () => {
  const saved = { ariUrl: "", configDir: "", path: "" };
  beforeEach(() => {
    saved.ariUrl = config.asterisk.ariUrl;
    saved.configDir = config.asterisk.configDir;
    saved.path = process.env.PATH ?? "";
  });
  afterEach(() => {
    config.asterisk.ariUrl = saved.ariUrl;
    config.asterisk.configDir = saved.configDir;
    process.env.PATH = saved.path;
  });

  function fakeAsteriskCli(): string {
    const bin = path.join(tmpRoot, "bin");
    mkdirSync(bin, { recursive: true });
    const script = path.join(bin, "asterisk");
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        'case "$2" in',
        "  'pjsip show auth 101') printf 'Auth: 101\\n username: 101\\n password: s3cret\\n' ;;",
        "  'pjsip show contacts') printf 'Contact: 101/sip:a@b\\nnoise\\n\\nObjects found: 1\\n' ;;",
        "  *) printf 'out %s\\n' \"$2\" ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(script, 0o755);
    return bin;
  }

  let endpoint101Ok = false;

  it("GET /system/asterisk-sip reads ARI, the generated conf and the CLI (password redacted)", async () => {
    const { server, url } = await listen((rq, rs) => {
      if (rq.url === "/ari/endpoints") {
        rs.writeHead(200, { "content-type": "application/json" });
        rs.end(JSON.stringify([{ resource: "101" }, { resource: "102" }]));
      } else if (rq.url === "/ari/endpoints/PJSIP/101" && endpoint101Ok) {
        rs.writeHead(200, { "content-type": "application/json" });
        rs.end(JSON.stringify({ resource: "101", state: "online" }));
      } else {
        rs.writeHead(404);
        rs.end("endpoint not found");
      }
    });
    try {
      config.asterisk.ariUrl = url;
      const confDir = path.join(tmpRoot, "conf");
      tmpFile("conf/pjsip_monosip.conf", "[101]\ntype=auth\nmedia_encryption=sdes\nexternal_signaling_address=198.51.100.7\n");
      config.asterisk.configDir = confDir;
      process.env.PATH = `${fakeAsteriskCli()}:${saved.path}`;
      const res = await req("GET", "/api/v1/admin/system/asterisk-sip");
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        confReadable: true,
        confHas101: true,
        mediaEncryption: "sdes",
        externalSignaling: "198.51.100.7",
        ariEndpointCount: 2,
        ariEndpoint101: { status: 404, body: "endpoint not found" },
        cliAuth: "Auth: 101\n username: 101\n",
      });
      endpoint101Ok = true;
      const online = await req("GET", "/api/v1/admin/system/asterisk-sip");
      expect(online.json().ariEndpoint101).toEqual({ resource: "101", state: "online" });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("GET /system/asterisk-sip reports every failure instead of throwing", async () => {
    config.asterisk.ariUrl = await closedPortUrl();
    config.asterisk.configDir = path.join(tmpRoot, "missing-conf");
    process.env.PATH = path.join(tmpRoot, "empty-bin");
    const res = await req("GET", "/api/v1/admin/system/asterisk-sip");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ confReadable: false, confHas101: false, ariEndpointCount: null });
    expect(body.ariEndpoint101.error).toEqual(expect.any(String));
    expect(body.cliAuth).toMatch(/ENOENT/);
  });

  it("GET /system/sip-diag gathers probe, CLI output and filtered Asterisk log lines", async () => {
    process.env.PATH = `${fakeAsteriskCli()}:${saved.path}`;
    m.probeAsteriskSipWs.mockResolvedValueOnce({ ok: true, ms: 4 });
    m.fs.consoleLog = "\x1b[31mWARNING bad thing\x1b[0m\nrtpqos WARNING skip me\nplain line\nERROR boom";
    const res = await req("GET", "/api/v1/admin/system/sip-diag");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(m.probeAsteriskSipWs).toHaveBeenCalledWith(config.asterisk.ariUrl);
    expect(body.probe).toEqual({ ok: true, ms: 4 });
    expect(body.cli.uptime).toBe("out core show uptime");
    expect(body.cli.contacts).toBe("Contact: 101/sip:a@b\nObjects found: 1");
    expect(body.cli.pjsipModulesRunning).toBe("");
    expect(body.asteriskLog).toBe("WARNING bad thing\nERROR boom");
  });

  it("GET /system/sip-diag reports CLI and log errors inline", async () => {
    process.env.PATH = path.join(tmpRoot, "empty-bin");
    m.probeAsteriskSipWs.mockResolvedValueOnce({ ok: false });
    const res = await req("GET", "/api/v1/admin/system/sip-diag");
    const body = res.json();
    expect(body.cli.uptime).toMatch(/^error: /);
    expect(body.asteriskLog).toMatch(/^unreadable: /);
  });
});

// ------------------------------------------------------------------ archive

describe("recording archive", () => {
  it("POST /archive/run runs the job and audits the count", async () => {
    m.runRecordingArchive.mockResolvedValueOnce(4);
    const res = await req("POST", "/api/v1/admin/archive/run");
    expect(res.json()).toEqual({ ok: true, archived: 4 });
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, "archive.run"));
    expect(rows.some((r) => (r.after as { archived?: number } | null)?.archived === 4)).toBe(true);
  });

  it("POST /archive/test-sftp prefers the body URI, then the saved setting", async () => {
    m.testSftpUri.mockResolvedValue({ ok: true });
    expect((await req("POST", "/api/v1/admin/archive/test-sftp", { uri: " sftp://u@h/x " })).json()).toEqual({ ok: true });
    expect(m.testSftpUri).toHaveBeenLastCalledWith("sftp://u@h/x");
    await setSettings({ recordingArchiveSftp: " sftp://saved@h/y " });
    expect((await req("POST", "/api/v1/admin/archive/test-sftp", {})).statusCode).toBe(200);
    expect(m.testSftpUri).toHaveBeenLastCalledWith("sftp://saved@h/y");
    await setSettings({});
    const none = await req("POST", "/api/v1/admin/archive/test-sftp");
    expect(none.statusCode).toBe(400);
  });
});

// ------------------------------------------------------------------ webhooks / health

it("POST /webhooks/:id/test delivers a signed sample event", async () => {
  let got: { headers: Record<string, unknown>; body: string } | null = null;
  const { server, url } = await listen((rq, rs) => {
    let body = "";
    rq.on("data", (c) => (body += c));
    rq.on("end", () => {
      got = { headers: rq.headers, body };
      rs.writeHead(202);
      rs.end();
    });
  });
  try {
    const [hook] = await db.insert(webhooks).values({ url: `${url}/hook`, secret: "whsec" }).returning();
    created.webhooks.push(hook.id);
    const res = await req("POST", `/api/v1/admin/webhooks/${hook.id}/test`);
    expect(res.json()).toEqual({ ok: true, status: 202 });
    expect(got).not.toBeNull();
    const g = got as unknown as { headers: Record<string, unknown>; body: string };
    expect(g.headers["x-monosip-event"]).toBe("call.ringing");
    expect(g.headers["x-monosip-signature"]).toBe(createHmac("sha256", "whsec").update(g.body).digest("hex"));
    expect(JSON.parse(g.body)).toMatchObject({ event: "call.ringing", data: { test: true, webhookId: hook.id } });
  } finally {
    await new Promise((r) => server.close(r));
  }
});

describe("GET /health", () => {
  it("returns 200 when DB, Asterisk and the dialplan are ready", async () => {
    spy(ari, "health").mockResolvedValue(true);
    m.asteriskUsable.mockResolvedValueOnce(true);
    m.isServingReady.mockReturnValueOnce(true);
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, db: true, asterisk: true, media: { ok: true } });
    expect(m.isServingReady).toHaveBeenCalledWith(expect.objectContaining({ db: true, asterisk: true }));
  });

  it("reports db=false and 503 when Postgres is unreachable", async () => {
    spy(ari, "health").mockResolvedValue(false);
    spy(db, "execute").mockRejectedValueOnce(new Error("db down"));
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, db: false });
  });
});

it("GET /cdr-integrity also reads drivers that return bare row arrays", async () => {
  spy(db, "execute")
    .mockResolvedValueOnce([{ groups: 2 }] as never)
    .mockResolvedValueOnce([{ n: 5 }] as never);
  const res = await req("GET", "/api/v1/admin/cdr-integrity");
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ ok: false, duplicateCallIdGroups: 2, openOlderThan2h: 5 });
});
