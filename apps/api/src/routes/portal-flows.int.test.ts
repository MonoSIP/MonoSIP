import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";
import { db } from "../db/client.js";
import {
  cdr,
  extensionForwarding,
  extensions,
  missedCalls,
  recordingAccessLog,
  recordings,
  voicemails,
} from "../db/schema.js";
import { decrypt, encrypt, scryptVerify } from "../lib/crypto.js";
import { config } from "../config.js";
import { ari } from "../asterisk/ari.js";

// Asterisk/TTS are external processes; their entry points are the boundary.
vi.mock("../asterisk/config-writer.js", () => ({
  writeAsteriskConfig: vi.fn(async () => undefined),
  tryReloadAsterisk: vi.fn(async () => true),
}));
vi.mock("../lib/tts.js", () => ({
  synthesizeSpeech: vi.fn(async () => Buffer.from("wav")),
  synthesizeSpeechDetailed: vi.fn(async () => ({ wav: Buffer.from("wav"), fallback: false })),
  writePromptWav: vi.fn(async () => undefined),
}));
vi.mock("../lib/astdb-dnd.js", () => ({ syncDndAstDb: vi.fn(async () => undefined) }));
vi.mock("../lib/voicemail-inbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/voicemail-inbox.js")>();
  return { ...actual, importMailboxFiles: vi.fn(async () => undefined) };
});
vi.mock("../lib/auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth.js")>();
  return { ...actual, requireExtension: vi.fn(actual.requireExtension) };
});
vi.mock("../lib/recording-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/recording-files.js")>();
  return { ...actual, browserWavBytes: vi.fn(async () => Buffer.alloc(256, 1)) };
});

const { tryReloadAsterisk } = await import("../asterisk/config-writer.js");
const { synthesizeSpeech, writePromptWav } = await import("../lib/tts.js");
const { syncDndAstDb } = await import("../lib/astdb-dnd.js");
const { importMailboxFiles } = await import("../lib/voicemail-inbox.js");
const { browserWavBytes } = await import("../lib/recording-files.js");
const { requireExtension } = await import("../lib/auth.js");

let app: FastifyInstance;
let fx: Fixtures;
let other: Fixtures;
let myNumber: string;
let dir: string;
let seq = 0;
const tag = () => `${Date.now().toString(36)}${seq++}`;
const cdrIds: string[] = [];
const recIds: string[] = [];
const savedConfigDir = config.asterisk.configDir;
const savedSipDomain = config.sipDomain;
const savedWss = config.sipWssUrl;

const me = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown, headers = {}) =>
  app.inject({
    method,
    url,
    headers: { ...auth(fx.extensionToken), ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

async function setExt(values: Partial<typeof extensions.$inferInsert>) {
  await db.update(extensions).set(values).where(eq(extensions.id, fx.extensionId));
}

async function addCdr(values: Partial<typeof cdr.$inferInsert> = {}) {
  const callId = `pc-${tag()}`;
  const [row] = await db
    .insert(cdr)
    .values({ callId, startedAt: new Date(), direction: "internal", ...values })
    .returning();
  cdrIds.push(callId);
  return row;
}

async function addRecording(callId: string, opts: { bytes?: number; duration?: number; file?: string } = {}) {
  const file = opts.file ?? path.join(dir, `rec-${tag()}.wav`);
  if (opts.bytes !== undefined) writeFileSync(file, Buffer.alloc(opts.bytes, 7));
  const [rec] = await db
    .insert(recordings)
    .values({ callId, filePath: file, duration: opts.duration ?? 10 })
    .returning();
  recIds.push(rec.id);
  return rec;
}

async function addVoicemail(extensionId: string, bytes: number | null) {
  const file = path.join(dir, `vm-${tag()}.wav`);
  if (bytes !== null) writeFileSync(file, Buffer.alloc(bytes, 3));
  const [vm] = await db.insert(voicemails).values({ extensionId, caller: "555", filePath: file }).returning();
  return vm;
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  dir = mkdtempSync(path.join(tmpdir(), "portal-flows-"));
});

beforeEach(async () => {
  fx = await seedActors();
  other = await seedActors();
  const [row] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
  myNumber = row.number;
  vi.mocked(tryReloadAsterisk).mockClear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  config.asterisk.configDir = savedConfigDir;
  config.sipDomain = savedSipDomain;
  config.sipWssUrl = savedWss;
  if (recIds.length) await db.delete(recordings).where(inArray(recordings.id, recIds.splice(0)));
  if (cdrIds.length) await db.delete(cdr).where(inArray(cdr.callId, cdrIds.splice(0)));
  await db.delete(missedCalls).where(inArray(missedCalls.target, [myNumber]));
  await cleanupActors(fx);
  await cleanupActors(other);
});

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await app.close();
  await closeDb();
});

