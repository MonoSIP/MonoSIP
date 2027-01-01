import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { buildApp, closeDb } from "../test/helpers.js";
import { db } from "../db/client.js";
import {
  announceCalls,
  apiKeys,
  blacklist,
  callEvents,
  cdr,
  extensions,
  inboundRoutes,
  recordingAccessLog,
  recordings,
  trunks,
} from "../db/schema.js";
import { hashToken } from "../lib/crypto.js";
import { ari } from "../asterisk/ari.js";
import { __resetOriginateTrackingForTests, integrationRoutes } from "./integration.js";

let app: FastifyInstance;
let dir: string;
let ipSeq = 1;
/** Fresh peer per request group: the API-key failure counter is per IP and process-wide. */
const nextIp = () => `203.0.113.${ipSeq++}`;
let seq = 0;
const tag = () => `${Date.now().toString(36)}${seq++}`;

const keyIds: string[] = [];
const cdrIds: string[] = [];
const recIds: string[] = [];
const extIds: string[] = [];
const trunkIds: string[] = [];
const routeIds: string[] = [];
const blIds: string[] = [];

type KeyOpts = Partial<typeof apiKeys.$inferInsert>;

/** Modern key: X-Api-Key id + X-Api-Barrier secret. */
async function makeKey(over: KeyOpts = {}) {
  const keyId = `mk_${tag()}`;
  const barrier = randomBytes(16).toString("hex");
  const [row] = await db
    .insert(apiKeys)
    .values({
      name: "test key",
      keyHash: hashToken(`unused-${keyId}`),
      keyPrefix: keyId.slice(0, 12),
      keyId,
      barrierHash: hashToken(barrier),
      permissions: ["*"],
      ...over,
    })
    .returning();
  keyIds.push(row.id);
  return { row, headers: { "x-api-key": keyId, "x-api-barrier": barrier } };
}

/** Pre-barrier key: the raw secret itself, sent as a Bearer token. */
async function makeLegacyKey(over: KeyOpts = {}) {
  const raw = `legacy-${tag()}`;
  const [row] = await db
    .insert(apiKeys)
    .values({
      name: "legacy key",
      keyHash: hashToken(raw),
      keyPrefix: raw.slice(0, 12),
      keyId: null,
      permissions: ["cdr"],
      ...over,
    })
    .returning();
  keyIds.push(row.id);
  return { row, headers: { authorization: `Bearer ${raw}` } };
}

const get = (url: string, headers: Record<string, string>, ip = nextIp()) =>
  app.inject({ method: "GET", url, headers, remoteAddress: ip });
const post = (url: string, headers: Record<string, string>, payload: unknown, ip = nextIp()) =>
  app.inject({ method: "POST", url, headers, payload: payload as object, remoteAddress: ip });

beforeAll(async () => {
  app = await buildApp();
  await integrationRoutes(app);
  await app.ready();
  dir = mkdtempSync(path.join(tmpdir(), "int-routes-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  __resetOriginateTrackingForTests();
  if (blIds.length) await db.delete(blacklist).where(inArray(blacklist.id, blIds.splice(0)));
  if (recIds.length) await db.delete(recordings).where(inArray(recordings.id, recIds.splice(0)));
  if (cdrIds.length) await db.delete(cdr).where(inArray(cdr.callId, cdrIds.splice(0)));
  if (keyIds.length) await db.delete(apiKeys).where(inArray(apiKeys.id, keyIds.splice(0)));
  if (extIds.length) await db.delete(extensions).where(inArray(extensions.id, extIds.splice(0)));
  if (trunkIds.length) await db.delete(trunks).where(inArray(trunks.id, trunkIds.splice(0)));
  if (routeIds.length) await db.delete(inboundRoutes).where(inArray(inboundRoutes.id, routeIds.splice(0)));
});

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await app.close();
  await closeDb();
});

