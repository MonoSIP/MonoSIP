import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  announceCalls,
  apiKeys,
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
import { createReadStream, existsSync } from "node:fs";
import { ipAllowed } from "../lib/ip-allowlist.js";
import { announcePublic, openRecording, placeAnnounceCall } from "../lib/announce-call.js";
import { dialNumberPattern, prefixAllowed, rateBlock } from "../lib/announce-policy.js";
import { authBlocked, clearAuthFailure, keyExpired, noteAuthFailure, verifyBarrier } from "../lib/api-key-auth.js";
import { audioContentType } from "../lib/audio-mime.js";

type ApiKeyRow = typeof apiKeys.$inferSelect;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function keyHas(key: ApiKeyRow, perm: string): boolean {
  const perms = (key.permissions as string[]) ?? [];
  return perms.includes(perm) || perms.includes("*");
}

type KeyAuth =
  | { ok: true; key: ApiKeyRow }
  | { ok: false; status: 401 | 403 | 429; error: string };

function presented(req: FastifyRequest): { key: string; barrier?: string } | null {
  // Node's HTTP parser joins a repeated X-* header into one comma-separated string.
  const fromHeader = req.headers["x-api-key"] as string | undefined;
  const bearer = req.headers.authorization?.startsWith("Bearer ")
    ? req.headers.authorization.slice(7).trim()
    : undefined;
  const key = (fromHeader ?? bearer)?.trim();
  if (!key) return null;
  const barrier = (req.headers["x-api-barrier"] as string | undefined)?.trim();
  return { key, barrier: barrier || undefined };
}

async function authenticate(req: FastifyRequest, perm?: string): Promise<KeyAuth> {
  const ip = req.ip || "unknown";
  if (authBlocked(ip)) return { ok: false, status: 429, error: "Too many attempts" };
  const creds = presented(req);
  if (!creds) return { ok: false, status: 401, error: "Invalid API key" };

  const [byId] = await db.select().from(apiKeys).where(eq(apiKeys.keyId, creds.key)).limit(1);
  let key = byId;
  if (key) {
    if (!verifyBarrier(creds.barrier, key.barrierHash)) {
      noteAuthFailure(ip);
      return { ok: false, status: 401, error: "Invalid API key" };
    }
  } else {
    const [legacy] = await db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.keyHash, hashToken(creds.key)), isNull(apiKeys.keyId)))
      .limit(1);
    if (!legacy) {
      noteAuthFailure(ip);
      return { ok: false, status: 401, error: "Invalid API key" };
    }
    key = legacy;
  }

  if (keyExpired(key.expiresAt)) return { ok: false, status: 401, error: "API key expired" };
  if (!ipAllowed(req.ip, (key.allowedIps as string[]) ?? [])) {
    return { ok: false, status: 403, error: "IP not allowed" };
  }
  if (perm && !keyHas(key, perm)) return { ok: false, status: 403, error: `Missing permission: ${perm}` };
  clearAuthFailure(ip);
  await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id));
  return { ok: true, key };
}

/** Calls placed through originate, per API key: when, and which channels are still up. */
const originated = new Map<string, { at: number[]; live: Map<string, number> }>();
/** A channel whose end was never reported stops counting as a live call after this long. */
const LIVE_CALL_MAX_MS = 4 * 3600_000;
let originateTracking = false;

function originatedBy(keyId: string, now: number) {
  const row = originated.get(keyId) ?? { at: [], live: new Map<string, number>() };
  row.at = row.at.filter((t) => t > now - 60_000);
  for (const [channel, since] of row.live) {
    if (since <= now - LIVE_CALL_MAX_MS) row.live.delete(channel);
  }
  if (row.at.length || row.live.size) originated.set(keyId, row);
  else originated.delete(keyId);
  return row;
}

/** Forget every tracked originate call (tests only). */
export function __resetOriginateTrackingForTests(): void {
  originated.clear();
}

/**
 * The key's per-minute and concurrent caps cover every call it places, so
 * originate shares one budget with the announce calls counted in the database.
 */
async function callBudgetBlock(key: ApiKeyRow): Promise<"minute" | "concurrent" | null> {
  if (key.callsPerMinute == null && key.maxConcurrent == null) return null;
  const now = Date.now();
  const mine = originatedBy(key.id, now);
  const [recent] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(announceCalls)
    .where(and(eq(announceCalls.apiKeyId, key.id), gte(announceCalls.createdAt, new Date(now - 60_000))));
  const [active] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(announceCalls)
    .where(and(eq(announceCalls.apiKeyId, key.id), inArray(announceCalls.status, ["ringing", "answered"])));
  return rateBlock({
    perMinute: key.callsPerMinute,
    recent: Number(recent.n) + mine.at.length,
    maxConcurrent: key.maxConcurrent,
    active: Number(active.n) + mine.live.size,
  });
}

function noteOriginated(keyId: string, channelId: string | undefined): void {
  const now = Date.now();
  const row = originatedBy(keyId, now);
  row.at.push(now);
  if (channelId) {
    row.live.set(channelId, now);
    // The channel runs in the dialplan, not in an ARI app: without a
    // subscription its end is never reported and it would count as live.
    void ari.subscribeChannel("monosip-outbound", channelId);
  }
  originated.set(keyId, row);
}