describe("GET /api/v1/me", () => {
  it("includes voicemail greeting fields and the PBX time zone", async () => {
    await setExt({ voicemailGreeting: "Hi", voicemailGreetingLang: "tr" });
    const res = await me("GET", "/api/v1/me");
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ id: fx.extensionId, number: myNumber, voicemailGreeting: "Hi", voicemailGreetingLang: "tr" });
    expect(typeof body.timezone).toBe("string");
  });

  it("returns 401 once portal access is revoked mid-session", async () => {
    await setExt({ portalEnabled: false });
    expect((await me("GET", "/api/v1/me")).statusCode).toBe(401);
  });
});

describe("GET /api/v1/me/sip-credentials", () => {
  it("returns the decrypted SIP secret with the configured SIP domain", async () => {
    config.sipDomain = "sip.example.com";
    config.sipWssUrl = "";
    await setExt({ sipSecretEnc: encrypt("Secr3t!pw") });
    const res = await me("GET", "/api/v1/me/sip-credentials", undefined, { "x-forwarded-host": "pbx.example.com:8443" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      extension: myNumber,
      password: "Secr3t!pw",
      domain: "sip.example.com",
      websocketUrl: "ws://pbx.example.com/asterisk-ws",
      displayName: "Test Extension",
      expiresIn: 300,
    });
  });

  it("falls back to the request host as SIP domain and wss behind an https proxy", async () => {
    config.sipDomain = "localhost";
    config.sipWssUrl = "";
    await setExt({ sipSecretEnc: encrypt("Secr3t!pw") });
    const res = await me("GET", "/api/v1/me/sip-credentials", undefined, {
      "x-forwarded-host": "edge.example.org",
      "x-forwarded-proto": "https",
    });
    expect(res.json()).toMatchObject({ domain: "edge.example.org", websocketUrl: "wss://edge.example.org/asterisk-ws" });
  });

  it("keeps the configured domain when no usable host is present", async () => {
    config.sipDomain = "localhost";
    config.sipWssUrl = "wss://fixed.example/ws";
    await setExt({ sipSecretEnc: encrypt("Secr3t!pw") });
    const res = await me("GET", "/api/v1/me/sip-credentials", undefined, { "x-forwarded-host": ":443" });
    expect(res.json()).toMatchObject({ domain: "localhost", websocketUrl: "wss://fixed.example/ws" });
  });

  it("uses the first X-Forwarded-Host when the header repeats, else the Host header", async () => {
    config.sipDomain = "localhost";
    config.sipWssUrl = "";
    await setExt({ sipSecretEnc: encrypt("Secr3t!pw") });
    const repeated = await me("GET", "/api/v1/me/sip-credentials", undefined, {
      "x-forwarded-host": ["first.example.net:8443", "second.example.net"],
    });
    expect(repeated.json()).toMatchObject({ domain: "first.example.net", websocketUrl: "ws://first.example.net/asterisk-ws" });
    const plain = await me("GET", "/api/v1/me/sip-credentials", undefined, { host: "host-header.example.com" });
    expect(plain.json()).toMatchObject({ domain: "host-header.example.com" });
  });

  it("500 with a clear message when the stored secret cannot be decrypted", async () => {
    // seedActors stores "enc", which is not a valid ciphertext.
    const res = await me("GET", "/api/v1/me/sip-credentials");
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "SIP secret unavailable" });
  });
});