describe("API key authentication", () => {
  it("401 without any key, with an unknown key, and with a wrong barrier", async () => {
    const { headers } = await makeKey();
    expect((await get("/api/v1/ext/cdr", {})).json()).toEqual({ error: "Invalid API key" });
    expect((await get("/api/v1/ext/cdr", {})).statusCode).toBe(401);
    expect((await get("/api/v1/ext/cdr", { "x-api-key": "  " })).statusCode).toBe(401);
    expect((await get("/api/v1/ext/cdr", { "x-api-key": "mk_nope" })).statusCode).toBe(401);
    expect((await get("/api/v1/ext/cdr", { "x-api-key": headers["x-api-key"] })).statusCode).toBe(401);
    expect(
      (await get("/api/v1/ext/cdr", { "x-api-key": headers["x-api-key"], "x-api-barrier": "wrong" })).statusCode,
    ).toBe(401);
    expect(
      (await get("/api/v1/ext/cdr", { "x-api-key": headers["x-api-key"], "x-api-barrier": " " })).statusCode,
    ).toBe(401);
  });

  it("accepts the key id + barrier and records lastUsedAt", async () => {
    const { row, headers } = await makeKey();
    const res = await get("/api/v1/ext/cdr", headers);
    expect(res.statusCode).toBe(200);
    const [after] = await db.select().from(apiKeys).where(eq(apiKeys.id, row.id));
    expect(after.lastUsedAt).toBeInstanceOf(Date);
  });

  it("accepts a legacy (pre-barrier) key as a Bearer token", async () => {
    const { headers } = await makeLegacyKey();
    expect((await get("/api/v1/ext/cdr", headers)).statusCode).toBe(200);
    // Same token also works via X-Api-Key.
    const raw = headers.authorization.slice(7);
    expect((await get("/api/v1/ext/cdr", { "x-api-key": raw })).statusCode).toBe(200);
    // A non-Bearer Authorization header is not a key.
    expect((await get("/api/v1/ext/cdr", { authorization: `Basic ${raw}` })).statusCode).toBe(401);
  });

  it("401 for an expired key, 403 outside the IP allowlist, 403 without the permission", async () => {
    const expired = await makeKey({ expiresAt: new Date(Date.now() - 1000) });
    const res = await get("/api/v1/ext/cdr", expired.headers);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "API key expired" });

    const fenced = await makeKey({ allowedIps: ["10.9.9.9"] });
    const ipRes = await get("/api/v1/ext/cdr", fenced.headers);
    expect(ipRes.statusCode).toBe(403);
    expect(ipRes.json()).toEqual({ error: "IP not allowed" });
    expect((await get("/api/v1/ext/cdr", fenced.headers, "10.9.9.9")).statusCode).toBe(200);

    const cdrOnly = await makeKey({ permissions: ["cdr"] });
    const perm = await get("/api/v1/ext/trunks", cdrOnly.headers);
    expect(perm.statusCode).toBe(403);
    expect(perm.json()).toEqual({ error: "Missing permission: status" });

    const none = await makeKey({ permissions: [] });
    expect((await get("/api/v1/ext/cdr", none.headers)).statusCode).toBe(403);
  });

  it("blocks an IP with 429 after repeated bad keys; a good key later clears the counter", async () => {
    const ip = nextIp();
    for (let i = 0; i < 20; i++) {
      expect((await get("/api/v1/ext/cdr", { "x-api-key": `bad-${i}` }, ip)).statusCode).toBe(401);
    }
    const blocked = await get("/api/v1/ext/cdr", { "x-api-key": "bad" }, ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "Too many attempts" });
    // Even a valid key is refused while the IP is blocked.
    const { headers } = await makeKey();
    expect((await get("/api/v1/ext/cdr", headers, ip)).statusCode).toBe(429);

    // Another IP with a couple of failures then a success is not blocked afterwards.
    const ip2 = nextIp();
    await get("/api/v1/ext/cdr", { "x-api-key": "bad" }, ip2);
    expect((await get("/api/v1/ext/cdr", headers, ip2)).statusCode).toBe(200);
  });
});