/** Who played a recording through the API is logged like panel and portal plays. */
async function logKeyStream(recordingId: string, keyId: string): Promise<void> {
  await db.insert(recordingAccessLog).values({
    recordingId,
    actorType: "api_key",
    actorId: keyId,
    action: "stream",
  });
}

export async function integrationRoutes(app: FastifyInstance) {
  if (!originateTracking) {
    originateTracking = true;
    ari.on("channelDestroyed", (channelId: string) => {
      for (const row of originated.values()) row.live.delete(channelId);
    });
  }

  app.post("/api/v1/ext/calls/originate", async (req, reply) => {
    const authn = await authenticate(req, "originate");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const body = z
      .object({
        extension: z.string(),
        number: z.string().regex(dialNumberPattern),
        callerId: z.string().optional(),
      })
      .parse(req.body);
    const { SettingsSchema } = await import("@monosip/shared");
    const { settings } = await import("../db/schema.js");
    const { checkExtensionOutbound } = await import("../lib/call-policy.js");
    const { isBlacklisted } = await import("../asterisk/routing.js");
    const [srow] = await db.select().from(settings).limit(1);
    const s = SettingsSchema.parse(srow?.data ?? {});
    if (await isBlacklisted(body.number, "outbound")) {
      return reply.code(403).send({ error: "Number blacklisted" });
    }
    // Same limits as an announce call: the key's prefixes fence external
    // numbers (extensions are always reachable), and its call caps apply.
    const digits = body.number.replace(/\D/g, "");
    const [internal] = /^\d{2,6}$/.test(digits)
      ? await db
          .select({ number: extensions.number })
          .from(extensions)
          .where(eq(extensions.number, digits))
          .limit(1)
      : [];
    if (!internal && !prefixAllowed(body.number, (authn.key.prefixes as string[]) ?? [])) {
      return reply.code(403).send({ error: "Number prefix not allowed" });
    }
    if (await callBudgetBlock(authn.key)) {
      return reply.code(429).send({ error: "Rate limit" });
    }
    const [ext] = await db
      .select()
      .from(extensions)
      .where(eq(extensions.number, body.extension))
      .limit(1);
    if (!ext) return reply.code(404).send({ error: "Unknown extension" });
    const policy = await checkExtensionOutbound(body.extension, body.number, s);
    if (!policy.ok) {
      return reply.code(403).send({ error: policy.reason });
    }
    // The call rings this extension first: with no phone registered there is
    // nothing to ring, and Asterisk would only fail the request.
    if (!(await ari.endpointState(body.extension)).online) {
      return reply.code(409).send({ error: "Extension is not registered" });
    }
    const callerId =
      body.callerId ||
      (ext.outboundCli ? `${ext.name || ext.number} <${ext.outboundCli}>` : undefined);
    let result: { id?: string };
    try {
      result = (await ari.originate({
        endpoint: await ari.originateEndpointForExtension(body.extension),
        extension: body.number,
        callerId,
      })) as { id?: string };
    } catch (e) {
      req.log.warn({ err: e }, "originate failed");
      return reply.code(502).send({ error: "The PBX could not place the call" });
    }
    noteOriginated(authn.key.id, result?.id);
    return { ok: true, result };
  });

  app.get("/api/v1/ext/cdr", async (req, reply) => {
    const authn = await authenticate(req, "cdr");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const q = z
      .object({
        callId: z.string().min(1).optional(),
        from: z.string().min(1).optional(),
        to: z.string().min(1).optional(),
        direction: z.string().min(1).optional(),
        disposition: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
        cursor: z.string().min(1).optional(),
      })
      .parse(req.query);

    const clauses = [];
    if (q.callId) clauses.push(eq(cdr.callId, q.callId));
    if (q.direction) clauses.push(eq(cdr.direction, q.direction));
    if (q.disposition) clauses.push(eq(cdr.disposition, q.disposition));
    // An unreadable bound must not be dropped: the caller would get the whole
    // table back and take it for the window they asked for.
    const bound: { from?: Date; to?: Date; cursor?: Date } = {};
    for (const name of ["from", "to", "cursor"] as const) {
      const raw = q[name];
      if (raw === undefined) continue;
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) {
        return reply.code(400).send({ error: `Invalid ${name}: expected an ISO 8601 date-time` });
      }
      bound[name] = d;
    }
    if (bound.from) clauses.push(gte(cdr.startedAt, bound.from));
    if (bound.to) clauses.push(lte(cdr.startedAt, bound.to));
    // The cursor is the last startedAt of the previous page: strictly older
    // rows only, or that boundary row is served again on every page.
    if (bound.cursor) clauses.push(lt(cdr.startedAt, bound.cursor));
    const where = clauses.length ? and(...clauses) : undefined;
    const limit = q.limit ?? 200;
    return db
      .select()
      .from(cdr)
      .where(where)
      .orderBy(desc(cdr.startedAt))
      .limit(limit);
  });

  app.get("/api/v1/ext/cdr/:id/timeline", async (req, reply) => {
    const authn = await authenticate(req, "cdr");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) {
      return reply.code(400).send({ error: "Invalid CDR id (expected UUID)" });
    }
    const [row] = await db.select().from(cdr).where(eq(cdr.id, id)).limit(1);
    if (!row) return reply.code(404).send({ error: "Not found" });
    const events = await db
      .select()
      .from(callEvents)
      .where(eq(callEvents.callId, row.callId))
      .orderBy(callEvents.at);
    return { cdr: row, events };
  });

  app.get("/api/v1/ext/trunks", async (req, reply) => {
    const authn = await authenticate(req, "status");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const rows = await db
      .select({
        id: trunks.id,
        name: trunks.name,
        enabled: trunks.enabled,
        status: trunks.status,
        latencyMs: trunks.latencyMs,
        host: trunks.host,
        register: trunks.register,
      })
      .from(trunks)
      .orderBy(trunks.name);
    return rows;
  });

  app.get("/api/v1/ext/extensions", async (req, reply) => {
    const authn = await authenticate(req, "status");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const rows = await db
      .select({
        id: extensions.id,
        number: extensions.number,
        name: extensions.name,
        dnd: extensions.dnd,
        portalEnabled: extensions.portalEnabled,
      })
      .from(extensions)
      .orderBy(extensions.number);
    const out = [];
    for (const r of rows) {
      const state = await ari.endpointState(r.number);
      out.push({
        number: r.number,
        name: r.name,
        dnd: r.dnd,
        portalEnabled: r.portalEnabled,
        registered: state.online,
        busy: state.busy,
      });
    }
    return out;
  });

  app.get("/api/v1/ext/routes/inbound", async (req, reply) => {
    const authn = await authenticate(req, "status");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    return db
      .select({
        id: inboundRoutes.id,
        did: inboundRoutes.did,
        callerPattern: inboundRoutes.callerPattern,
        priority: inboundRoutes.priority,
        destType: inboundRoutes.destType,
        destId: inboundRoutes.destId,
      })
      .from(inboundRoutes)
      .orderBy(inboundRoutes.priority);
  });

  app.get("/api/v1/ext/recordings/:id/stream", async (req, reply) => {
    const authn = await authenticate(req, "recordings");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) {
      return reply.code(400).send({ error: "Invalid recording id (expected UUID)" });
    }
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, id));
    if (!rec || !existsSync(rec.filePath)) return reply.code(404).send({ error: "Not found" });
    await logKeyStream(rec.id, authn.key.id);
    reply.header("content-type", audioContentType(rec.filePath));
    return reply.send(createReadStream(rec.filePath));
  });

  app.post("/api/v1/ext/calls/announce", async (req, reply) => {
    const authn = await authenticate(req, "announce");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const key = authn.key;
    const body = z
      .object({
        number: z.string().regex(dialNumberPattern),
        text: z.string().trim().min(1).max(1000),
        language: z.enum(["en", "tr"]),
        voice: z.enum(["female", "male", "ema"]),
        mode: z.enum(["answered", "played", "dtmf"]),
        callerId: z
          .string()
          .regex(/^\+?[0-9]{6,20}$/)
          .optional(),
        webhookUrl: z.string().optional(),
      })
      .parse(req.body);
    const { isBlacklisted } = await import("../asterisk/routing.js");
    if (await isBlacklisted(body.number, "outbound")) {
      return reply.code(403).send({ error: "Number blacklisted" });
    }
    const placed = await placeAnnounceCall(key, body);
    if (!placed.ok) return reply.code(placed.status).send({ error: placed.error });
    return reply.code(placed.status).send(placed.body);
  });

  app.get("/api/v1/ext/calls/:id", async (req, reply) => {
    const authn = await authenticate(req, "announce");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const key = authn.key;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) {
      return reply.code(400).send({ error: "Invalid call id (expected UUID)" });
    }
    const [row] = await db
      .select()
      .from(announceCalls)
      .where(and(eq(announceCalls.id, id), eq(announceCalls.apiKeyId, key.id)))
      .limit(1);
    if (!row) return reply.code(404).send({ error: "Not found" });
    return announcePublic(row);
  });

  app.get("/api/v1/ext/calls/:id/recording", async (req, reply) => {
    const authn = await authenticate(req, "announce");
    if (!authn.ok) return reply.code(authn.status).send({ error: authn.error });
    const key = authn.key;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) {
      return reply.code(400).send({ error: "Invalid call id (expected UUID)" });
    }
    const [row] = await db
      .select()
      .from(announceCalls)
      .where(and(eq(announceCalls.id, id), eq(announceCalls.apiKeyId, key.id)))
      .limit(1);
    if (!row?.recordingId) return reply.code(404).send({ error: "Not found" });
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, row.recordingId));
    const audio = rec ? openRecording(rec.filePath) : null;
    if (!audio) return reply.code(404).send({ error: "Not found" });
    await logKeyStream(row.recordingId, key.id);
    reply.header("content-type", audio.type);
    return reply.send(audio.stream);
  });
}