describe("call history", () => {
  it("GET /me/calls lists only calls involving the extension", async () => {
    const mine = await addCdr({ caller: myNumber, callee: "200" });
    const theirs = await addCdr({ caller: "300", callee: "301" });
    const res = await me("GET", "/api/v1/me/calls");
    const ids = (res.json() as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
  });

  it("missed calls: list, then /seen marks only pending unseen rows as seen", async () => {
    await db.insert(missedCalls).values([
      { number: "5551", target: myNumber, status: "pending" },
      { number: "5552", target: myNumber, status: "called-back" },
    ]);
    const list = await me("GET", "/api/v1/me/missed-calls");
    expect((list.json() as unknown[]).length).toBe(2);
    const seen = await me("POST", "/api/v1/me/missed-calls/seen");
    expect(seen.json()).toEqual({ ok: true });
    const rows = await db.select().from(missedCalls).where(eq(missedCalls.target, myNumber));
    expect(rows.find((r) => r.number === "5551")?.seen).toBe(true);
    expect(rows.find((r) => r.number === "5552")?.seen).toBe(false);
  });
});

describe("recordings", () => {
  it("lists nothing when listening is not allowed", async () => {
    await setExt({ recordingListenAllowed: false });
    const call = await addCdr({ extensionNumber: myNumber });
    await addRecording(call.callId);
    expect((await me("GET", "/api/v1/me/recordings")).json()).toEqual([]);
  });

  it("lists nothing when the extension has no calls", async () => {
    await setExt({ recordingListenAllowed: true });
    expect((await me("GET", "/api/v1/me/recordings")).json()).toEqual([]);
  });

  it("lists own non-empty recordings with the call parties", async () => {
    await setExt({ recordingListenAllowed: true });
    const call = await addCdr({ caller: myNumber, callee: "777" });
    const rec = await addRecording(call.callId, { duration: 12 });
    await addRecording(call.callId, { duration: 0 });
    const unknownLength = await addRecording(call.callId);
    await db.update(recordings).set({ duration: null }).where(eq(recordings.id, unknownLength.id));
    const foreign = await addCdr({ caller: "1", callee: "2" });
    const notMine = await addRecording(foreign.callId);
    const res = await me("GET", "/api/v1/me/recordings");
    const rows = res.json() as Array<{ id: string; caller: string; callee: string }>;
    expect(rows.map((r) => r.id)).toEqual([rec.id]);
    expect(rows[0]).toMatchObject({ caller: myNumber, callee: "777" });
    expect(rows.map((r) => r.id)).not.toContain(notMine.id);
  });

  it("still lists an older own recording behind 200 newer PBX-wide recordings", async () => {
    await setExt({ recordingListenAllowed: true });
    const call = await addCdr({ extensionNumber: myNumber });
    const mine = await addRecording(call.callId);
    await db
      .update(recordings)
      .set({ createdAt: new Date(Date.now() - 86_400_000) })
      .where(eq(recordings.id, mine.id));
    const noise = await db
      .insert(recordings)
      .values(
        Array.from({ length: 201 }, (_, i) => ({
          callId: `noise-${tag()}-${i}`,
          filePath: "/nonexistent",
          duration: 5,
        })),
      )
      .returning({ id: recordings.id });
    recIds.push(...noise.map((n) => n.id));
    // Regression: the route took the newest 200 recordings PBX-wide and
    // filtered them, so this one vanished from the portal.
    const rows = (await me("GET", "/api/v1/me/recordings")).json() as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toContain(mine.id);
  });

  it("streams an owned recording and writes an access-log row", async () => {
    await setExt({ recordingListenAllowed: true });
    const call = await addCdr({ callee: myNumber });
    const rec = await addRecording(call.callId, { bytes: 512 });
    const res = await me("GET", `/api/v1/me/recordings/${rec.id}/stream`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("audio/");
    expect(res.headers["content-length"]).toBe("512");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.rawPayload.length).toBe(512);
    const log = await db.select().from(recordingAccessLog).where(eq(recordingAccessLog.recordingId, rec.id));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorType: "extension", actorId: fx.extensionId, action: "stream" });
  });

  it("stream guards: 403 not allowed, 404 missing/foreign/malformed, 404 for a tiny file", async () => {
    const call = await addCdr({ caller: myNumber });
    const rec = await addRecording(call.callId, { bytes: 512 });
    await setExt({ recordingListenAllowed: false });
    expect((await me("GET", `/api/v1/me/recordings/${rec.id}/stream`)).statusCode).toBe(403);

    await setExt({ recordingListenAllowed: true });
    const missingFile = await addRecording(call.callId);
    expect((await me("GET", `/api/v1/me/recordings/${missingFile.id}/stream`)).statusCode).toBe(404);
    expect((await me("GET", "/api/v1/me/recordings/00000000-0000-4000-8000-000000000000/stream")).statusCode).toBe(404);
    // Regression: a malformed id reached Postgres and came back as a 500.
    expect((await me("GET", "/api/v1/me/recordings/not-a-uuid/stream")).statusCode).toBe(404);

    const foreignCall = await addCdr({ caller: "1", callee: "2" });
    const foreign = await addRecording(foreignCall.callId, { bytes: 512 });
    expect((await me("GET", `/api/v1/me/recordings/${foreign.id}/stream`)).statusCode).toBe(404);

    const tiny = await addRecording(call.callId, { bytes: 10 });
    const t = await me("GET", `/api/v1/me/recordings/${tiny.id}/stream`);
    expect(t.statusCode).toBe(404);
    expect(t.json()).toEqual({ error: "Recording file is empty" });
  });
});