describe("GET /api/v1/ext/cdr", () => {
  async function seedCdr() {
    const t = tag();
    const base = Date.parse("2031-03-01T12:00:00Z");
    const rows = [
      { callId: `c1-${t}`, startedAt: new Date(base), direction: "inbound", disposition: "ANSWERED" },
      { callId: `c2-${t}`, startedAt: new Date(base + 60_000), direction: "outbound", disposition: "NO ANSWER" },
      { callId: `c3-${t}`, startedAt: new Date(base + 120_000), direction: "outbound", disposition: "ANSWERED" },
    ];
    await db.insert(cdr).values(rows);
    cdrIds.push(...rows.map((r) => r.callId));
    return { t, base, rows };
  }

  it("filters by callId, direction, disposition and time window", async () => {
    const { headers } = await makeKey({ permissions: ["cdr"] });
    const { t, base } = await seedCdr();
    const by = async (qs: string) =>
      ((await get(`/api/v1/ext/cdr?${qs}`, headers)).json() as Array<{ callId: string }>)
        .map((r) => r.callId)
        .filter((id) => id.endsWith(t));

    expect(await by(`callId=c2-${t}`)).toEqual([`c2-${t}`]);
    const from = new Date(base).toISOString();
    const to = new Date(base + 120_000).toISOString();
    expect(await by(`from=${from}&to=${to}&direction=outbound`)).toEqual([`c3-${t}`, `c2-${t}`]);
    expect(await by(`from=${from}&to=${to}&disposition=ANSWERED`)).toEqual([`c3-${t}`, `c1-${t}`]);
  });

  it.each(["from", "to", "cursor"])("400 for an unparseable %s instead of unfiltered rows", async (name) => {
    const { headers } = await makeKey({ permissions: ["cdr"] });
    const res = await get(`/api/v1/ext/cdr?${name}=garbage`, headers);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: `Invalid ${name}: expected an ISO 8601 date-time` });
  });

  it("pages newest-first with limit + cursor and never repeats the boundary row", async () => {
    const { headers } = await makeKey({ permissions: ["cdr"] });
    const { t, base } = await seedCdr();
    const from = new Date(base).toISOString();
    const to = new Date(base + 120_000).toISOString();
    const page = async (cursor?: string) =>
      (
        await get(
          `/api/v1/ext/cdr?from=${from}&to=${to}&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
          headers,
        )
      ).json() as Array<{ callId: string; startedAt: string }>;
    const p1 = await page();
    expect(p1.map((r) => r.callId)).toEqual([`c3-${t}`, `c2-${t}`]);
    const p2 = await page(p1[p1.length - 1].startedAt);
    // Regression: `lte` served c2 again as the first row of page 2.
    expect(p2.map((r) => r.callId)).toEqual([`c1-${t}`]);
  });

  it("400 for an out-of-range limit", async () => {
    const { headers } = await makeKey({ permissions: ["cdr"] });
    expect((await get("/api/v1/ext/cdr?limit=0", headers)).statusCode).toBe(400);
    expect((await get("/api/v1/ext/cdr?limit=501", headers)).statusCode).toBe(400);
  });
});

describe("GET /api/v1/ext/cdr/:id/timeline", () => {
  it("returns the CDR and its events in time order", async () => {
    const { headers } = await makeKey({ permissions: ["cdr"] });
    const callId = `tl-${tag()}`;
    const [row] = await db
      .insert(cdr)
      .values({ callId, startedAt: new Date(), direction: "inbound" })
      .returning();
    cdrIds.push(callId);
    await db.insert(callEvents).values([
      { callId, type: "hangup", at: new Date(Date.now() + 2000) },
      { callId, type: "ring", at: new Date(Date.now() + 1000) },
    ]);
    try {
      const res = await get(`/api/v1/ext/cdr/${row.id}/timeline`, headers);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { cdr: { id: string }; events: Array<{ type: string }> };
      expect(body.cdr.id).toBe(row.id);
      expect(body.events.map((e) => e.type)).toEqual(["ring", "hangup"]);
    } finally {
      await db.delete(callEvents).where(eq(callEvents.callId, callId));
    }
  });

  it("400 for a non-UUID id, 404 for an unknown one, 401 without a key", async () => {
    const { headers } = await makeKey({ permissions: ["cdr"] });
    expect((await get("/api/v1/ext/cdr/abc/timeline", headers)).statusCode).toBe(400);
    expect(
      (await get("/api/v1/ext/cdr/00000000-0000-4000-8000-000000000000/timeline", headers)).statusCode,
    ).toBe(404);
    expect((await get("/api/v1/ext/cdr/abc/timeline", {})).statusCode).toBe(401);
  });
});

describe("status endpoints", () => {
  it("GET /ext/trunks lists trunks without secrets", async () => {
    const { headers } = await makeKey({ permissions: ["status"] });
    const [t] = await db
      .insert(trunks)
      .values({ name: `T-${tag()}`, host: "sip.example.net", secretEnc: "secret!" })
      .returning();
    trunkIds.push(t.id);
    const res = await get("/api/v1/ext/trunks", headers);
    expect(res.statusCode).toBe(200);
    const mine = (res.json() as Array<Record<string, unknown>>).find((r) => r.id === t.id);
    expect(mine).toEqual({
      id: t.id,
      name: t.name,
      enabled: true,
      status: "unknown",
      latencyMs: null,
      host: "sip.example.net",
      register: true,
    });
    expect(JSON.stringify(res.json())).not.toContain("secret!");
    expect((await get("/api/v1/ext/trunks", {})).statusCode).toBe(401);
  });

  it("GET /ext/extensions merges live registration state", async () => {
    const { headers } = await makeKey({ permissions: ["status"] });
    const number = `6${String(Date.now()).slice(-6)}`;
    const [ext] = await db
      .insert(extensions)
      .values({ number, name: "Live", sipSecretEnc: "enc", dnd: true })
      .returning();
    extIds.push(ext.id);
    const spy = vi
      .spyOn(ari, "endpointState")
      .mockImplementation(async (n: string) => ({ online: n === number, busy: n === number }));
    const res = await get("/api/v1/ext/extensions", headers);
    expect(res.statusCode).toBe(200);
    const mine = (res.json() as Array<Record<string, unknown>>).find((r) => r.number === number);
    expect(mine).toEqual({
      number,
      name: "Live",
      dnd: true,
      portalEnabled: ext.portalEnabled,
      registered: true,
      busy: true,
    });
    expect(spy).toHaveBeenCalledWith(number);
    expect((await get("/api/v1/ext/extensions", {})).statusCode).toBe(401);
  });

  it("GET /ext/routes/inbound lists routes by priority", async () => {
    const { headers } = await makeKey({ permissions: ["status"] });
    const did = `55${String(Date.now()).slice(-8)}`;
    const rows = await db
      .insert(inboundRoutes)
      .values([
        { did, priority: 20, destType: "queue", destId: "q1" },
        { did, priority: 10, destType: "extension", destId: "e1" },
      ])
      .returning();
    routeIds.push(...rows.map((r) => r.id));
    const res = await get("/api/v1/ext/routes/inbound", headers);
    expect(res.statusCode).toBe(200);
    const mine = (res.json() as Array<{ did: string; priority: number; destId: string }>).filter(
      (r) => r.did === did,
    );
    expect(mine.map((r) => r.priority)).toEqual([10, 20]);
    expect((await get("/api/v1/ext/routes/inbound", {})).statusCode).toBe(401);
  });
});

describe("GET /api/v1/ext/recordings/:id/stream", () => {
  it("streams the file with its audio content type", async () => {
    const { headers } = await makeKey({ permissions: ["recordings"] });
    const file = path.join(dir, `r-${tag()}.wav`);
    writeFileSync(file, Buffer.from("RIFF-test-audio"));
    const [rec] = await db.insert(recordings).values({ callId: `rec-${tag()}`, filePath: file }).returning();
    recIds.push(rec.id);
    const res = await get(`/api/v1/ext/recordings/${rec.id}/stream`, headers);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("audio/");
    expect(res.body).toBe("RIFF-test-audio");
  });

  it("writes the play to the recording access log under the API key", async () => {
    const { row: key, headers } = await makeKey({ permissions: ["recordings"] });
    const file = path.join(dir, `r-${tag()}.wav`);
    writeFileSync(file, Buffer.from("RIFF-test-audio"));
    const [rec] = await db.insert(recordings).values({ callId: `rec-${tag()}`, filePath: file }).returning();
    recIds.push(rec.id);
    await get(`/api/v1/ext/recordings/${rec.id}/stream`, headers);
    const log = await db.select().from(recordingAccessLog).where(eq(recordingAccessLog.recordingId, rec.id));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorType: "api_key", actorId: key.id, action: "stream" });
  });

  it("404 when the row or the file is missing; 400 (not 500) for a malformed id", async () => {
    const { headers } = await makeKey({ permissions: ["recordings"] });
    const [rec] = await db
      .insert(recordings)
      .values({ callId: `rec-${tag()}`, filePath: path.join(dir, "gone.wav") })
      .returning();
    recIds.push(rec.id);
    expect((await get(`/api/v1/ext/recordings/${rec.id}/stream`, headers)).statusCode).toBe(404);
    expect(
      (await get("/api/v1/ext/recordings/00000000-0000-4000-8000-000000000000/stream", headers)).statusCode,
    ).toBe(404);
    const bad = await get("/api/v1/ext/recordings/not-a-uuid/stream", headers);
    expect(bad.statusCode).toBe(400);
    expect((await get(`/api/v1/ext/recordings/${rec.id}/stream`, {})).statusCode).toBe(401);
  });
});

describe("POST /api/v1/ext/calls/originate", () => {
  async function desk(over: Partial<typeof extensions.$inferInsert> = {}) {
    const number = `6${String(Date.now()).slice(-6)}${seq++}`;
    const [ext] = await db
      .insert(extensions)
      .values({ number, name: "Desk", sipSecretEnc: "enc", ...over })
      .returning();
    extIds.push(ext.id);
    return number;
  }
  /** The extension has a phone registered and Asterisk accepts the call. */
  function online(result: unknown = { id: "chan-1" }) {
    vi.spyOn(ari, "endpointState").mockResolvedValue({ online: true, busy: false });
    vi.spyOn(ari, "originateEndpointForExtension").mockImplementation(async (n) => `PJSIP/${n}`);
    vi.spyOn(ari, "subscribeChannel").mockResolvedValue(undefined);
    return vi.spyOn(ari, "originate").mockResolvedValue(result as never);
  }
  const call = (headers: Record<string, string>, extension: string, number: string, callerId?: string) =>
    post("/api/v1/ext/calls/originate", headers, { extension, number, callerId });

  it("originates from the extension with its outbound CLI", async () => {
    const { headers } = await makeKey({ permissions: ["originate"] });
    const number = await desk({ outboundCli: "902120000000" });
    const orig = online();
    const res = await call(headers, number, "1234");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, result: { id: "chan-1" } });
    expect(orig).toHaveBeenCalledWith({
      endpoint: `PJSIP/${number}`,
      extension: "1234",
      callerId: "Desk <902120000000>",
    });
  });

  it("uses the caller-supplied CLI, or none when the extension has no outbound CLI", async () => {
    const { headers } = await makeKey({ permissions: ["originate"] });
    const plain = await desk();
    const orig = online({});
    await call(headers, plain, "1234", "Me <1>");
    expect(orig).toHaveBeenLastCalledWith({ endpoint: `PJSIP/${plain}`, extension: "1234", callerId: "Me <1>" });
    await call(headers, plain, "1234");
    expect(orig).toHaveBeenLastCalledWith({ endpoint: `PJSIP/${plain}`, extension: "1234", callerId: undefined });

    // An extension without a name falls back to its number in the CLI display name.
    const unnamed = await desk({ name: "", outboundCli: "902120000001" });
    await call(headers, unnamed, "1234");
    expect(orig).toHaveBeenLastCalledWith({
      endpoint: `PJSIP/${unnamed}`,
      extension: "1234",
      callerId: `${unnamed} <902120000001>`,
    });
  });

  it("404 for an unknown extension and 409 for one with no phone registered, never a 500", async () => {
    const { headers } = await makeKey({ permissions: ["originate"] });
    const orig = vi.spyOn(ari, "originate").mockResolvedValue({} as never);
    const unknown = await call(headers, "nobody", "1234");
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: "Unknown extension" });

    const number = await desk();
    vi.spyOn(ari, "endpointState").mockResolvedValue({ online: false, busy: false });
    const offline = await call(headers, number, "1234");
    expect(offline.statusCode).toBe(409);
    expect(offline.json()).toEqual({ error: "Extension is not registered" });
    expect(orig).not.toHaveBeenCalled();
  });

  it("502 with a reason when Asterisk refuses the call", async () => {
    const { headers } = await makeKey({ permissions: ["originate"], callsPerMinute: 1 });
    const number = await desk();
    online().mockRejectedValue(new Error("Originate failed: Allocation failed"));
    const res = await call(headers, number, "1234");
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "The PBX could not place the call" });
    // A call that was never placed does not use up the key's budget.
    online();
    expect((await call(headers, number, "1234")).statusCode).toBe(200);
  });

  it("the key's number prefixes fence external numbers; extensions stay reachable", async () => {
    const { headers } = await makeKey({ permissions: ["originate"], prefixes: ["0212"] });
    const number = await desk();
    const other = await shortExt();
    const orig = online();
    const refused = await call(headers, number, "905559990000");
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: "Number prefix not allowed" });
    expect(orig).not.toHaveBeenCalled();
    expect((await call(headers, number, "02125550000")).statusCode).toBe(200);
    expect((await call(headers, number, other)).statusCode).toBe(200);
    // A short number that is not an extension is an external number like any other.
    expect((await call(headers, number, "39999")).statusCode).toBe(403);
  });

  async function shortExt() {
    const number = String(40000 + Math.floor(Math.random() * 9999));
    const [ext] = await db.insert(extensions).values({ number, name: "Peer", sipSecretEnc: "enc" }).returning();
    extIds.push(ext.id);
    return number;
  }

  it("the key's per-minute cap counts originate calls and announce calls together", async () => {
    const { row: key, headers } = await makeKey({ permissions: ["originate"], callsPerMinute: 2 });
    const number = await desk();
    online({});
    expect((await call(headers, number, "1234")).statusCode).toBe(200);
    await db.insert(announceCalls).values({
      apiKeyId: key.id,
      number: "1234",
      text: "x",
      language: "en",
      voice: "female",
      resultMode: "played",
      status: "done",
      outcome: "success",
    });
    const third = await call(headers, number, "1234");
    expect(third.statusCode).toBe(429);
    expect(third.json()).toEqual({ error: "Rate limit" });

    // The window is one minute: older calls no longer count.
    await db.delete(announceCalls).where(eq(announceCalls.apiKeyId, key.id));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    expect((await call(headers, number, "1234")).statusCode).toBe(200);
  });

  it("the key's concurrent cap counts originated calls until their channel ends", async () => {
    const { row: key, headers } = await makeKey({ permissions: ["originate"], maxConcurrent: 1 });
    const number = await desk();
    online({ id: "chan-live-1" });
    expect((await call(headers, number, "1234")).statusCode).toBe(200);
    expect(ari.subscribeChannel).toHaveBeenCalledWith("monosip-outbound", "chan-live-1");
    const busy = await call(headers, number, "1234");
    expect(busy.statusCode).toBe(429);

    ari.emit("channelDestroyed", "some-other-channel", 16);
    expect((await call(headers, number, "1234")).statusCode).toBe(429);
    ari.emit("channelDestroyed", "chan-live-1", 16);
    online({ id: "chan-live-2" });
    expect((await call(headers, number, "1234")).statusCode).toBe(200);

    // An announce call in progress holds the slot as well.
    ari.emit("channelDestroyed", "chan-live-2", 16);
    await db.insert(announceCalls).values({
      apiKeyId: key.id,
      number: "1234",
      text: "x",
      language: "en",
      voice: "female",
      resultMode: "played",
      status: "answered",
    });
    expect((await call(headers, number, "1234")).statusCode).toBe(429);
  });

  it("a channel whose end was never reported stops holding the slot after four hours", async () => {
    const { headers } = await makeKey({ permissions: ["originate"], maxConcurrent: 1 });
    const number = await desk();
    online({ id: "chan-lost" });
    const now = Date.now();
    expect((await call(headers, number, "1234")).statusCode).toBe(200);
    expect((await call(headers, number, "1234")).statusCode).toBe(429);
    vi.spyOn(Date, "now").mockReturnValue(now + 4 * 3600_000 + 1000);
    expect((await call(headers, number, "1234")).statusCode).toBe(200);
  });

  it("403 for a blacklisted number and for a policy refusal; 400 for a bad number", async () => {
    const { headers } = await makeKey({ permissions: ["originate"] });
    const orig = vi.spyOn(ari, "originate").mockResolvedValue({} as never);
    const [bl] = await db
      .insert(blacklist)
      .values({ pattern: "9876", direction: "outbound" })
      .returning();
    blIds.push(bl.id);
    const black = await post("/api/v1/ext/calls/originate", headers, { extension: "1", number: "9876" });
    expect(black.statusCode).toBe(403);
    expect(black.json()).toEqual({ error: "Number blacklisted" });

    const number = `6${String(Date.now()).slice(-6)}`;
    const [ext] = await db
      .insert(extensions)
      .values({ number, name: "Blocked", sipSecretEnc: "enc", callPermissions: { outboundBlocked: true } })
      .returning();
    extIds.push(ext.id);
    const pol = await post("/api/v1/ext/calls/originate", headers, { extension: number, number: "02125550000" });
    expect(pol.statusCode).toBe(403);
    expect(pol.json()).toEqual({ error: "outbound-blocked" });

    const bad = await post("/api/v1/ext/calls/originate", headers, { extension: number, number: "abc" });
    expect(bad.statusCode).toBe(400);
    expect(orig).not.toHaveBeenCalled();
  });

  it("401/403 without a key or without the originate permission", async () => {
    const cdrOnly = await makeKey({ permissions: ["cdr"] });
    expect((await post("/api/v1/ext/calls/originate", {}, { extension: "1", number: "12" })).statusCode).toBe(401);
    expect(
      (await post("/api/v1/ext/calls/originate", cdrOnly.headers, { extension: "1", number: "12" })).statusCode,
    ).toBe(403);
  });
});

describe("announce calls", () => {
  async function shortExtension() {
    const number = String(40000 + Math.floor(Math.random() * 9999));
    const [ext] = await db
      .insert(extensions)
      .values({ number, name: "Ann", sipSecretEnc: "enc" })
      .returning();
    extIds.push(ext.id);
    return number;
  }

  it("places an announcement to an extension, then GET /calls/:id reports it", async () => {
    const { row: key, headers } = await makeKey({ permissions: ["announce"] });
    const number = await shortExtension();
    const app1 = vi
      .spyOn(ari, "originateApp")
      .mockImplementation(async (o: { channelId?: string }) => ({ id: o.channelId }) as never);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const res = await post("/api/v1/ext/calls/announce", headers, {
      number,
      text: "  Hello there  ",
      language: "en",
      voice: "female",
      mode: "answered",
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; status: string };
    expect(body.status).toBe("ringing");
    expect(app1).toHaveBeenCalledWith(expect.objectContaining({ endpoint: `PJSIP/${number}` }));

    const [job] = await db.select().from(announceCalls).where(eq(announceCalls.id, body.id));
    expect(job).toMatchObject({ apiKeyId: key.id, text: "Hello there", number });

    const got = await get(`/api/v1/ext/calls/${body.id}`, headers);
    expect(got.statusCode).toBe(200);
    expect(got.json()).toMatchObject({ id: body.id, number, status: "ringing", ok: null, mode: "answered" });

    // Another key can never read this job.
    const other = await makeKey({ permissions: ["announce"] });
    expect((await get(`/api/v1/ext/calls/${body.id}`, other.headers)).statusCode).toBe(404);
  });

  it("maps placement refusals to their status; validates the body; 403 for blacklisted", async () => {
    const { headers } = await makeKey({ permissions: ["announce"], prefixes: ["90"] });
    const base = { text: "hi", language: "en", voice: "female", mode: "played" };
    const refused = await post("/api/v1/ext/calls/announce", headers, { ...base, number: "+15550100" });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: "Number prefix not allowed" });

    const ema = await post("/api/v1/ext/calls/announce", headers, { ...base, voice: "ema", number: "905551112233" });
    expect(ema.statusCode).toBe(400);
    expect(ema.json()).toEqual({ error: "EMA voice is Turkish only" });

    for (const bad of [
      { ...base, number: "x" },
      { ...base, number: "905551112233", text: "   " },
      { ...base, number: "905551112233", language: "de" },
      { ...base, number: "905551112233", callerId: "12" },
    ]) {
      expect((await post("/api/v1/ext/calls/announce", headers, bad)).statusCode).toBe(400);
    }

    const [bl] = await db
      .insert(blacklist)
      .values({ pattern: "905559998877", direction: "both" })
      .returning();
    blIds.push(bl.id);
    const black = await post("/api/v1/ext/calls/announce", headers, { ...base, number: "905559998877" });
    expect(black.statusCode).toBe(403);
    expect(black.json()).toEqual({ error: "Number blacklisted" });
    expect((await post("/api/v1/ext/calls/announce", {}, { ...base, number: "905551112233" })).statusCode).toBe(401);
  });

  it("GET /calls/:id validates the id and requires the announce permission", async () => {
    const { headers } = await makeKey({ permissions: ["announce"] });
    const cdrOnly = await makeKey({ permissions: ["cdr"] });
    expect((await get("/api/v1/ext/calls/xyz", headers)).statusCode).toBe(400);
    expect((await get("/api/v1/ext/calls/00000000-0000-4000-8000-000000000000", headers)).statusCode).toBe(404);
    expect((await get("/api/v1/ext/calls/xyz", cdrOnly.headers)).statusCode).toBe(403);
  });

  it("GET /calls/:id/recording streams the job's recording", async () => {
    const { row: key, headers } = await makeKey({ permissions: ["announce"] });
    const file = path.join(dir, `ann-${tag()}.ogg`);
    writeFileSync(file, Buffer.from("OggS-audio"));
    const [rec] = await db.insert(recordings).values({ callId: `ann-${tag()}`, filePath: file }).returning();
    recIds.push(rec.id);
    const [job] = await db
      .insert(announceCalls)
      .values({
        apiKeyId: key.id,
        number: "1234",
        text: "x",
        language: "en",
        voice: "female",
        resultMode: "played",
        recordingId: rec.id,
      })
      .returning();
    const [noRec] = await db
      .insert(announceCalls)
      .values({ apiKeyId: key.id, number: "1234", text: "x", language: "en", voice: "female", resultMode: "played" })
      .returning();
    const [ghost] = await db
      .insert(announceCalls)
      .values({
        apiKeyId: key.id,
        number: "1234",
        text: "x",
        language: "en",
        voice: "female",
        resultMode: "played",
        recordingId: "00000000-0000-4000-8000-000000000000",
      })
      .returning();

    const res = await get(`/api/v1/ext/calls/${job.id}/recording`, headers);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("audio/ogg");
    expect(res.body).toBe("OggS-audio");
    const log = await db.select().from(recordingAccessLog).where(eq(recordingAccessLog.recordingId, rec.id));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorType: "api_key", actorId: key.id, action: "stream" });

    expect((await get(`/api/v1/ext/calls/${noRec.id}/recording`, headers)).statusCode).toBe(404);
    expect((await get(`/api/v1/ext/calls/${ghost.id}/recording`, headers)).statusCode).toBe(404);
    expect((await get("/api/v1/ext/calls/bad/recording", headers)).statusCode).toBe(400);
    expect((await get(`/api/v1/ext/calls/${job.id}/recording`, {})).statusCode).toBe(401);
    // A different key does not own the job.
    const other = await makeKey({ permissions: ["announce"] });
    expect((await get(`/api/v1/ext/calls/${job.id}/recording`, other.headers)).statusCode).toBe(404);
  });
});