describe("voicemail", () => {
  it("lists own voicemails after importing the mailbox; an import failure is not fatal", async () => {
    const vm = await addVoicemail(fx.extensionId, 300);
    const theirs = await addVoicemail(other.extensionId, 300);
    const res = await me("GET", "/api/v1/me/voicemails");
    expect(res.statusCode).toBe(200);
    const ids = (res.json() as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toEqual([vm.id]);
    expect(ids).not.toContain(theirs.id);
    expect(importMailboxFiles).toHaveBeenCalledWith(fx.extensionId, myNumber);

    vi.mocked(importMailboxFiles).mockRejectedValueOnce(new Error("disk"));
    expect((await me("GET", "/api/v1/me/voicemails")).statusCode).toBe(200);
  });

  it("PATCH marks read only for the owner; validates the body", async () => {
    const vm = await addVoicemail(fx.extensionId, 300);
    const theirs = await addVoicemail(other.extensionId, 300);
    expect((await me("PATCH", `/api/v1/me/voicemails/${vm.id}`, { read: true })).json()).toEqual({ ok: true });
    await me("PATCH", `/api/v1/me/voicemails/${theirs.id}`, { read: true });
    const [a] = await db.select().from(voicemails).where(eq(voicemails.id, vm.id));
    const [b] = await db.select().from(voicemails).where(eq(voicemails.id, theirs.id));
    expect(a.read).toBe(true);
    expect(b.read).toBe(false);
    expect((await me("PATCH", `/api/v1/me/voicemails/${vm.id}`, { read: "yes" })).statusCode).toBe(400);
    expect((await me("PATCH", "/api/v1/me/voicemails/bogus", { read: true })).statusCode).toBe(404);
  });

  it("streams a browser-playable WAV", async () => {
    const vm = await addVoicemail(fx.extensionId, 300);
    const res = await me("GET", `/api/v1/me/voicemails/${vm.id}/stream`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("audio/wav");
    expect(res.headers["content-length"]).toBe("256");
    expect(res.headers["cache-control"]).toBe("private, max-age=60");
    expect(browserWavBytes).toHaveBeenCalledWith(vm.filePath);
  });

  it("stream guards: foreign, missing file, tiny file, empty transcode, malformed id", async () => {
    const theirs = await addVoicemail(other.extensionId, 300);
    expect((await me("GET", `/api/v1/me/voicemails/${theirs.id}/stream`)).statusCode).toBe(404);
    const missing = await addVoicemail(fx.extensionId, null);
    expect((await me("GET", `/api/v1/me/voicemails/${missing.id}/stream`)).statusCode).toBe(404);
    const tiny = await addVoicemail(fx.extensionId, 20);
    const t = await me("GET", `/api/v1/me/voicemails/${tiny.id}/stream`);
    expect(t.statusCode).toBe(404);
    expect(t.json()).toEqual({ error: "Recording file is empty" });
    const ok = await addVoicemail(fx.extensionId, 300);
    vi.mocked(browserWavBytes).mockResolvedValueOnce(Buffer.alloc(10));
    const e = await me("GET", `/api/v1/me/voicemails/${ok.id}/stream`);
    expect(e.statusCode).toBe(404);
    expect(e.json()).toEqual({ error: "Recording file is empty" });
    expect((await me("GET", "/api/v1/me/voicemails/x/stream")).statusCode).toBe(404);
  });

  it("DELETE removes the row and the file; foreign or malformed ids are 404", async () => {
    const vm = await addVoicemail(fx.extensionId, 300);
    const theirs = await addVoicemail(other.extensionId, 300);
    expect((await me("DELETE", `/api/v1/me/voicemails/${theirs.id}`)).statusCode).toBe(404);
    expect((await me("DELETE", `/api/v1/me/voicemails/${vm.id}`)).json()).toEqual({ ok: true });
    expect(existsSync(vm.filePath)).toBe(false);
    expect(await db.select().from(voicemails).where(eq(voicemails.id, vm.id))).toHaveLength(0);
    // File already gone: still deletes the row.
    const ghost = await addVoicemail(fx.extensionId, null);
    expect((await me("DELETE", `/api/v1/me/voicemails/${ghost.id}`)).statusCode).toBe(200);
    expect((await me("DELETE", "/api/v1/me/voicemails/zzz")).statusCode).toBe(404);
  });
});

describe("forwarding", () => {
  it("PUT replaces the rule set and reloads; GET returns it", async () => {
    const rules = [
      { condition: "noanswer", ringSeconds: 15, destType: "extension", destId: "201" },
      { condition: "busy", destType: "voicemail", destId: null },
    ];
    const put = await me("PUT", "/api/v1/me/forwarding", rules);
    expect(put.statusCode).toBe(200);
    expect(tryReloadAsterisk).toHaveBeenCalled();
    const got = (await me("GET", "/api/v1/me/forwarding")).json() as Array<Record<string, unknown>>;
    expect(got.map((r) => [r.condition, r.ringSeconds, r.destType, r.destId]).sort()).toEqual(
      [
        ["busy", 20, "voicemail", null],
        ["noanswer", 15, "extension", "201"],
      ].sort(),
    );
    // Empty list clears all rules.
    expect((await me("PUT", "/api/v1/me/forwarding", [])).statusCode).toBe(200);
    expect((await me("GET", "/api/v1/me/forwarding")).json()).toEqual([]);
  });

  it("403 for an external forward unless mobile forwarding is allowed; 400 on bad rules", async () => {
    const ext = [{ condition: "always", destType: "external", destId: "905551112233" }];
    await setExt({ mobileForwardAllowed: false });
    const res = await me("PUT", "/api/v1/me/forwarding", ext);
    expect(res.statusCode).toBe(403);
    expect(
      await db.select().from(extensionForwarding).where(eq(extensionForwarding.extensionId, fx.extensionId)),
    ).toHaveLength(0);
    await setExt({ mobileForwardAllowed: true });
    expect((await me("PUT", "/api/v1/me/forwarding", ext)).statusCode).toBe(200);
    expect((await me("PUT", "/api/v1/me/forwarding", [{ condition: "never" }])).statusCode).toBe(400);
  });
});

describe("PUT /api/v1/me/voicemail-greeting", () => {
  it("synthesizes the greeting and stores text/voice/language", async () => {
    const res = await me("PUT", "/api/v1/me/voicemail-greeting", { text: "  Leave a message ", voice: "male", language: "en" });
    expect(res.statusCode).toBe(200);
    expect(synthesizeSpeech).toHaveBeenCalledWith("Leave a message", "en", 1.05, "male");
    expect(writePromptWav).toHaveBeenCalledWith(`vmgreet-${myNumber}`, expect.any(Buffer));
    const [row] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    expect(row).toMatchObject({ voicemailGreeting: "Leave a message", voicemailGreetingVoice: "male", voicemailGreetingLang: "en" });
    expect(tryReloadAsterisk).toHaveBeenCalled();
  });

  it("the EMA voice forces Turkish", async () => {
    await me("PUT", "/api/v1/me/voicemail-greeting", { text: "Merhaba", voice: "ema-lightning", language: "en" });
    expect(synthesizeSpeech).toHaveBeenLastCalledWith("Merhaba", "tr", 1.05, "ema-lightning");
    const [row] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    expect(row.voicemailGreetingLang).toBe("tr");
  });

  it("empty text removes the custom greeting file and clears the text", async () => {
    config.asterisk.configDir = dir;
    const soundDir = path.join(dir, "sounds", "monosip");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(soundDir, { recursive: true });
    const wav = path.join(soundDir, `vmgreet-${myNumber}.wav`);
    writeFileSync(wav, "x");
    await setExt({ voicemailGreeting: "old" });
    vi.mocked(synthesizeSpeech).mockClear();
    const res = await me("PUT", "/api/v1/me/voicemail-greeting", { text: "   ", voice: "female", language: "tr" });
    expect(res.statusCode).toBe(200);
    expect(synthesizeSpeech).not.toHaveBeenCalled();
    expect(existsSync(wav)).toBe(false);
    const [row] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    expect(row.voicemailGreeting).toBeNull();
    // Nothing to delete the second time — still fine.
    expect((await me("PUT", "/api/v1/me/voicemail-greeting", { text: "", voice: "female", language: "tr" })).statusCode).toBe(200);
  });

  it("503 with the TTS error when synthesis fails, without touching the row", async () => {
    vi.mocked(synthesizeSpeech).mockRejectedValueOnce(new Error("TTS offline"));
    await setExt({ voicemailGreeting: "keep" });
    const res = await me("PUT", "/api/v1/me/voicemail-greeting", { text: "new", voice: "female", language: "en" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: "TTS offline" });
    const [row] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    expect(row.voicemailGreeting).toBe("keep");
  });

  it("400 for an unknown voice or overlong text", async () => {
    expect((await me("PUT", "/api/v1/me/voicemail-greeting", { text: "x", voice: "robot", language: "en" })).statusCode).toBe(400);
    expect(
      (await me("PUT", "/api/v1/me/voicemail-greeting", { text: "x".repeat(501), voice: "male", language: "en" })).statusCode,
    ).toBe(400);
  });
});

describe("DND, directory, password", () => {
  it("PUT /me/dnd updates live state and AstDB, then reloads", async () => {
    const state = vi.spyOn(ari, "setExtensionState").mockImplementation(() => undefined);
    const res = await me("PUT", "/api/v1/me/dnd", { dnd: true });
    expect(res.json()).toEqual({ ok: true, dnd: true });
    expect(state).toHaveBeenCalledWith(myNumber, "dnd");
    expect(syncDndAstDb).toHaveBeenCalledWith(myNumber, true);
    await me("PUT", "/api/v1/me/dnd", { dnd: false });
    expect(state).toHaveBeenLastCalledWith(myNumber, "idle");
    expect((await me("PUT", "/api/v1/me/dnd", { dnd: "on" })).statusCode).toBe(400);
  });

  it("GET /me/directory reports presence from live endpoints", async () => {
    const [otherRow] = await db.select().from(extensions).where(eq(extensions.id, other.extensionId));
    await setExt({ dnd: true });
    vi.spyOn(ari, "listPjsipEndpoints").mockResolvedValue([
      { resource: otherRow.number, state: "online", channel_ids: [] },
    ] as never);
    const rows = (await me("GET", "/api/v1/me/directory")).json() as Array<{ number: string; state: string }>;
    expect(rows.find((r) => r.number === myNumber)?.state).toBe("dnd");
    expect(rows.find((r) => r.number === otherRow.number)?.state).toBe("online");
  });

  it("PATCH /me/password sets the portal hash and SIP secret together", async () => {
    const res = await me("PATCH", "/api/v1/me/password", { password: "N3wPassw0rd" });
    expect(res.json()).toEqual({ ok: true });
    const [row] = await db.select().from(extensions).where(eq(extensions.id, fx.extensionId));
    expect(scryptVerify("N3wPassw0rd", row.portalPasswordHash!)).toBe(true);
    expect(decrypt(row.sipSecretEnc)).toBe("N3wPassw0rd");
    expect(tryReloadAsterisk).toHaveBeenCalled();
    expect((await me("PATCH", "/api/v1/me/password", { password: "short" })).statusCode).toBe(400);
    expect((await me("PATCH", "/api/v1/me/password", { password: "has space 123" })).statusCode).toBe(400);
  });
});

describe("extension deleted while its session is being served", () => {
  it("GET /me and /me/sip-credentials answer 404 instead of crashing", async () => {
    const ghost = { type: "extension", id: "00000000-0000-4000-8000-000000000000", number: "0", name: "x" };
    vi.mocked(requireExtension).mockResolvedValueOnce(ghost as never);
    expect((await me("GET", "/api/v1/me")).statusCode).toBe(404);
    vi.mocked(requireExtension).mockResolvedValueOnce(ghost as never);
    expect((await me("GET", "/api/v1/me/sip-credentials")).statusCode).toBe(404);
  });
});

describe("unauthenticated access", () => {
  it("every portal route is 401 without a session and with an admin session", async () => {
    const routes: Array<[string, string]> = [
      ["GET", "/api/v1/me"],
      ["GET", "/api/v1/me/sip-credentials"],
      ["GET", "/api/v1/me/calls"],
      ["GET", "/api/v1/me/missed-calls"],
      ["POST", "/api/v1/me/missed-calls/seen"],
      ["GET", "/api/v1/me/recordings"],
      ["GET", "/api/v1/me/recordings/x/stream"],
      ["GET", "/api/v1/me/voicemails"],
      ["PATCH", "/api/v1/me/voicemails/x"],
      ["GET", "/api/v1/me/voicemails/x/stream"],
      ["DELETE", "/api/v1/me/voicemails/x"],
      ["GET", "/api/v1/me/forwarding"],
      ["PUT", "/api/v1/me/forwarding"],
      ["PUT", "/api/v1/me/voicemail-greeting"],
      ["PUT", "/api/v1/me/dnd"],
      ["GET", "/api/v1/me/directory"],
      ["PATCH", "/api/v1/me/password"],
    ];
    for (const [method, url] of routes) {
      const anon = await app.inject({ method: method as "GET", url });
      expect(anon.statusCode, `${method} ${url}`).toBe(401);
      const admin = await app.inject({ method: method as "GET", url, headers: auth(fx.adminToken) });
      expect(admin.statusCode, `${method} ${url} (admin)`).toBe(401);
    }
  });
});
