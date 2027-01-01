import { cdrSetTrunk } from "../lib/cdr-trunk.js";
import type { FastifyInstance } from "fastify";
import path from "node:path";
import { and, desc, eq, getTableColumns, gte, inArray, isNotNull, like, lte, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import {
  BlacklistSchema,
  InboundRouteSchema,
  OutboundRouteSchema,
  QueueSchema,
  RingGroupSchema,
  ScheduleSchema,
  SettingsSchema,
  TrunkCreateSchema,
  WebhookSchema,
  emptyFlow,
  MohClassNameSchema,
  FlowCreateSchema,
  FlowUpdateSchema,
  FlowJsonSchema,
  freeText,
  isIpOrCidr,
  lineText,
} from "@monosip/shared";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  blacklist,
  callEvents,
  cdr,
  devices,
  flows,
  flowVersions,
  holidays,
  inboundRoutes,
  missedCalls,
  mohClasses,
  outboundRoutes,
  prompts,
  ttsCache,
  queueMembers,
  queues,
  recordingAccessLog,
  recordings,
  ringGroupMembers,
  ringGroups,
  scheduleRanges,
  schedules,
  settings,
  trunks,
  webhooks,
  apiKeys,
  auditLog,
  extensions,
  extensionForwarding,
  secrets,
  spendLimits,
  webWidgets,
} from "../db/schema.js";
import { requireAdmin } from "../lib/auth.js";
import { asteriskLogRoutes } from "./asterisk-log.js";
import { deskPhoneConfig } from "../lib/phone-provision.js";
import { writeAudit } from "../lib/audit.js";
import { decrypt, encrypt, hashToken, randomSecret } from "../lib/crypto.js";
import { ensureProvisionSecret, verifyProvisionSecret } from "../lib/provisioning.js";
import { tryReloadAsterisk } from "../asterisk/config-writer.js";
import { mohSectionName } from "../lib/moh-class.js";
import { validateStoredFlow, simulateFlow } from "../asterisk/flow-engine.js";
import { ari } from "../asterisk/ari.js";
import { config } from "../config.js";
import { dispatchWebhooks } from "../lib/webhooks.js";
import { csvCell } from "../lib/csv.js";
import { audioErrorForClient } from "../lib/moh-audio.js";
import { Readable } from "node:stream";
import { dialNumberConflict, onlyGiven } from "./admin-extensions.js";
import {
  describeReferences,
  destinationError,
  findReferences,
  missingIds,
  objectExists,
  type RefTargetType,
} from "../lib/object-refs.js";
import { isPathInside } from "../lib/path-inside.js";
import { sendFileWithRange } from "../lib/range-stream.js";
import type { FastifyReply, FastifyRequest } from "fastify";

async function admin(req: Parameters<typeof requireAdmin>[0], reply: Parameters<typeof requireAdmin>[1]) {
  return requireAdmin(req, reply);
}

/**
 * Optional paging for list endpoints. Without `page` a list keeps its old shape
 * (a plain array); with it the reply is `{ items, total, page, pageSize }`.
 */
export function pageParams(q: { page?: string; pageSize?: string }) {
  if (q.page === undefined) return null;
  const page = Math.max(1, Math.floor(Number(q.page)) || 1);
  const pageSize = Math.min(200, Math.max(5, Math.floor(Number(q.pageSize)) || 25));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Digits a user typed in a number search ("0532 487 43 90" → "05324874390"). */
export function numberSearch(raw: string | undefined): string | null {
  const v = (raw ?? "").replace(/[\s()+-]/g, "");
  return v ? v.replace(/[%_\\]/g, "") : null;
}

/** Directory every prompt WAV is written to (lib/tts writePromptWav). */
function promptSoundsDir(): string {
  return path.resolve(config.asterisk.configDir, "sounds", "monosip");
}

/** A relative path that stays under its base: only ".." or "../…" climbs out, "..name" does not. */
function isBelow(rel: string): boolean {
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * A prompt's file must live in the prompt sounds directory. The path is stored
 * per row and later streamed and unlinked, so an arbitrary path would let the
 * panel read or delete any file the API can reach.
 */
export function isPromptFilePath(filePath: string): boolean {
  const rel = path.relative(promptSoundsDir(), path.resolve(filePath));
  return isBelow(rel);
}

/**
 * A hold-music class directory must sit inside the MOH root. deleting a class
 * removes its directory, so anything else could take the MOH root or the whole
 * Asterisk config directory with it.
 */
export function isMohClassDir(dir: string): boolean {
  const rel = path.relative(path.resolve(config.asterisk.configDir, "moh"), path.resolve(dir));
  return isBelow(rel);
}

/** Settings keys whose values are credentials: never copied into the audit log. */
const SECRET_SETTINGS = ["smtpPassword", "recordingArchiveSftp"] as const;

function cleanList(values: string[] | undefined): string[] {
  return (values ?? []).map((v) => v.trim()).filter(Boolean);
}

function publicApiKey(row: {
  id: string;
  name: string;
  keyId: string | null;
  keyPrefix: string;
  permissions: unknown;
  allowedIps: unknown;
  prefixes: unknown;
  callsPerMinute: number | null;
  maxConcurrent: number | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    name: row.name,
    key: row.keyId,
    keyPrefix: row.keyPrefix,
    permissions: row.permissions,
    allowedIps: row.allowedIps,
    prefixes: row.prefixes,
    callsPerMinute: row.callsPerMinute,
    maxConcurrent: row.maxConcurrent,
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
  };
}

/** What an API key may be allowed to do ("*" is everything). */
const API_KEY_PERMISSIONS = ["cdr", "originate", "recordings", "announce", "status", "*"] as const;

/** An entry of a list the form sends as lines: blank ones are dropped before storing. */
const listEntry = (ok: (value: string) => boolean, message: string) =>
  z
    .string()
    .trim()
    .max(64)
    .refine((v) => v === "" || ok(v), message);

const ApiKeyName = lineText(100, 1);

const apiKeyWrite = {
  name: ApiKeyName.optional(),
  permissions: z.array(z.enum(API_KEY_PERMISSIONS)).optional(),
  // An entry that is no address never matches, so the key would work from nowhere.
  allowedIps: z
    .array(listEntry(isIpOrCidr, "Use an IPv4 or IPv6 address, or a network such as 10.0.0.0/8"))
    .max(200)
    .optional(),
  // Matching compares digits: an entry without any counts as no limit at all.
  prefixes: z
    .array(listEntry((v) => /^\+?[0-9][0-9 -]*$/.test(v), "Use digits, optionally starting with +"))
    .max(200)
    .optional(),
  callsPerMinute: z.number().int().min(1).max(10000).nullable().optional(),
  maxConcurrent: z.number().int().min(1).max(1000).nullable().optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
};

/** A file name inside a hold-music class directory: no path, no hidden file. */
const MohFileName = z
  .string()
  .max(200)
  .regex(/^\w[\w. -]*$/, "Use a plain file name");

const INBOUND_ROUTE_TAKEN = "An inbound route for this number and caller pattern already exists";
const SCHEDULE_NAME_TAKEN = "A schedule with this name already exists";

type InboundRouteKey = { did: string; callerPattern?: string | null };

/** What makes two inbound routes the same rule: no caller pattern and an empty one both match every caller. */
function inboundRouteKey(route: InboundRouteKey): string {
  return `${route.did}\n${route.callerPattern || ""}`;
}

/** Whether a stored inbound route already answers this number and caller pattern: a second one is never reached. */
async function inboundRouteTaken(route: InboundRouteKey): Promise<boolean> {
  const rows = await db
    .select({ did: inboundRoutes.did, callerPattern: inboundRoutes.callerPattern })
    .from(inboundRoutes)
    .where(eq(inboundRoutes.did, route.did));
  return rows.some((r) => inboundRouteKey(r) === inboundRouteKey(route));
}

/** Names are told apart the way a person reads them: without case or outer spaces. */
function scheduleNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Two schedules with one name cannot be told apart in any destination picker. */
async function scheduleNameTaken(name: string): Promise<boolean> {
  const rows = await db.select({ name: schedules.name }).from(schedules);
  return rows.some((r) => scheduleNameKey(r.name) === scheduleNameKey(name));
}

/**
 * 409 when other configuration still points at the object; returns true when
 * the reply was sent. Deleting it anyway would leave those pointers dangling.
 */
async function refuseIfReferenced(reply: FastifyReply, type: RefTargetType, id: string): Promise<boolean> {
  const refs = await findReferences(type, id);
  if (!refs.length) return false;
  const usedBy = describeReferences(refs);
  await reply.code(409).send({ error: `In use by ${usedBy} — change it there first`, usedBy, references: refs });
  return true;
}

/** First problem among destination (type, id) pairs, or null. */
async function firstDestinationError(
  pairs: Array<[field: string, destType: string | null | undefined, destId: string | null | undefined]>,
): Promise<string | null> {
  for (const [field, destType, destId] of pairs) {
    const problem = await destinationError(field, destType, destId);
    if (problem) return problem;
  }
  return null;
}

/**
 * The (type, id) pairs of a row to check: on create all of them, on update
 * only those the request touches, read from the row as it would be stored.
 * An untouched pair is left alone so an old row can still be edited.
 */
function destinationPairs(
  names: string[],
  row: Record<string, unknown>,
  given?: Record<string, unknown>,
): Array<[string, string | null | undefined, string | null | undefined]> {
  return names
    .filter((n) => !given || `${n}DestType` in given || `${n}DestId` in given)
    .map((n) => [
      `${n} destination`,
      row[`${n}DestType`] as string | null | undefined,
      row[`${n}DestId`] as string | null | undefined,
    ]);
}

/** Why a member list cannot be stored (unknown or repeated extension), or null. */
async function memberListError(extensionIds: string[]): Promise<string | null> {
  const repeated = extensionIds.find((id, i) => extensionIds.indexOf(id) !== i);
  if (repeated) return `Extension ${repeated} is listed more than once`;
  const missing = await missingIds("extension", extensionIds);
  return missing.length ? `Unknown extension: ${missing.join(", ")}` : null;
}

/** A queue's schedule and hold music must exist when set. */
async function queueLinkError(q: { scheduleId?: string | null; mohId?: string | null }): Promise<string | null> {
  if (q.scheduleId && !(await objectExists("schedule", q.scheduleId))) return `Schedule “${q.scheduleId}” does not exist`;
  if (q.mohId && !(await objectExists("moh", q.mohId))) return `Hold music “${q.mohId}” does not exist`;
  return null;
}

const QUEUE_DESTINATIONS = ["timeout", "full", "joinempty"];
const SCHEDULE_DESTINATIONS = ["open", "lunch", "closed", "holiday"];

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Swap a queue's member list inside the caller's transaction. */
async function replaceQueueMembers(
  tx: Tx,
  queueId: string,
  members: Array<{ extensionId: string; penalty: number; paused: boolean }>,
): Promise<void> {
  await tx.delete(queueMembers).where(eq(queueMembers.queueId, queueId));
  if (!members.length) return;
  await tx.insert(queueMembers).values(
    members.map((m) => ({ queueId, extensionId: m.extensionId, penalty: m.penalty, paused: m.paused })),
  );
}

const BACKUP_FORMAT = "monosip-backup-v2";

/**
 * Every configuration table of a backup, parents before what refers to them
 * (the restore writes them in this order). `childOf`: rows that exist only as
 * part of a parent and are replaced together with it.
 */
const BACKUP_PARTS: Array<{ key: string; table: PgTable; childOf?: { key: string; column: string } }> = [
  { key: "settings", table: settings },
  { key: "trunks", table: trunks },
  { key: "extensions", table: extensions },
  { key: "extensionForwarding", table: extensionForwarding, childOf: { key: "extensions", column: "extensionId" } },
  { key: "devices", table: devices },
  { key: "spendLimits", table: spendLimits },
  { key: "mohClasses", table: mohClasses },
  { key: "prompts", table: prompts },
  { key: "secrets", table: secrets },
  { key: "schedules", table: schedules },
  { key: "scheduleRanges", table: scheduleRanges, childOf: { key: "schedules", column: "scheduleId" } },
  { key: "holidays", table: holidays },
  { key: "flows", table: flows },
  { key: "flowVersions", table: flowVersions },
  { key: "ringGroups", table: ringGroups },
  { key: "ringGroupMembers", table: ringGroupMembers, childOf: { key: "ringGroups", column: "ringGroupId" } },
  { key: "queues", table: queues },
  { key: "queueMembers", table: queueMembers, childOf: { key: "queues", column: "queueId" } },
  { key: "inboundRoutes", table: inboundRoutes },
  { key: "outboundRoutes", table: outboundRoutes },
  { key: "blacklist", table: blacklist },
  { key: "webhooks", table: webhooks },
  { key: "apiKeys", table: apiKeys },
  { key: "widgets", table: webWidgets },
];

/** A backup row as the table takes it: known columns only, timestamps as dates again. */
function backupRow(columns: Record<string, PgColumn>, raw: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(columns)) {
    const value = raw[key];
    if (value === undefined) continue;
    row[key] = column.dataType === "date" && typeof value === "string" ? new Date(value) : value;
  }
  return row;
}

/** YYYY-MM-DD that is a day on the calendar (2031-02-30 is not). */
const CalendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, "Not a calendar date");

type UploadedFile = { filename: string; mimetype: string; fields: unknown };

/**
 * Read the one uploaded file of a multipart request. `"missing"` when there is
 * none (or the body is not multipart), `"too_large"` when it exceeds the
 * limit: the parser cuts the stream at the limit without an error when a
 * network read ends exactly there, and the cut-off audio used to be stored.
 */
async function readUpload(
  req: FastifyRequest,
  limitBytes: number,
): Promise<{ file: UploadedFile; buf: Buffer } | "missing" | "too_large"> {
  const file = await req.file({ limits: { fileSize: limitBytes }, throwFileSizeLimit: false }).catch(() => null);
  if (!file) return "missing";
  const buf = await file.toBuffer();
  if (file.file.truncated) return "too_large";
  return { file, buf };
}

/** Directories a call recording may be reported from (spool and data volume are one). */
function recordingRoots(): string[] {
  return [config.recordingsDir, "/data/recordings", "/var/spool/asterisk/recording"];
}

/** Directories a mailbox recording may be reported from (current and pre-volume path). */
async function voicemailRoots(): Promise<string[]> {
  const { voicemailDir } = await import("../lib/voicemail-inbox.js");
  return [voicemailDir(), "/var/lib/asterisk/monosip/voicemail"];
}

/** Twelve hex digits as aa:bb:cc:dd:ee:ff; null for a blank value, false when it is no MAC. */
export function normalizeMac(raw: string | null | undefined): string | null | false {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const hex = value.replace(/[\s:.-]/g, "").toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(hex)) return false;
  return hex.match(/../g)!.join(":");
}

export async function adminResourceRoutes(app: FastifyInstance) {
  asteriskLogRoutes(app);
  // Trunks
  app.get("/api/v1/admin/trunks", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    // The provider password never leaves the server, not even encrypted.
    return (await db.select().from(trunks)).map(({ secretEnc: _secretEnc, ...row }) => row);
  });

  app.post("/api/v1/admin/trunks", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const body = TrunkCreateSchema.parse(req.body);
    const [row] = await db
      .insert(trunks)
      .values({
        name: body.name,
        host: body.host,
        port: body.port,
        transport: body.transport,
        authType: body.authType,
        username: body.username,
        secretEnc: body.secret ? encrypt(body.secret) : null,
        callerId: body.callerId?.trim() || null,
        fromDomain: body.fromDomain?.trim() || null,
        outboundProxy: body.outboundProxy?.trim() || null,
        register: body.register,
        codecs: body.codecs,
        maxChannels: body.maxChannels,
        notes: body.notes?.trim() || null,
        enabled: body.enabled,
      })
      .returning();
    await writeAudit({ actor: actor as never, action: "trunk.create", objectId: row.id });
    await tryReloadAsterisk();
    return { ...row, secretEnc: undefined };
  });

  app.patch("/api/v1/admin/trunks/:id", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const body = onlyGiven(TrunkCreateSchema.partial().parse(req.body), req.body);
    const patch: Record<string, unknown> = { ...body };
    delete patch.secret;
    if (body.secret) patch.secretEnc = encrypt(body.secret);
    if (body.callerId !== undefined) patch.callerId = body.callerId?.trim() || null;
    if (body.fromDomain !== undefined) patch.fromDomain = body.fromDomain?.trim() || null;
    if (body.outboundProxy !== undefined) patch.outboundProxy = body.outboundProxy?.trim() || null;
    if (body.notes !== undefined) patch.notes = body.notes?.trim() || null;
    // An empty body leaves `patch` empty, and drizzle throws "No values to set"
    // on an empty .set().
    if (!Object.keys(patch).length) {
      const [current] = await db.select().from(trunks).where(eq(trunks.id, id));
      if (!current) return reply.code(404).send({ error: "Not found" });
      return { ...current, secretEnc: undefined };
    }
    const [row] = await db.update(trunks).set(patch).where(eq(trunks.id, id)).returning();
    if (!row) return reply.code(404).send({ error: "Not found" });
    await tryReloadAsterisk();
    return { ...row, secretEnc: undefined };
  });

  app.delete("/api/v1/admin/trunks/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    if (!(await objectExists("trunk", id))) return reply.code(404).send({ error: "Not found" });
    if (await refuseIfReferenced(reply, "trunk", id)) return;
    await db.delete(trunks).where(eq(trunks.id, id));
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.get("/api/v1/admin/trunks/:id/status", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(trunks).where(eq(trunks.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const endpoint = `trunk_${id.slice(0, 8)}`;
    const { fetchTrunkEndpointStatus } = await import("../lib/ami.js");
    let live = { status: "unknown", latencyMs: null as number | null };
    try {
      live = await fetchTrunkEndpointStatus(endpoint);
    } catch (e) {
      live = { status: "unreachable", latencyMs: null };
      console.warn("[trunk-status]", (e as Error).message);
    }
    try {
      await db
        .update(trunks)
        .set({ status: live.status.slice(0, 32), latencyMs: live.latencyMs })
        .where(eq(trunks.id, id));
    } catch (e) {
      console.warn("[trunk-status] db update", (e as Error).message);
    }
    return { id, status: live.status, latencyMs: live.latencyMs, endpoint };
  });

  // Routes
  app.get("/api/v1/admin/routes/inbound", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(inboundRoutes).orderBy(inboundRoutes.priority);
  });

  app.post("/api/v1/admin/routes/inbound", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = InboundRouteSchema.parse(req.body);
    const problem = await destinationError("destination", body.destType, body.destId);
    if (problem) return reply.code(400).send({ error: problem });
    if (await inboundRouteTaken(body)) return reply.code(409).send({ error: INBOUND_ROUTE_TAKEN });
    const [row] = await db.insert(inboundRoutes).values(body).returning();
    await tryReloadAsterisk();
    return row;
  });

  app.get("/api/v1/admin/routes/outbound", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(outboundRoutes);
  });

  app.post("/api/v1/admin/routes/outbound", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = OutboundRouteSchema.parse(req.body);
    const unknownTrunks = await missingIds("trunk", body.trunkIds);
    if (unknownTrunks.length) return reply.code(400).send({ error: `Unknown trunk: ${unknownTrunks.join(", ")}` });
    const [row] = await db.insert(outboundRoutes).values(body).returning();
    await tryReloadAsterisk();
    return row;
  });

  app.patch("/api/v1/admin/routes/:kind/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { kind, id } = req.params as { kind: string; id: string };
    if (kind === "inbound") {
      const body = onlyGiven(InboundRouteSchema.partial().parse(req.body), req.body);
      if (!Object.keys(body).length) return reply.code(400).send({ error: "No fields to update" });
      const touchesDest = body.destType !== undefined || body.destId !== undefined;
      const touchesKey = body.did !== undefined || body.callerPattern !== undefined;
      if (touchesDest || touchesKey) {
        const [current] = await db.select().from(inboundRoutes).where(eq(inboundRoutes.id, id));
        if (!current) return reply.code(404).send({ error: "Not found" });
        const next = { ...current, ...body };
        if (touchesDest) {
          const problem = await destinationError("destination", next.destType, next.destId);
          if (problem) return reply.code(400).send({ error: problem });
        }
        // Only a route that moves to another number or pattern can collide; one
        // saved with its own (even if an older version stored a twin) stays editable.
        if (inboundRouteKey(next) !== inboundRouteKey(current) && (await inboundRouteTaken(next))) {
          return reply.code(409).send({ error: INBOUND_ROUTE_TAKEN });
        }
      }
      const [row] = await db.update(inboundRoutes).set(body).where(eq(inboundRoutes.id, id)).returning();
      if (!row) return reply.code(404).send({ error: "Not found" });
      await tryReloadAsterisk();
      return row;
    }
    if (kind === "outbound") {
      const body = onlyGiven(OutboundRouteSchema.partial().parse(req.body), req.body);
      if (!Object.keys(body).length) return reply.code(400).send({ error: "No fields to update" });
      const unknownTrunks = await missingIds("trunk", body.trunkIds ?? []);
      if (unknownTrunks.length) return reply.code(400).send({ error: `Unknown trunk: ${unknownTrunks.join(", ")}` });
      const [row] = await db.update(outboundRoutes).set(body).where(eq(outboundRoutes.id, id)).returning();
      if (!row) return reply.code(404).send({ error: "Not found" });
      await tryReloadAsterisk();
      return row;
    }
    return reply.code(400).send({ error: "kind must be inbound or outbound" });
  });

  app.delete("/api/v1/admin/routes/:kind/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { kind, id } = req.params as { kind: string; id: string };
    if (kind !== "inbound" && kind !== "outbound") {
      return reply.code(400).send({ error: "kind must be inbound or outbound" });
    }
    const table = kind === "inbound" ? inboundRoutes : outboundRoutes;
    const [gone] = await db.delete(table).where(eq(table.id, id)).returning({ id: table.id });
    if (!gone) return reply.code(404).send({ error: "Not found" });
    await tryReloadAsterisk();
    return { ok: true };
  });

  // Blacklist
  app.get("/api/v1/admin/blacklist", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(blacklist);
  });

  app.post("/api/v1/admin/blacklist", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = BlacklistSchema.parse(req.body);
    const twins = await db
      .select({ id: blacklist.id })
      .from(blacklist)
      .where(and(eq(blacklist.pattern, body.pattern), eq(blacklist.direction, body.direction)))
      .limit(1);
    if (twins.length) {
      return reply.code(409).send({ error: "This number is already on the blacklist for this direction" });
    }
    const [row] = await db.insert(blacklist).values(body).returning();
    return row;
  });

  app.delete("/api/v1/admin/blacklist/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [gone] = await db.delete(blacklist).where(eq(blacklist.id, id)).returning({ id: blacklist.id });
    if (!gone) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  // Ring groups
  app.get("/api/v1/admin/ring-groups", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const groups = await db.select().from(ringGroups);
    const members = await db.select().from(ringGroupMembers);
    return groups.map((g) => ({
      ...g,
      memberIds: members.filter((m) => m.ringGroupId === g.id).map((m) => m.extensionId),
    }));
  });

  app.post("/api/v1/admin/ring-groups", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = RingGroupSchema.parse(req.body);
    const clash = await dialNumberConflict(body.number);
    if (clash) return reply.code(409).send({ error: clash });
    const problem =
      (await memberListError(body.memberIds)) ??
      (await firstDestinationError(destinationPairs(["unanswered"], body)));
    if (problem) return reply.code(400).send({ error: problem });
    // Group and members together: a failed member insert must not leave a group behind.
    const row = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(ringGroups)
        .values({
          name: body.name,
          number: body.number,
          strategy: body.strategy,
          ringSeconds: body.ringSeconds,
          unansweredDestType: body.unansweredDestType,
          unansweredDestId: body.unansweredDestId,
        })
        .returning();
      if (body.memberIds.length) {
        await tx.insert(ringGroupMembers).values(
          body.memberIds.map((extensionId, i) => ({
            ringGroupId: created.id,
            extensionId,
            sortOrder: i,
          })),
        );
      }
      return created;
    });
    await tryReloadAsterisk();
    return row;
  });

  app.patch("/api/v1/admin/ring-groups/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = onlyGiven(RingGroupSchema.partial().parse(req.body), req.body);
    const { memberIds, ...rest } = body;
    if (rest.number !== undefined) {
      const clash = await dialNumberConflict(rest.number, { kind: "ring_group", id });
      if (clash) return reply.code(409).send({ error: clash });
    }
    const [current] = await db.select().from(ringGroups).where(eq(ringGroups.id, id));
    if (!current) return reply.code(404).send({ error: "Not found" });
    const problem =
      (await memberListError(memberIds ?? [])) ??
      (await firstDestinationError(destinationPairs(["unanswered"], { ...current, ...rest }, rest)));
    if (problem) return reply.code(400).send({ error: problem });
    // One transaction: the old members are only dropped when the new list is stored.
    await db.transaction(async (tx) => {
      // A members-only PATCH leaves `rest` empty, and drizzle throws
      // "No values to set" on an empty .set().
      if (Object.keys(rest).length) {
        await tx.update(ringGroups).set(rest).where(eq(ringGroups.id, id));
      }
      if (memberIds) {
        await tx.delete(ringGroupMembers).where(eq(ringGroupMembers.ringGroupId, id));
        if (memberIds.length) {
          await tx.insert(ringGroupMembers).values(
            memberIds.map((extensionId, i) => ({
              ringGroupId: id,
              extensionId,
              sortOrder: i,
            })),
          );
        }
      }
    });
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.delete("/api/v1/admin/ring-groups/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    if (!(await objectExists("ring_group", id))) return reply.code(404).send({ error: "Not found" });
    if (await refuseIfReferenced(reply, "ring_group", id)) return;
    await db.delete(ringGroups).where(eq(ringGroups.id, id));
    await tryReloadAsterisk();
    return { ok: true };
  });

  // Queues
  app.get("/api/v1/admin/queues", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const qs = await db.select().from(queues);
    const members = await db.select().from(queueMembers);
    return qs.map((q) => ({
      ...q,
      members: members.filter((m) => m.queueId === q.id),
    }));
  });

  app.post("/api/v1/admin/queues", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = QueueSchema.parse(req.body);
    const { members, ...rest } = body;
    const clash = await dialNumberConflict(rest.number);
    if (clash) return reply.code(409).send({ error: clash });
    const problem =
      (await memberListError(members.map((m) => m.extensionId))) ??
      (await queueLinkError(rest)) ??
      (await firstDestinationError(destinationPairs(QUEUE_DESTINATIONS, rest)));
    if (problem) return reply.code(400).send({ error: problem });
    // Queue and members together: a failed member insert must not leave a queue behind.
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(queues).values(rest).returning();
      await replaceQueueMembers(tx, created.id, members);
      return created;
    });
    await tryReloadAsterisk();
    return row;
  });

  app.patch("/api/v1/admin/queues/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = onlyGiven(QueueSchema.partial().parse(req.body), req.body);
    const { members, ...rest } = body;
    if (rest.number !== undefined) {
      const clash = await dialNumberConflict(rest.number, { kind: "queue", id });
      if (clash) return reply.code(409).send({ error: clash });
    }
    const [current] = await db.select().from(queues).where(eq(queues.id, id));
    if (!current) return reply.code(404).send({ error: "Not found" });
    const problem =
      (await memberListError((members ?? []).map((m) => m.extensionId))) ??
      (await queueLinkError(rest)) ??
      (await firstDestinationError(destinationPairs(QUEUE_DESTINATIONS, { ...current, ...rest }, rest)));
    if (problem) return reply.code(400).send({ error: problem });
    // One transaction: the old members are only dropped when the new list is stored.
    await db.transaction(async (tx) => {
      // A members-only PATCH leaves `rest` empty, and drizzle throws
      // "No values to set" on an empty .set().
      if (Object.keys(rest).length) {
        await tx.update(queues).set(rest).where(eq(queues.id, id));
      }
      if (members) await replaceQueueMembers(tx, id, members);
    });
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.delete("/api/v1/admin/queues/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    if (!(await objectExists("queue", id))) return reply.code(404).send({ error: "Not found" });
    if (await refuseIfReferenced(reply, "queue", id)) return;
    await db.delete(queues).where(eq(queues.id, id));
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.put("/api/v1/admin/queues/:id/members", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const MemberList = z.array(
      z.object({
        extensionId: z.string(),
        penalty: z.number().int().default(0),
        paused: z.boolean().default(false),
      }),
    );
    const raw = req.body;
    // Either the list itself or { members: [...] }. Anything else is a mistake,
    // not a request to empty the queue.
    const members = MemberList.parse(Array.isArray(raw) ? raw : (raw as { members?: unknown } | null)?.members);
    if (!(await objectExists("queue", id))) return reply.code(404).send({ error: "Not found" });
    const problem = await memberListError(members.map((m) => m.extensionId));
    if (problem) return reply.code(400).send({ error: problem });
    await db.transaction((tx) => replaceQueueMembers(tx, id, members));
    await tryReloadAsterisk();
    return { ok: true, count: members.length };
  });

  app.post("/api/v1/admin/queues/:id/members/:ext/pause", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id, ext } = req.params as { id: string; ext: string };
    const body = z.object({ paused: z.boolean(), reason: z.string().max(100).optional() }).parse(req.body);
    const [member] = await db
      .update(queueMembers)
      // A reason belongs to one pause: unpausing (or pausing without one) clears it.
      .set({ paused: body.paused, pauseReason: body.paused ? (body.reason ?? null) : null })
      .where(and(eq(queueMembers.queueId, id), eq(queueMembers.extensionId, ext)))
      .returning({ id: queueMembers.id });
    if (!member) return reply.code(404).send({ error: "Not found" });
    await tryReloadAsterisk();
    return { ok: true };
  });

  // Schedules
  app.get("/api/v1/admin/schedules", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const rows = await db.select().from(schedules);
    const ranges = await db.select().from(scheduleRanges);
    return rows.map((s) => ({
      ...s,
      ranges: ranges.filter((r) => r.scheduleId === s.id),
    }));
  });

  app.post("/api/v1/admin/schedules", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = ScheduleSchema.parse(req.body);
    const { ranges, overrideUntil, ...rest } = body;
    const problem = await firstDestinationError(destinationPairs(SCHEDULE_DESTINATIONS, rest));
    if (problem) return reply.code(400).send({ error: problem });
    if (await scheduleNameTaken(rest.name)) return reply.code(409).send({ error: SCHEDULE_NAME_TAKEN });
    const { systemTimezone } = await import("../lib/system-time.js");
    return db.transaction(async (tx) => {
      const [row] = await tx
        .insert(schedules)
        .values({
          ...rest,
          // Schedules run in the PBX time zone (Settings), not a per-schedule one.
          timezone: systemTimezone(),
          overrideUntil: overrideUntil ? new Date(overrideUntil) : null,
        })
        .returning();
      if (ranges.length) {
        await tx.insert(scheduleRanges).values(
          ranges.map((r) => ({
            scheduleId: row.id,
            dayOfWeek: r.dayOfWeek,
            startTime: r.startTime,
            endTime: r.endTime,
            status: r.status,
          })),
        );
      }
      return row;
    });
  });

  app.patch("/api/v1/admin/schedules/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = onlyGiven(ScheduleSchema.partial().parse(req.body), req.body);
    const { ranges, overrideUntil, ...rest } = body;
    const patch: Record<string, unknown> = {
      ...rest,
      ...(overrideUntil !== undefined
        ? { overrideUntil: overrideUntil ? new Date(overrideUntil) : null }
        : {}),
    };
    const [current] = await db.select().from(schedules).where(eq(schedules.id, id));
    if (!current) return reply.code(404).send({ error: "Not found" });
    const problem = await firstDestinationError(
      destinationPairs(SCHEDULE_DESTINATIONS, { ...current, ...rest }, rest),
    );
    if (problem) return reply.code(400).send({ error: problem });
    // A rename only: a schedule saved under its own name stays editable.
    if (
      rest.name !== undefined &&
      scheduleNameKey(rest.name) !== scheduleNameKey(current.name) &&
      (await scheduleNameTaken(rest.name))
    ) {
      return reply.code(409).send({ error: SCHEDULE_NAME_TAKEN });
    }
    await db.transaction(async (tx) => {
      // A ranges-only PATCH leaves nothing to set, and drizzle throws
      // "No values to set" on an empty .set().
      if (Object.keys(patch).length) {
        await tx.update(schedules).set(patch).where(eq(schedules.id, id));
      }
      if (ranges) {
        await tx.delete(scheduleRanges).where(eq(scheduleRanges.scheduleId, id));
        if (ranges.length) {
          await tx.insert(scheduleRanges).values(
            ranges.map((r) => ({
              scheduleId: id,
              dayOfWeek: r.dayOfWeek,
              startTime: r.startTime,
              endTime: r.endTime,
              status: r.status,
            })),
          );
        }
      }
    });
    return { ok: true };
  });

  app.put("/api/v1/admin/schedules/:id/override", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = z
      .object({
        overrideMode: z.enum(["auto", "open", "closed"]),
        overrideUntil: z.string().datetime().nullable().optional(),
      })
      .parse(req.body);
    const [row] = await db
      .update(schedules)
      .set({
        overrideMode: body.overrideMode,
        overrideUntil: body.overrideUntil ? new Date(body.overrideUntil) : null,
      })
      .where(eq(schedules.id, id))
      .returning({ id: schedules.id });
    if (!row) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  app.get("/api/v1/admin/holidays", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(holidays);
  });

  app.post("/api/v1/admin/holidays", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({
        scheduleId: z.guid().optional().nullable(),
        date: CalendarDate,
        name: lineText(100, 1),
        halfDay: z.boolean().default(false),
      })
      .parse(req.body);
    if (body.scheduleId && !(await objectExists("schedule", body.scheduleId))) {
      return reply.code(400).send({ error: "Schedule does not exist" });
    }
    const [row] = await db
      .insert(holidays)
      .values({
        scheduleId: body.scheduleId ?? null,
        date: body.date,
        name: body.name,
        halfDay: body.halfDay,
      })
      .returning();
    return row;
  });

  app.delete("/api/v1/admin/holidays/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [gone] = await db.delete(holidays).where(eq(holidays.id, id)).returning({ id: holidays.id });
    if (!gone) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  app.delete("/api/v1/admin/schedules/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    if (!(await objectExists("schedule", id))) return reply.code(404).send({ error: "Not found" });
    if (await refuseIfReferenced(reply, "schedule", id)) return;
    await db.delete(schedules).where(eq(schedules.id, id));
    return { ok: true };
  });

  // Flows
  app.get("/api/v1/admin/flows", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(flows);
  });

  app.post("/api/v1/admin/flows", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = FlowCreateSchema.parse(req.body);
    const num = body.extensionNumber ?? null;
    if (num) {
      const clash = await db.select().from(flows).where(eq(flows.extensionNumber, num)).limit(1);
      if (clash.length) return reply.code(409).send({ error: `Extension ${num} already used by another flow` });
      const [extClash] = await db.select().from(extensions).where(eq(extensions.number, num)).limit(1);
      if (extClash) return reply.code(409).send({ error: `Extension ${num} is a SIP extension` });
      const [qClash] = await db.select().from(queues).where(eq(queues.number, num)).limit(1);
      if (qClash) return reply.code(409).send({ error: `Extension ${num} is a queue` });
      const [rgClash] = await db.select().from(ringGroups).where(eq(ringGroups.number, num)).limit(1);
      if (rgClash) return reply.code(409).send({ error: `Extension ${num} is a ring group` });
    }
    const [row] = await db
      .insert(flows)
      .values({
        name: body.name,
        extensionNumber: num,
        draftJson: emptyFlow(),
      })
      .returning();
    if (num) await tryReloadAsterisk();
    return row;
  });

  app.patch("/api/v1/admin/flows/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = FlowUpdateSchema.parse(req.body);
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.extensionNumber !== undefined) {
      const num = body.extensionNumber;
      if (num) {
        const clash = await db.select().from(flows).where(eq(flows.extensionNumber, num));
        if (clash.some((f) => f.id !== id)) {
          return reply.code(409).send({ error: `Extension ${num} already used by another flow` });
        }
        const [extClash] = await db.select().from(extensions).where(eq(extensions.number, num)).limit(1);
        if (extClash) return reply.code(409).send({ error: `Extension ${num} is a SIP extension` });
        const [qClash] = await db.select().from(queues).where(eq(queues.number, num)).limit(1);
        if (qClash) return reply.code(409).send({ error: `Extension ${num} is a queue` });
        const [rgClash] = await db.select().from(ringGroups).where(eq(ringGroups.number, num)).limit(1);
        if (rgClash) return reply.code(409).send({ error: `Extension ${num} is a ring group` });
      }
      patch.extensionNumber = num;
    }
    const [row] = await db.update(flows).set(patch).where(eq(flows.id, id)).returning();
    if (!row) return reply.code(404).send({ error: "Not found" });
    if (body.extensionNumber !== undefined) await tryReloadAsterisk();
    return row;
  });

  app.delete("/api/v1/admin/flows/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(flows).where(eq(flows.id, id)).limit(1);
    if (!row) return reply.code(404).send({ error: "Not found" });
    if (await refuseIfReferenced(reply, "flow", id)) return;
    await db.delete(flows).where(eq(flows.id, id));
    if (row.extensionNumber) await tryReloadAsterisk();
    return { ok: true };
  });

  app.get("/api/v1/admin/flows/:id/draft", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(flows).where(eq(flows.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    return row;
  });

  app.put("/api/v1/admin/flows/:id/draft", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const draft = FlowJsonSchema.parse(req.body);
    const [row] = await db
      .update(flows)
      .set({ draftJson: draft, updatedAt: new Date() })
      .where(eq(flows.id, id))
      .returning({ id: flows.id });
    if (!row) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  app.post("/api/v1/admin/flows/:id/validate", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(flows).where(eq(flows.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const errors = await validateStoredFlow(row.draftJson as never, id);
    return { ok: errors.length === 0, errors };
  });

  app.post("/api/v1/admin/flows/:id/publish", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(flows).where(eq(flows.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const errors = await validateStoredFlow(row.draftJson as never, id);
    if (errors.length) return reply.code(400).send({ errors });
    const versions = await db
      .select()
      .from(flowVersions)
      .where(eq(flowVersions.flowId, id))
      .orderBy(desc(flowVersions.version));
    const next = (versions[0]?.version ?? 0) + 1;
    const [ver] = await db
      .insert(flowVersions)
      .values({ flowId: id, version: next, json: row.draftJson })
      .returning();
    await db.update(flows).set({ publishedVersionId: ver.id }).where(eq(flows.id, id));
    await tryReloadAsterisk();
    await writeAudit({
      actor: actor as never,
      action: "flow.publish",
      objectId: id,
      after: { version: next },
    });
    return { version: next, versionId: ver.id };
  });

  app.get("/api/v1/admin/flows/:id/versions", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    return db
      .select()
      .from(flowVersions)
      .where(eq(flowVersions.flowId, id))
      .orderBy(desc(flowVersions.version));
  });

  app.post("/api/v1/admin/flows/:id/rollback", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const body = z.object({ versionId: z.guid() }).parse(req.body);
    const [ver] = await db
      .select()
      .from(flowVersions)
      .where(eq(flowVersions.id, body.versionId));
    // The versions list is scoped to this flow; rollback must not reach into
    // another flow's version chain (cross-flow draft/published contamination).
    if (!ver || ver.flowId !== id) return reply.code(404).send({ error: "Not found" });
    await db
      .update(flows)
      .set({ draftJson: ver.json, publishedVersionId: ver.id, updatedAt: new Date() })
      .where(eq(flows.id, id));
    await writeAudit({
      actor: actor as never,
      action: "flow.rollback",
      objectType: "flow",
      objectId: id,
      after: { version: ver.version, versionId: ver.id },
      ip: req.ip,
    });
    return { ok: true };
  });

  app.post("/api/v1/admin/flows/:id/simulate", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = z
      .object({
        caller: z.string(),
        did: z.string(),
        time: z.string().optional(),
        dtmfSequence: z.array(z.string()).optional(),
        mockApiResponses: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(req.body);
    const [row] = await db.select().from(flows).where(eq(flows.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const steps = await simulateFlow(row.draftJson as never, body);
    return { steps };
  });

  app.post("/api/v1/admin/flows/test-http", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({
        method: z.string().default("GET"),
        url: z.string().url(),
        headers: z.record(z.string(), z.string()).optional(),
        body: z.string().optional(),
        timeoutMs: z.number().max(10000).default(3000),
        authType: z.enum(["none", "bearer", "basic", "header"]).optional(),
        secretId: z.guid().optional(),
        authHeader: z.string().optional(),
      })
      .parse(req.body);
    try {
      let headers: Record<string, string> = { ...(body.headers ?? {}) };
      const authType = body.authType ?? "none";
      if (body.secretId && authType !== "none") {
        const [sec] = await db.select().from(secrets).where(eq(secrets.id, body.secretId)).limit(1);
        if (sec) {
          const token = decrypt(sec.valueEnc);
          if (authType === "bearer") headers = { ...headers, Authorization: `Bearer ${token}` };
          else if (authType === "basic") headers = { ...headers, Authorization: `Basic ${token}` };
          else if (authType === "header") {
            headers = { ...headers, [body.authHeader || "X-Api-Key"]: token };
          }
        }
      }
      const method = body.method.toUpperCase();
      const res = await fetch(body.url, {
        method,
        headers,
        body: method !== "GET" && method !== "HEAD" && body.body ? body.body : undefined,
        signal: AbortSignal.timeout(body.timeoutMs),
      });
      const text = await res.text();
      return { status: res.status, body: text.slice(0, 8000) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  // Prompts / MOH / TTS
  app.get("/api/v1/admin/prompts", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const promptRows = await db.select().from(prompts).orderBy(desc(prompts.createdAt));
    const cacheRows = await db.select().from(ttsCache).orderBy(desc(ttsCache.createdAt));
    const manual = promptRows.map((p) => ({
      source: "prompt" as const,
      id: p.id,
      name: p.name,
      language: p.language,
      ttsText: p.ttsText,
      filePath: p.filePath,
      voice: p.voice,
      createdAt: p.createdAt,
      expiresAt: null as string | null,
    }));
    const cached = cacheRows.map((c) => ({
      source: "cache" as const,
      id: c.id,
      name: c.text.length > 80 ? `${c.text.slice(0, 77)}…` : c.text,
      language: c.language,
      ttsText: c.text,
      filePath: c.filePath,
      voice: c.voice,
      createdAt: c.createdAt,
      expiresAt: c.expiresAt,
    }));
    return [...manual, ...cached];
  });

  app.get("/api/v1/admin/tts/status", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { ttsHealth } = await import("../lib/tts.js");
    return ttsHealth();
  });

  app.post("/api/v1/admin/prompts", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({
        name: lineText(100, 1),
        language: z.enum(["en", "tr"]).default("en"),
        ttsText: freeText(5000).optional(),
        filePath: lineText(1024).optional(),
        /** base64 audio (wav) — written under Asterisk sounds/monosip */
        audioBase64: z.string().optional(),
        /** Generate WAV via TTS from ttsText */
        synthesize: z.boolean().optional(),
        lengthScale: z.number().min(0.7).max(1.6).optional(),
        /** TTS voice/model: female | male (Edge) | ema-lightning (TR). */
        voice: z.string().max(40).optional(),
      })
      .parse(req.body);
    if (body.filePath && !isPromptFilePath(body.filePath)) {
      return reply.code(400).send({ error: "filePath must be inside the prompt sounds directory" });
    }
    // A prompt with nothing to play is a silent step in every flow that uses it.
    if (!body.ttsText?.trim() && !body.audioBase64 && !body.filePath) {
      return reply.code(400).send({ error: "A prompt needs text to speak or an audio file" });
    }
    let filePath = body.filePath ?? null;
    const id = crypto.randomUUID();
    if (body.audioBase64) {
      // Same checks and conversion as a file upload: only audio Asterisk can
      // play is stored under the prompt's name.
      const raw = Buffer.from(body.audioBase64, "base64");
      if (raw.length < 44) return reply.code(400).send({ error: "File too small" });
      const { writePromptWav, isLikelyWav } = await import("../lib/tts.js");
      const { promptAudioToWav } = await import("../lib/moh-audio.js");
      const wav = await promptAudioToWav(raw, isLikelyWav(raw) ? "wav" : "bin").catch((e: Error) => e);
      if (wav instanceof Error) return reply.code(400).send({ error: audioErrorForClient(wav) });
      const written = await writePromptWav(id, wav);
      filePath = written.filePath;
    } else if (body.synthesize && body.ttsText?.trim()) {
      const { synthesizeSpeech, writePromptWav } = await import("../lib/tts.js");
      // Same contract as /prompts/:id/synthesize: an unreachable TTS engine is a
      // 503 the panel can show, not an unhandled 500.
      try {
        const wav = await synthesizeSpeech(
          body.ttsText,
          body.language,
          body.lengthScale ?? 1.05,
          body.voice || "female",
        );
        const written = await writePromptWav(id, wav);
        filePath = written.filePath;
      } catch (e) {
        return reply.code(503).send({ error: (e as Error).message });
      }
    }
    const [row] = await db
      .insert(prompts)
      .values({
        id,
        name: body.name,
        language: body.language,
        ttsText: body.ttsText,
        voice: body.voice ?? null,
        filePath,
      })
      .returning();
    return row;
  });

  app.post("/api/v1/admin/prompts/:id/synthesize", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = z
      .object({
        text: z.string().optional(),
        language: z.enum(["en", "tr"]).optional(),
        lengthScale: z.number().min(0.7).max(1.6).optional(),
        voice: z.string().max(40).optional(),
      })
      .parse(req.body ?? {});
    const [row] = await db.select().from(prompts).where(eq(prompts.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const text = (body.text ?? row.ttsText ?? "").trim();
    if (!text) return reply.code(400).send({ error: "No text to synthesize" });
    const language = (body.language ?? (row.language === "tr" ? "tr" : "en")) as "en" | "tr";
    const voice = body.voice ?? row.voice ?? "female";
    try {
      const { synthesizeSpeech, writePromptWav } = await import("../lib/tts.js");
      const wav = await synthesizeSpeech(text, language, body.lengthScale ?? 1.05, voice);
      const written = await writePromptWav(id, wav);
      await db
        .update(prompts)
        .set({
          filePath: written.filePath,
          ttsText: text,
          language,
          voice,
        })
        .where(eq(prompts.id, id));
      return { ok: true, filePath: written.filePath, media: written.media, language, voice };
    } catch (e) {
      return reply.code(503).send({ error: (e as Error).message });
    }
  });

  function fieldValue(
    fields: Record<string, unknown> | undefined,
    key: string,
  ): string | undefined {
    const raw = fields?.[key];
    if (!raw) return undefined;
    const part = Array.isArray(raw) ? raw[0] : raw;
    if (part && typeof part === "object" && "value" in part) {
      return String((part as { value: unknown }).value);
    }
    if (typeof part === "string") return part;
    return undefined;
  }

  /** Multipart audio upload — create new prompt. */
  app.post("/api/v1/admin/prompts/upload", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const uploaded = await readUpload(req, 25 * 1024 * 1024);
    if (uploaded === "missing") return reply.code(400).send({ error: "audio file required (field: file)" });
    if (uploaded === "too_large") return reply.code(413).send({ error: "File is larger than 25 MB" });
    const { file, buf } = uploaded;
    if (buf.length < 44) return reply.code(400).send({ error: "File too small" });
    const { writePromptWav, extFromUpload, isLikelyWav } = await import("../lib/tts.js");
    const ext = extFromUpload(file.filename, file.mimetype, buf);
    if (ext === "wav" && !isLikelyWav(buf)) {
      return reply.code(400).send({
        error: "Not a valid WAV file. Prefer mono WAV (8–22 kHz) for Asterisk.",
      });
    }
    const fields = file.fields as Record<string, unknown> | undefined;
    const name =
      fieldValue(fields, "name") ||
      file.filename?.replace(/\.[^.]+$/, "") ||
      "Uploaded prompt";
    const language = fieldValue(fields, "language") === "en" ? "en" : "tr";
    const ttsText = fieldValue(fields, "ttsText") ?? null;
    const id = crypto.randomUUID();
    const { promptAudioToWav } = await import("../lib/moh-audio.js");
    const wav = await promptAudioToWav(buf, ext).catch((e: Error) => e);
    if (wav instanceof Error) return reply.code(400).send({ error: audioErrorForClient(wav) });
    const written = await writePromptWav(id, wav);
    const [row] = await db
      .insert(prompts)
      .values({
        id,
        name,
        language,
        ttsText,
        filePath: written.filePath,
      })
      .returning();
    await writeAudit({
      actor: actor as never,
      action: "prompt.upload",
      objectType: "prompt",
      objectId: id,
      ip: req.ip,
    });
    return row;
  });

  app.post("/api/v1/admin/prompts/:id/upload", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [existing] = await db.select().from(prompts).where(eq(prompts.id, id));
    if (!existing) return reply.code(404).send({ error: "Not found" });
    const uploaded = await readUpload(req, 25 * 1024 * 1024);
    if (uploaded === "missing") return reply.code(400).send({ error: "audio file required (field: file)" });
    if (uploaded === "too_large") return reply.code(413).send({ error: "File is larger than 25 MB" });
    const { file, buf } = uploaded;
    if (buf.length < 44) return reply.code(400).send({ error: "File too small" });
    const { writePromptWav, extFromUpload, isLikelyWav } = await import("../lib/tts.js");
    const ext = extFromUpload(file.filename, file.mimetype, buf);
    if (ext === "wav" && !isLikelyWav(buf)) {
      return reply.code(400).send({
        error: "Not a valid WAV file. Prefer mono WAV (8–22 kHz) for Asterisk.",
      });
    }
    const { promptAudioToWav } = await import("../lib/moh-audio.js");
    const wav = await promptAudioToWav(buf, ext).catch((e: Error) => e);
    if (wav instanceof Error) return reply.code(400).send({ error: audioErrorForClient(wav) });
    const written = await writePromptWav(id, wav);
    if (existing.filePath && existing.filePath !== written.filePath) {
      const { unlink } = await import("node:fs/promises");
      await unlink(existing.filePath).catch(() => undefined);
    }
    await db.update(prompts).set({ filePath: written.filePath }).where(eq(prompts.id, id));
    await writeAudit({
      actor: actor as never,
      action: "prompt.upload",
      objectType: "prompt",
      objectId: id,
      ip: req.ip,
    });
    return { ok: true, filePath: written.filePath, media: written.media };
  });

  app.get("/api/v1/admin/prompts/:id/stream", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [promptRow] = await db.select().from(prompts).where(eq(prompts.id, id));
    let filePath = promptRow?.filePath ?? null;
    if (!filePath) {
      const [cacheRow] = await db.select().from(ttsCache).where(eq(ttsCache.id, id));
      filePath = cacheRow?.filePath ?? null;
    }
    if (!filePath) return reply.code(404).send({ error: "No audio" });
    const { existsSync, statSync } = await import("node:fs");
    if (!isPromptFilePath(filePath) || !existsSync(filePath)) {
      return reply.code(404).send({ error: "File missing" });
    }
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "wav";
    reply.header("content-type", ext === "wav" ? "audio/wav" : "application/octet-stream");
    return sendFileWithRange(reply, req.headers.range, filePath, statSync(filePath).size);
  });

  app.delete("/api/v1/admin/prompts/:id", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(prompts).where(eq(prompts.id, id));
    if (row) {
      if (await refuseIfReferenced(reply, "prompt", id)) return;
      if (row.filePath && isPromptFilePath(row.filePath)) {
        const { unlink } = await import("node:fs/promises");
        await unlink(row.filePath).catch(() => undefined);
      }
      await db.delete(prompts).where(eq(prompts.id, id));
      await writeAudit({
        actor: actor as never,
        action: "prompt.delete",
        objectType: "prompt",
        objectId: id,
        ip: req.ip,
      });
      return { ok: true };
    }
    const [cacheRow] = await db.select().from(ttsCache).where(eq(ttsCache.id, id));
    if (!cacheRow) return reply.code(404).send({ error: "Not found" });
    const { unlink } = await import("node:fs/promises");
    await unlink(cacheRow.filePath).catch(() => undefined);
    await db.delete(ttsCache).where(eq(ttsCache.id, id));
    await writeAudit({
      actor: actor as never,
      action: "tts_cache.delete",
      objectType: "tts_cache",
      objectId: id,
      ip: req.ip,
    });
    return { ok: true };
  });

  app.post("/api/v1/internal/queue-callback", async (req, reply) => {
    const { requireInternalSecret } = await import("../lib/internal-auth.js");
    if (!requireInternalSecret(req, reply)) return;
    const body = z
      .object({ queue: z.string(), number: z.string(), place: z.coerce.number().int().optional() })
      .parse(req.body);
    const target = `qcb:${body.queue}`;
    // Dedupe: skip if same number+queue already pending/calling
    const existing = await db.select().from(missedCalls);
    const dup = existing.find(
      (m) =>
        m.number === body.number &&
        m.target === target &&
        (m.status === "pending" || m.status === "calling"),
    );
    if (dup) return reply.send({ ok: true, id: dup.id, deduped: true });
    // Stay pending — job originates when place is due (agents free, queue empty).
    // Place is stored in callbackCallId as `place:N` until dial starts.
    const { encodeCallbackPlace } = await import("../asterisk/flow-logic.js");
    const [row] = await db
      .insert(missedCalls)
      .values({
        number: body.number,
        target,
        status: "pending",
        callbackCallId: encodeCallbackPlace(body.place) ?? undefined,
      })
      .returning();
    console.log(
      `[qcb] queued callback ${body.number} → ${body.queue} place=${body.place ?? "?"}`,
    );
    return reply.send({ ok: true, id: row.id, place: body.place ?? null });
  });

  /** Dialplan peer-to-peer / queue Dial completion → CDR row */
  app.post("/api/v1/internal/cdr", async (req, reply) => {
    const { requireInternalSecret } = await import("../lib/internal-auth.js");
    if (!requireInternalSecret(req, reply)) return;
    const body = z
      .object({
        callId: z.string().min(1).max(64),
        // Caller id text is free-form ("Name" <number>); keep what fits the column.
        caller: z.string().optional().default("").transform((v) => v.slice(0, 64)),
        callee: z.string().optional().default("").transform((v) => v.slice(0, 64)),
        disposition: z.string().optional().default("NOANSWER"),
        billsec: z.coerce.number().int().min(0).optional().default(0),
        duration: z.coerce.number().int().min(0).optional(),
        direction: z.enum(["inbound", "outbound", "internal"]).optional().default("internal"),
        queueNumber: z.string().max(16).optional(),
        trunk: z.string().max(64).optional(),
        extension: z.string().optional(),
        mos: z.union([z.coerce.number(), z.string()]).optional(),
        jitter: z.union([z.coerce.number(), z.string()]).optional(),
        packetLoss: z.union([z.coerce.number(), z.string()]).optional(),
        /** Queue hold (QEHOLDTIME) or ring time; empty when unanswered. */
        wait: z.union([z.number(), z.string()]).optional(),
      })
      .parse(req.body);
    // Map Asterisk DIALSTATUS / QUEUESTATUS → CDR disposition
    const dialMap: Record<string, string> = {
      ANSWER: "ANSWERED",
      ANSWERED: "ANSWERED",
      NOANSWER: "NOANSWER",
      BUSY: "BUSY",
      CANCEL: "NOANSWER",
      CHANUNAVAIL: "FAILED",
      CONGESTION: "FAILED",
      DONTCALL: "FAILED",
      TORTURE: "FAILED",
      INVALIDARGS: "FAILED",
      TIMEOUT: "NOANSWER",
      FULL: "FAILED",
      JOINEMPTY: "FAILED",
      LEAVEEMPTY: "FAILED",
      CONTINUE: "ANSWERED",
    };
    const disposition = dialMap[body.disposition.toUpperCase()] ?? body.disposition.toUpperCase();
    const parseQos = (v: unknown): number | null => {
      if (v === undefined || v === null || v === "") return null;
      const n = typeof v === "number" ? v : Number(String(v).replace(/[^\d.-]/g, ""));
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const qosPatch = {
      mos: parseQos(body.mos),
      jitter: parseQos(body.jitter),
      packetLoss: parseQos(body.packetLoss),
    };
    const waitSec = (() => {
      if (body.wait === undefined || String(body.wait).trim() === "") return null;
      const n = Number(body.wait);
      return Number.isInteger(n) && n >= 0 ? n : null;
    })();
    const applyQos = async () => {
      // The endpoint that carried the call: after a failover not the first one tried.
      await cdrSetTrunk(body.callId, body.trunk);
      if (
        qosPatch.mos == null &&
        qosPatch.jitter == null &&
        qosPatch.packetLoss == null &&
        waitSec == null
      )
        return;
      await db
        .update(cdr)
        .set({
          ...(qosPatch.mos != null ? { mos: qosPatch.mos } : {}),
          ...(qosPatch.jitter != null ? { jitter: qosPatch.jitter } : {}),
          ...(qosPatch.packetLoss != null ? { packetLoss: qosPatch.packetLoss } : {}),
          ...(waitSec != null ? { waitSec } : {}),
        })
        .where(eq(cdr.callId, body.callId));
    };
    /** Digits of an agent interface (PJSIP/101) when they can be an extension number. */
    const extensionDigits = (raw: string | undefined) => {
      const digits = (raw ?? "").replace(/\D/g, "");
      return digits.length <= 16 ? digits : "";
    };
    const { cdrStart, cdrAnswered, cdrEnd } = await import("../lib/cdr.js");
    const existing = await db.select().from(cdr).where(eq(cdr.callId, body.callId)).limit(1);
    if (existing[0]) {
      // Always prefer dialplan durations (redirect left Stasis before talk time)
      if (disposition === "ANSWERED" || body.billsec > 0) await cdrAnswered(body.callId);
      // cdrEnd: first finalize, or enrich billsec=0→N; never rewrite finished billsec>0
      // duration=0 from empty CDR(duration) must not win over billsec / wall-clock.
      await cdrEnd(body.callId, disposition, {
        billsec: body.billsec,
        duration: body.duration && body.duration > 0 ? body.duration : undefined,
      });
      await applyQos();
      if (body.queueNumber) {
        await db
          .update(cdr)
          .set({ queueNumber: body.queueNumber })
          .where(eq(cdr.callId, body.callId));
      }
      // Queue answering agent (MEMBERINTERFACE → extension) for portal call list
      const agentExt = extensionDigits(body.extension);
      if (agentExt) {
        await db
          .update(cdr)
          .set({ extensionNumber: agentExt })
          .where(eq(cdr.callId, body.callId));
      }
      if (disposition === "ANSWERED" && body.callee) {
        try {
          await db
            .update(missedCalls)
            .set({ status: "returned" })
            .where(
              and(eq(missedCalls.number, body.callee), eq(missedCalls.status, "pending")),
            );
        } catch {
          /* ignore */
        }
      }
      return { ok: true, updated: true };
    }
    const agentExtNew = extensionDigits(body.extension);
    // The call is filed under an extension only when the caller is one: a
    // caller id from outside is not an extension number (and may not fit).
    const callerExt = /^\d{1,16}$/.test(body.caller) && (await objectExists("extension", body.caller));
    const started = await cdrStart({
      callId: body.callId,
      direction: body.direction,
      caller: body.caller,
      callee: body.callee,
      extensionNumber: agentExtNew || (callerExt ? body.caller : undefined),
      queueNumber: body.queueNumber,
    });
    // The dialplan must not be told the call was recorded when it was not.
    if (!started) return reply.code(500).send({ error: "CDR could not be stored" });
    if (disposition === "ANSWERED" || body.billsec > 0) await cdrAnswered(body.callId);
    await cdrEnd(body.callId, disposition, {
      billsec: body.billsec,
      duration: body.duration && body.duration > 0 ? body.duration : undefined,
    });
    await applyQos();
    if (agentExtNew) {
      await db
        .update(cdr)
        .set({ extensionNumber: agentExtNew })
        .where(eq(cdr.callId, body.callId));
    }
    // Agent returned a missed call by dialing that number successfully
    if (disposition === "ANSWERED" && body.callee) {
      try {
        await db
          .update(missedCalls)
          .set({ status: "returned" })
          .where(
            and(
              eq(missedCalls.number, body.callee),
              eq(missedCalls.status, "pending"),
            ),
          );
      } catch {
        /* ignore */
      }
    }
    return { ok: true, created: true };
  });

  /** Dialplan MixMonitor hangup → register recording row for panel/portal */
  app.post("/api/v1/internal/recording", async (req, reply) => {
    const { requireInternalSecret } = await import("../lib/internal-auth.js");
    if (!requireInternalSecret(req, reply)) return;
    const body = z
      .object({
        callId: z.string().min(1),
        file: z.string().min(1),
        extension: z.string().optional(),
        duration: z.coerce.number().int().min(0).optional(),
      })
      .parse(req.body);
    const { existsSync, statSync } = await import("node:fs");
    const {
      wavDurationSeconds,
      deleteRecordingFile,
      isKeepableRecording,
    } = await import("../lib/recording-files.js");
    // Asterisk spool and API share the recordings volume (spool ↔ /data/recordings)
    const candidates = [
      body.file,
      body.file.replace("/var/spool/asterisk/recording/", "/data/recordings/"),
      body.file.replace("/data/recordings/", "/var/spool/asterisk/recording/"),
    ];
    const filePath = candidates.find((p) => existsSync(p));
    if (!filePath) {
      console.warn(`[recording] file missing: ${body.file}`);
      return reply.code(400).send({ error: "recording file missing" });
    }
    // This hook deletes short recordings and registers the rest for playback:
    // it must only ever touch files of the recordings volume.
    if (!isPathInside(filePath, recordingRoots())) {
      console.warn(`[recording] refused path outside the recordings directory: ${body.file}`);
      return reply.code(400).send({ error: "recording file is outside the recordings directory" });
    }
    let sizeBytes = 0;
    try {
      sizeBytes = statSync(filePath).size;
    } catch {
      /* ignore */
    }
    // Dialplan stamps ANSWEREDTIME as `duration`. Explicit 0 = never answered
    // (ringback-only MixMonitor). Omitting duration (ARI/tests) trusts the file.
    const billed = body.duration;
    const fromWav = wavDurationSeconds(filePath);
    const duration = Math.max(billed ?? 0, fromWav);
    if (billed === 0 || !isKeepableRecording({ durationSec: duration, sizeBytes })) {
      deleteRecordingFile(filePath);
      const existing = await db
        .select()
        .from(recordings)
        .where(eq(recordings.callId, body.callId))
        .limit(1);
      if (existing[0]) {
        await db.delete(recordings).where(eq(recordings.id, existing[0].id));
        await db
          .update(cdr)
          .set({ recordingId: null })
          .where(eq(cdr.callId, body.callId));
      }
      console.log(
        `[recording] discarded short/unanswered callId=${body.callId} billed=${billed ?? "omit"} dur=${duration} size=${sizeBytes}`,
      );
      return { ok: true, discarded: true, reason: "short_or_unanswered" };
    }
    const apiPath = filePath.includes("/data/recordings/")
      ? filePath
      : filePath.replace("/var/spool/asterisk/recording/", "/data/recordings/");
    const existing = await db
      .select()
      .from(recordings)
      .where(eq(recordings.callId, body.callId))
      .limit(1);
    if (existing[0]) {
      // One call, one recording. A transferred call can produce several files on
      // the same caller channel (IVR snoop, then each extension or queue leg);
      // every one runs until hangup, so the larger file is the one that starts
      // earlier and holds the whole conversation. Never let a later leg replace it.
      const { locatedRecording } = await import("../lib/recording-files.js");
      const prev = existing[0];
      const prevFile = prev.filePath === apiPath ? null : locatedRecording(prev.filePath);
      // A converted .ogg is ~4x smaller than the WAV it came from and belongs to a
      // finished call, so size says nothing there: keep it.
      const prevConverted = prevFile !== null && !/\.wav$/i.test(prevFile.path);
      if (prevFile && (prevConverted || prevFile.size >= sizeBytes)) {
        if (prevFile.path !== filePath) deleteRecordingFile(filePath);
        const keptDur = Math.max(prev.duration ?? 0, wavDurationSeconds(prevFile.path));
        await db
          .update(recordings)
          .set({
            sizeBytes: prevFile.size,
            duration: keptDur,
          })
          .where(eq(recordings.id, prev.id));
        await db
          .update(cdr)
          .set({ recordingId: prev.id })
          .where(eq(cdr.callId, body.callId));
        const { cdrHealFromRecording } = await import("../lib/cdr.js");
        await cdrHealFromRecording(body.callId, keptDur);
        return { ok: true, id: prev.id, kept: true };
      }
      if (prevFile) deleteRecordingFile(prevFile.path);
      await db
        .update(recordings)
        .set({ filePath: apiPath, sizeBytes, duration })
        .where(eq(recordings.id, prev.id));
      await db
        .update(cdr)
        .set({ recordingId: prev.id })
        .where(eq(cdr.callId, body.callId));
      const { cdrHealFromRecording } = await import("../lib/cdr.js");
      await cdrHealFromRecording(body.callId, duration);
      return { ok: true, id: prev.id, updated: true, duration };
    }
    const [row] = await db
      .insert(recordings)
      .values({
        callId: body.callId,
        filePath: apiPath,
        duration,
        sizeBytes,
      })
      .returning();
    if (body.callId) {
      await db
        .update(cdr)
        .set({ recordingId: row.id })
        .where(eq(cdr.callId, body.callId));
      const { cdrHealFromRecording } = await import("../lib/cdr.js");
      await cdrHealFromRecording(body.callId, duration);
    }
    return { ok: true, id: row.id, duration };
  });

  /** Phone *78 / *79 → sync Postgres + AstDB + queue membership reload */
  app.post("/api/v1/internal/dnd", async (req, reply) => {
    const { requireInternalSecret } = await import("../lib/internal-auth.js");
    if (!requireInternalSecret(req, reply)) return;
    const body = z.object({ extension: z.string().min(1), dnd: z.boolean() }).parse(req.body);
    const [ext] = await db
      .select()
      .from(extensions)
      .where(eq(extensions.number, body.extension))
      .limit(1);
    if (!ext) return reply.code(404).send({ error: "extension not found" });
    await db.update(extensions).set({ dnd: body.dnd }).where(eq(extensions.id, ext.id));
    const { syncDndAstDb } = await import("../lib/astdb-dnd.js");
    await syncDndAstDb(ext.number, body.dnd);
    ari.setExtensionState(ext.number, body.dnd ? "dnd" : "idle");
    void tryReloadAsterisk();
    return { ok: true, extension: ext.number, dnd: body.dnd };
  });

  /** Dialplan gate: 1 when this number is blacklisted for the direction, else 0. */
  app.post("/api/v1/internal/blacklist", async (req, reply) => {
    const { requireInternalSecret } = await import("../lib/internal-auth.js");
    if (!requireInternalSecret(req, reply)) return;
    const body = z
      .object({
        number: z.string().optional().default(""),
        direction: z.enum(["inbound", "outbound"]),
      })
      .parse(req.body);
    const { isBlacklisted } = await import("../asterisk/routing.js");
    const blocked = body.number ? await isBlacklisted(body.number, body.direction) : false;
    return reply.type("text/plain; charset=utf-8").send(blocked ? "1" : "0");
  });

  /** Dialplan NOANSWER → missed + optional SMTP */
  app.post("/api/v1/internal/missed", async (req, reply) => {
    const { requireInternalSecret } = await import("../lib/internal-auth.js");
    if (!requireInternalSecret(req, reply)) return;
    const body = z.object({ caller: z.string(), target: z.string() }).parse(req.body);
    const [row] = await db
      .insert(missedCalls)
      .values({
        number: body.caller,
        target: body.target,
        status: "pending",
      })
      .returning();
    void dispatchWebhooks("call.missed", { caller: body.caller, target: body.target });
    const { emitPortalEvent } = await import("../lib/live-events.js");
    emitPortalEvent("missed.new", {
      id: row.id,
      caller: body.caller,
      target: body.target,
    });
    try {
      const [srow] = await db.select().from(settings).limit(1);
      const s = SettingsSchema.parse(srow?.data ?? {});
      if (s.smtpHost && s.smtpTo) {
        const { sendSmtpMail } = await import("../lib/smtp.js");
        await sendSmtpMail(
          {
            host: s.smtpHost,
            port: s.smtpPort,
            user: s.smtpUser,
            password: s.smtpPassword,
            from: s.emailFrom,
            to: s.smtpTo,
          },
          `MonoSIP missed call from ${body.caller}`,
          `Missed call\nCaller: ${body.caller}\nTarget: ${body.target}\nAt: ${new Date().toISOString()}`,
        );
      }
    } catch (e) {
      console.warn("[missed] email failed", (e as Error).message);
    }
    return reply.send({ ok: true, id: row.id });
  });

  /** Dialplan Record() → portal voicemail inbox */
  app.post("/api/v1/internal/voicemail", async (req, reply) => {
    const { requireInternalSecret } = await import("../lib/internal-auth.js");
    if (!requireInternalSecret(req, reply)) return;
    const body = z
      .object({
        extension: z.string(),
        caller: z.string().optional(),
        file: z.string(),
      })
      .parse(req.body);
    const [ext] = await db
      .select()
      .from(extensions)
      .where(eq(extensions.number, body.extension))
      .limit(1);
    if (!ext) return reply.code(404).send({ error: "extension not found" });
    const { existsSync, statSync } = await import("node:fs");
    let ready = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (existsSync(body.file)) {
        try {
          if (statSync(body.file).size >= 44) {
            ready = true;
            break;
          }
        } catch {
          /* still closing */
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!ready) return reply.code(400).send({ error: "recording file missing" });
    // The inbox streams and deletes this file later: only mailbox recordings qualify.
    if (!isPathInside(body.file, await voicemailRoots())) {
      return reply.code(400).send({ error: "recording file is outside the voicemail directory" });
    }
    const { voicemails } = await import("../db/schema.js");
    const { existingVoicemail, resolveVoicemailCaller, usableCaller } = await import("../lib/voicemail-inbox.js");
    const caller = await resolveVoicemailCaller(body.file, body.caller);
    const prior = await existingVoicemail(ext.id, body.file);
    if (prior) {
      if (caller && !usableCaller(prior.caller)) {
        await db.update(voicemails).set({ caller }).where(eq(voicemails.id, prior.id));
      }
      return { ok: true, id: prior.id };
    }
    const [row] = await db
      .insert(voicemails)
      .values({
        extensionId: ext.id,
        caller,
        filePath: body.file,
        read: false,
      })
      .returning();
    if (ext.email) {
      try {
        const [srow] = await db.select().from(settings).where(eq(settings.id, 1));
        const s = SettingsSchema.parse(srow?.data ?? {});
        if (s.smtpHost) {
          const { sendSmtpMail } = await import("../lib/smtp.js");
          const fname = body.file.split("/").pop() ?? "voicemail.wav";
          await sendSmtpMail(
            {
              host: s.smtpHost,
              port: s.smtpPort,
              user: s.smtpUser,
              password: s.smtpPassword,
              from: s.emailFrom,
              to: ext.email,
            },
            `MonoSIP voicemail for ${ext.number}`,
            `New voicemail\nFrom: ${caller ?? "unknown"}\nExt: ${ext.number}\nAt: ${new Date().toISOString()}`,
            [{ filename: fname, contentType: "audio/wav", path: body.file }],
          );
        }
      } catch (e) {
        console.warn("[vm] email failed", (e as Error).message);
      }
    }
    const { emitPortalEvent } = await import("../lib/live-events.js");
    emitPortalEvent("voicemail.new", {
      id: row.id,
      extension: ext.number,
      caller: caller ?? "unknown",
    });
    return { ok: true, id: row.id };
  });

  app.get("/api/v1/admin/moh", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const rows = await db.select().from(mohClasses);
    // Reconcile DB file list with disk (legacy rows may list .mp3 after convert to .wav)
    const { mohClassDir } = await import("../lib/moh-audio.js");
    const { existsSync, readdirSync } = await import("node:fs");
    const out = [];
    for (const row of rows) {
      const dir = mohClassDir(row.name);
      let files = Array.isArray(row.files) ? [...(row.files as string[])] : [];
      if (existsSync(dir)) {
        const onDisk = readdirSync(dir).filter((f) => !f.startsWith(".") && /\.(wav|mp3|ogg)$/i.test(f));
        const healed = files
          .map((f) => {
            if (onDisk.includes(f)) return f;
            const wav = f.replace(/\.[^.]+$/, ".wav");
            return onDisk.includes(wav) ? wav : null;
          })
          .filter((f): f is string => !!f);
        for (const f of onDisk) {
          if (!healed.includes(f)) healed.push(f);
        }
        if (JSON.stringify(healed) !== JSON.stringify(files)) {
          files = healed;
          await db.update(mohClasses).set({ files }).where(eq(mohClasses.id, row.id));
        }
      }
      out.push({ ...row, files });
    }
    return out;
  });

  app.post("/api/v1/admin/moh", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({ name: MohClassNameSchema, files: z.array(MohFileName).max(500).default([]) })
      .parse(req.body);
    // Class names are Asterisk section names ([name]) and directory names: one per name.
    const key = body.name.toLowerCase();
    if (key === "default") return reply.code(409).send({ error: "“default” is the built-in hold music class" });
    const { mohClassDir } = await import("../lib/moh-audio.js");
    const existing = await db.select({ name: mohClasses.name }).from(mohClasses);
    // Two classes must never share a name, a directory or an Asterisk section:
    // each would list, play and delete the other's files. All three compare
    // without case (file systems and Asterisk's class lookup ignore it).
    const dir = mohClassDir(body.name).toLowerCase();
    const section = mohSectionName(body.name).toLowerCase();
    const taken = existing.find(
      (m) =>
        m.name.trim().toLowerCase() === key ||
        mohClassDir(m.name).toLowerCase() === dir ||
        mohSectionName(m.name).toLowerCase() === section,
    );
    if (taken) {
      return reply.code(409).send({ error: `A hold music class named “${taken.name}” already exists` });
    }
    const [row] = await db.insert(mohClasses).values(body).returning();
    await tryReloadAsterisk();
    return row;
  });

  app.delete("/api/v1/admin/moh/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(mohClasses).where(eq(mohClasses.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    // Refuse while something still plays it
    if (await refuseIfReferenced(reply, "moh", id)) return;
    await db.delete(mohClasses).where(eq(mohClasses.id, id));
    // Files live in a directory per *name*; keep it if another class still has that name.
    const sameName = (await db.select({ name: mohClasses.name }).from(mohClasses)).some(
      (m) => m.name.trim().toLowerCase() === row.name.trim().toLowerCase(),
    );
    const { mohClassDir } = await import("../lib/moh-audio.js");
    if (!sameName && isMohClassDir(mohClassDir(row.name))) {
      const { rm } = await import("node:fs/promises");
      await rm(mohClassDir(row.name), { recursive: true, force: true }).catch(() => undefined);
    }
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.post("/api/v1/admin/moh/:id/upload", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(mohClasses).where(eq(mohClasses.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const uploaded = await readUpload(req, 40 * 1024 * 1024);
    if (uploaded === "missing") return reply.code(400).send({ error: "file required" });
    if (uploaded === "too_large") return reply.code(413).send({ error: "File is larger than 40 MB" });
    const { file, buf } = uploaded;
    if (buf.length < 64) return reply.code(400).send({ error: "File too small" });
    try {
      const { writeMohAudioFile } = await import("../lib/moh-audio.js");
      const written = await writeMohAudioFile(row.name, file.filename || "moh.wav", buf);
      const files = Array.isArray(row.files) ? [...(row.files as string[])] : [];
      // Drop prior non-wav twin of same basename if present
      const base = written.file.replace(/\.wav$/i, "");
      const cleaned = files.filter((f) => f !== written.file && !f.startsWith(`${base}.`));
      cleaned.push(written.file);
      await db.update(mohClasses).set({ files: cleaned }).where(eq(mohClasses.id, id));
      await tryReloadAsterisk();
      return {
        ok: true,
        file: written.file,
        files: cleaned,
        converted: written.converted,
      };
    } catch (e) {
      return reply.code(400).send({ error: audioErrorForClient(e) });
    }
  });

  /** Preview MOH file in browser (credentials cookie). */
  app.get("/api/v1/admin/moh/:id/files/:filename/stream", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id, filename } = req.params as { id: string; filename: string };
    // Params arrive decoded already; a second decode throws on a literal "%".
    const decoded = (() => {
      try {
        return decodeURIComponent(filename);
      } catch {
        return filename;
      }
    })();
    const safe = decoded.replace(/[/\\]/g, "");
    // "." / ".." would name the class directory or its parent, not a track.
    if (!safe || /^\.+$/.test(safe)) return reply.code(400).send({ error: "Invalid filename" });
    const [row] = await db.select().from(mohClasses).where(eq(mohClasses.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const { mohClassDir } = await import("../lib/moh-audio.js");
    const { existsSync, readdirSync, statSync } = await import("node:fs");
    const path = await import("node:path");
    const dir = mohClassDir(row.name);
    // Prefer exact name; fall back to converted .wav (uploads always store 8 kHz WAV)
    const candidates = [
      path.join(dir, safe),
      path.join(dir, safe.replace(/\.[^.]+$/, ".wav")),
    ];
    let filePath = candidates.find((p) => existsSync(p));
    if (!filePath && existsSync(dir)) {
      // Legacy DB row may list .mp3 while only basename.wav exists
      const base = safe.replace(/\.[^.]+$/, "").toLowerCase();
      const hit = readdirSync(dir).find(
        (f) => f.toLowerCase() === `${base}.wav` || f.toLowerCase() === safe.toLowerCase(),
      );
      if (hit) filePath = path.join(dir, hit);
    }
    if (!filePath) return reply.code(404).send({ error: "File missing — re-upload the MOH track" });
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "wav";
    const ctype =
      ext === "wav"
        ? "audio/wav"
        : ext === "mp3"
          ? "audio/mpeg"
          : ext === "ogg"
            ? "audio/ogg"
            : "application/octet-stream";
    reply.header("content-type", ctype);
    reply.header("cache-control", "private, max-age=60");
    return sendFileWithRange(reply, req.headers.range, filePath, statSync(filePath).size);
  });

  app.delete("/api/v1/admin/moh/:id/files/:filename", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id, filename } = req.params as { id: string; filename: string };
    const safe = filename.replace(/[/\\]/g, "");
    const [row] = await db.select().from(mohClasses).where(eq(mohClasses.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const { mohClassDir } = await import("../lib/moh-audio.js");
    const { unlink } = await import("node:fs/promises");
    const path = await import("node:path");
    const filePath = path.join(mohClassDir(row.name), safe);
    const listed = row.files as string[];
    const removed = await unlink(filePath).then(
      () => true,
      () => false,
    );
    // Neither on disk nor in the class: there was nothing to delete.
    if (!removed && !listed.includes(safe)) return reply.code(404).send({ error: "Not found" });
    const files = listed.filter((f) => f !== safe);
    await db.update(mohClasses).set({ files }).where(eq(mohClasses.id, id));
    await tryReloadAsterisk();
    return { ok: true, files };
  });

  // CDR / recordings / missed
  type CdrFilterQuery = {
    from?: string;
    to?: string;
    caller?: string;
    disposition?: string;
    direction?: string;
    number?: string;
  };
  /** Rows per query of the CSV export. */
  const CDR_EXPORT_BATCH = 2000;

  /** The call-log filters, shared by the list and its CSV export. */
  function cdrFilter(q: CdrFilterQuery) {
    const clauses = [];
    if (q.from) clauses.push(gte(cdr.startedAt, new Date(q.from)));
    if (q.to) clauses.push(lte(cdr.startedAt, new Date(q.to)));
    if (q.caller) clauses.push(like(cdr.caller, `%${q.caller}%`));
    const num = numberSearch(q.number);
    if (num) clauses.push(or(like(cdr.caller, `%${num}%`), like(cdr.callee, `%${num}%`))!);
    if (q.disposition) clauses.push(eq(cdr.disposition, q.disposition));
    if (q.direction) clauses.push(eq(cdr.direction, q.direction));
    return clauses.length ? and(...clauses) : undefined;
  }

  app.get("/api/v1/admin/cdr", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const q = req.query as {
      from?: string;
      to?: string;
      caller?: string;
      disposition?: string;
      direction?: string;
      limit?: string;
      number?: string;
      page?: string;
      pageSize?: string;
    };
    const where = cdrFilter(q);
    const paged = pageParams(q);
    // A non-numeric or non-positive ?limit falls back to the default instead of LIMIT NaN.
    const lim = paged ? paged.pageSize : Math.min(Math.max(1, Math.floor(Number(q.limit)) || 500), 2000);
    const rows = await db
      .select()
      .from(cdr)
      .where(where)
      .orderBy(desc(cdr.startedAt))
      .limit(lim)
      .offset(paged?.offset ?? 0);
    const withRec = async () => {
      if (!rows.length) return rows;
      const recs = await db
        .select({ id: recordings.id, callId: recordings.callId })
        .from(recordings)
        .where(inArray(recordings.callId, rows.map((r) => r.callId)));
      const byCall = new Map(recs.map((r) => [r.callId, r.id]));
      return rows.map((r) => ({ ...r, recordingId: byCall.get(r.callId) ?? null }));
    };
    if (!paged) return withRec();
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(cdr).where(where);
    return { items: await withRec(), total: n, page: paged.page, pageSize: paged.pageSize };
  });

  /**
   * The call log as CSV, one query per batch: a year of calls is hundreds of
   * thousands of rows, which must neither be cut short nor held in memory.
   * Each batch starts after the last row of the one before (newest first, id
   * as the tie-break), so the cost per batch does not grow with the offset.
   */
  async function* cdrExportCsv(where: SQL | undefined): AsyncGenerator<string> {
    yield "callId,startedAt,direction,caller,callee,disposition,duration,billsec,dnd\n";
    let after: SQL | undefined;
    let lead = "";
    for (;;) {
      const rows = await db
        .select({
          ...getTableColumns(cdr),
          // A JS Date keeps milliseconds; the column keeps microseconds. The
          // next batch must start from the exact stored value.
          cursor: sql<string>`${cdr.startedAt}::text`,
        })
        .from(cdr)
        .where(and(where, after))
        .orderBy(desc(cdr.startedAt), desc(cdr.id))
        .limit(CDR_EXPORT_BATCH);
      if (!rows.length) return;
      yield lead +
        rows
          .map((r) =>
            [
              r.callId,
              r.startedAt.toISOString(),
              r.direction,
              r.caller,
              r.callee,
              r.disposition,
              r.duration,
              r.billsec,
              r.dndFlag ? 1 : 0,
            ]
              .map(csvCell)
              .join(","),
          )
          .join("\n");
      if (rows.length < CDR_EXPORT_BATCH) return;
      lead = "\n";
      const last = rows[rows.length - 1];
      after = sql`(${cdr.startedAt}, ${cdr.id}) < (${last.cursor}::timestamptz, ${last.id}::uuid)`;
    }
  }

  app.get("/api/v1/admin/cdr/export", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    reply.header("content-type", "text/csv");
    reply.header("content-disposition", 'attachment; filename="cdr.csv"');
    // The export holds what the list shows for the same filters, all of it.
    return reply.send(Readable.from(cdrExportCsv(cdrFilter(req.query as CdrFilterQuery))));
  });

  app.get("/api/v1/admin/cdr/:id/timeline", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(cdr).where(eq(cdr.id, id)).limit(1);
    if (!row) return reply.code(404).send({ error: "Not found" });
    const events = await db
      .select()
      .from(callEvents)
      .where(eq(callEvents.callId, row.callId))
      .orderBy(callEvents.at);
    return { cdr: row, events };
  });

  app.get("/api/v1/admin/recordings", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const q = req.query as {
      from?: string;
      to?: string;
      number?: string;
      page?: string;
      pageSize?: string;
    };
    // Hide sub-minimum clips the same way purge/register do (ringback noise, etc.).
    const { MIN_KEEP_RECORDING_SECONDS } = await import("../lib/recording-files.js");
    const clauses = [gte(recordings.duration, MIN_KEEP_RECORDING_SECONDS)];
    if (q.from) clauses.push(gte(recordings.createdAt, new Date(q.from)));
    if (q.to) clauses.push(lte(recordings.createdAt, new Date(q.to)));
    const num = numberSearch(q.number);
    if (num) {
      // A transferred call has several CDR rows; match the number on any of them.
      clauses.push(
        inArray(
          recordings.callId,
          db
            .select({ callId: cdr.callId })
            .from(cdr)
            .where(or(like(cdr.caller, `%${num}%`), like(cdr.callee, `%${num}%`))),
        ),
      );
    }
    const where = and(...clauses);
    const paged = pageParams(q);
    const rows = await db
      .select()
      .from(recordings)
      .where(where)
      .orderBy(desc(recordings.createdAt))
      .limit(paged ? paged.pageSize : 200)
      .offset(paged?.offset ?? 0);
    const total = paged
      ? (await db.select({ n: sql<number>`count(*)::int` }).from(recordings).where(where))[0].n
      : 0;
    const reply_ = (items: unknown[]) =>
      paged ? { items, total, page: paged.page, pageSize: paged.pageSize } : items;
    if (!rows.length) return reply_(rows);
    const parties = await db
      .select({
        callId: cdr.callId,
        caller: cdr.caller,
        callee: cdr.callee,
      })
      .from(cdr)
      .where(inArray(cdr.callId, rows.map((r) => r.callId)))
      .orderBy(desc(cdr.startedAt));
    const byCall = new Map<string, { caller: string | null; callee: string | null }>();
    for (const party of parties) {
      if (!byCall.has(party.callId)) {
        byCall.set(party.callId, { caller: party.caller, callee: party.callee });
      }
    }
    return reply_(
      rows.map((r) => {
        const party = byCall.get(r.callId);
        return { ...r, caller: party?.caller ?? null, callee: party?.callee ?? null };
      }),
    );
  });

  /** One recording with its call parties (player opened from the call log). */
  app.get("/api/v1/admin/recordings/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    if (!z.guid().safeParse(id).success) return reply.code(404).send({ error: "Not found" });
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, id));
    if (!rec) return reply.code(404).send({ error: "Not found" });
    const [party] = await db
      .select({ caller: cdr.caller, callee: cdr.callee })
      .from(cdr)
      .where(eq(cdr.callId, rec.callId))
      .orderBy(desc(cdr.startedAt))
      .limit(1);
    return { ...rec, caller: party?.caller ?? null, callee: party?.callee ?? null };
  });

  app.get("/api/v1/admin/recordings/:id/stream", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    if (!z.guid().safeParse(id).success) return reply.code(404).send({ error: "Not found" });
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, id));
    if (!rec) return reply.code(404).send({ error: "Not found" });
    const { existsSync, statSync } = await import("node:fs");
    if (!existsSync(rec.filePath)) return reply.code(404).send({ error: "File missing" });
    const st = statSync(rec.filePath);
    if (st.size < 128) return reply.code(404).send({ error: "Recording file is empty" });
    await db.insert(recordingAccessLog).values({
      recordingId: id,
      actorType: "admin",
      actorId: (actor as { id: string }).id,
      action: "stream",
    });
    {
      const { audioContentType } = await import("../lib/audio-mime.js");
      reply.header("content-type", audioContentType(rec.filePath));
    }
    reply.header("cache-control", "private, max-age=60");
    return sendFileWithRange(reply, req.headers.range, rec.filePath, st.size);
  });

  app.get("/api/v1/admin/recordings/:id/download", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    if (!z.guid().safeParse(id).success) return reply.code(404).send({ error: "Not found" });
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, id));
    if (!rec) return reply.code(404).send({ error: "Not found" });
    const { existsSync, statSync } = await import("node:fs");
    if (!existsSync(rec.filePath)) return reply.code(404).send({ error: "File missing" });
    await db.insert(recordingAccessLog).values({
      recordingId: id,
      actorType: "admin",
      actorId: (actor as { id: string }).id,
      action: "download",
    });
    {
      const { audioContentType, audioFilename } = await import("../lib/audio-mime.js");
      reply.header("content-type", audioContentType(rec.filePath));
      reply.header("content-disposition", `attachment; filename="${audioFilename(id, rec.filePath)}"`);
    }
    return sendFileWithRange(reply, req.headers.range, rec.filePath, statSync(rec.filePath).size);
  });

  app.get("/api/v1/admin/recordings/:id/access-log", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    return db
      .select()
      .from(recordingAccessLog)
      .where(eq(recordingAccessLog.recordingId, id))
      .orderBy(desc(recordingAccessLog.at));
  });

  app.get("/api/v1/admin/missed-calls", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(missedCalls).orderBy(desc(missedCalls.at)).limit(200);
  });

  app.patch("/api/v1/admin/missed-calls/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = z.object({ status: z.enum(["pending", "returned", "ignored"]) }).parse(req.body);
    const [row] = await db
      .update(missedCalls)
      .set({ status: body.status })
      .where(eq(missedCalls.id, id))
      .returning({ id: missedCalls.id });
    if (!row) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  // Live
  app.get("/api/v1/admin/live/calls", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const qs = await db.select().from(queues);
    const members = await db.select().from(queueMembers);
    const { fetchQueueWaiting } = await import("../lib/ami.js");
    const queueSummary = await Promise.all(
      qs.map(async (q) => ({
        number: q.number,
        name: q.name,
        members: members.filter((m) => m.queueId === q.id).length,
        paused: members.filter((m) => m.queueId === q.id && m.paused).length,
        waiting: await fetchQueueWaiting(q.number),
      })),
    );
    const trunkRows = await db.select().from(trunks);
    const { fetchTrunkEndpointStatus } = await import("../lib/ami.js");
    const trunkSummary = await Promise.all(
      trunkRows.map(async (t) => {
        const endpoint = `trunk_${t.id.slice(0, 8)}`;
        let state = "unknown";
        try {
          const live = await fetchTrunkEndpointStatus(endpoint);
          state = live?.status ?? "unknown";
        } catch {
          state = "error";
        }
        return { id: t.id, name: t.name, host: t.host, endpoint, state: String(state) };
      }),
    );
    return {
      asteriskConnected: ari.connected,
      calls: [...ari.calls.values()],
      extensions: await (async () => {
        const rows = await db
          .select({ number: extensions.number, name: extensions.name, dnd: extensions.dnd })
          .from(extensions)
          .orderBy(extensions.number);
        const { extensionPresence } = await import("../lib/presence.js");
        const presence = await extensionPresence(rows);
        return rows.map((r) => ({ number: r.number, name: r.name, dnd: r.dnd, state: presence.get(r.number) ?? "offline" }));
      })(),
      queues: queueSummary,
      trunks: trunkSummary,
    };
  });

  app.get("/api/v1/admin/schedules/:id/status", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    // "closed" is an answer about a schedule, not about one that is not there.
    if (!(await objectExists("schedule", id))) return reply.code(404).send({ error: "Not found" });
    const { evaluateScheduleStatus } = await import("../asterisk/routing.js");
    const status = await evaluateScheduleStatus(id);
    return { status, at: new Date().toISOString() };
  });

  function cdrRangeWhere(q: { from?: string; to?: string }) {
    const clauses = [];
    if (q.from) clauses.push(gte(cdr.startedAt, new Date(q.from)));
    if (q.to) clauses.push(lte(cdr.startedAt, new Date(q.to)));
    return clauses.length ? and(...clauses) : undefined;
  }

  app.get("/api/v1/admin/reports/quality", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const where = cdrRangeWhere(req.query as { from?: string; to?: string });
    const rows = await db
      .select({
        total: sql<number>`count(*)::int`,
        avgMos: sql<number>`coalesce(avg(${cdr.mos}),0)`,
        avgJitter: sql<number>`coalesce(avg(${cdr.jitter}),0)`,
        avgLoss: sql<number>`coalesce(avg(${cdr.packetLoss}),0)`,
      })
      .from(cdr)
      .where(where);
    return rows[0] ?? { total: 0, avgMos: 0, avgJitter: 0, avgLoss: 0 };
  });

  /** False only when Asterisk answers that it has no such channel. */
  async function liveChannelKnown(channelId: string): Promise<boolean> {
    const basic = Buffer.from(`${config.asterisk.ariUser}:${config.asterisk.ariPassword}`).toString("base64");
    try {
      const res = await fetch(`${config.asterisk.ariUrl}/ari/channels/${encodeURIComponent(channelId)}`, {
        headers: { Authorization: `Basic ${basic}` },
        signal: AbortSignal.timeout(3000),
      });
      return res.status !== 404;
    } catch {
      // Asterisk unreachable: let the hangup itself report that.
      return true;
    }
  }

  app.post("/api/v1/admin/live/calls/:id/hangup", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    if (!(await liveChannelKnown(id))) return reply.code(404).send({ error: "Not found" });
    await ari.hangup(id);
    // Also clear any snoop children left from failed spy
    void ari.hangupOrphanSnoops();
    return { ok: true };
  });

  app.post("/api/v1/admin/live/cleanup", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const snoops = await ari.hangupOrphanSnoops();
    return { ok: true, hungupSnoops: snoops };
  });

  app.post("/api/v1/admin/live/calls/:id/spy", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const body = z
      .object({
        mode: z.enum(["listen", "whisper", "barge"]),
        listenerExtension: z.string().min(2).max(16),
      })
      .parse(req.body);
    const mode =
      body.mode === "whisper" ? "whisper" : body.mode === "barge" ? "barge" : "spy";
    try {
      await ari.chanspy({
        spyChannelId: id,
        listenerEndpoint: await ari.originateEndpointForExtension(body.listenerExtension),
        mode,
      });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    await writeAudit({
      actor: actor as never,
      action: `live.spy.${body.mode}`,
      objectId: id,
      ip: req.ip,
    });
    return { ok: true };
  });

  // Reports
  const SLA_SECONDS = 20;
  const waitExpr = sql`coalesce(${cdr.waitSec}, ${cdr.duration} - ${cdr.billsec}, 0)`;
  app.get("/api/v1/admin/reports/summary", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const where = cdrRangeWhere(req.query as { from?: string; to?: string });
    const [stats] = await db
      .select({
        total: sql<number>`count(*)::int`,
        answered: sql<number>`count(*) filter (where ${cdr.disposition} = 'ANSWERED')::int`,
        missed: sql<number>`count(*) filter (where ${cdr.disposition} != 'ANSWERED')::int`,
        abandoned: sql<number>`count(*) filter (where ${cdr.disposition} in ('NOANSWER','BUSY','CANCEL') and ${cdr.queueNumber} is not null)::int`,
        avgDuration: sql<number>`coalesce(avg(${cdr.billsec}),0)::int`,
        // SLA: answered within 20s of queue entry / ringing (wait_sec from QEHOLDTIME or
        // ring time). Rows from before wait_sec existed fall back to duration − billsec.
        slaAnswered: sql<number>`count(*) filter (where ${cdr.disposition} = 'ANSWERED' and ${waitExpr} <= ${SLA_SECONDS})::int`,
      })
      .from(cdr)
      .where(where);
    const total = stats?.total ?? 0;
    const answered = stats?.answered ?? 0;
    const slaPct = answered > 0 ? Math.round(((stats?.slaAnswered ?? 0) / answered) * 100) : 0;
    return {
      ...stats,
      slaPercent: slaPct,
      abandonRate: total > 0 ? Math.round(((stats?.abandoned ?? 0) / total) * 100) : 0,
    };
  });

  app.get("/api/v1/admin/reports/queues", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const where = cdrRangeWhere(req.query as { from?: string; to?: string });
    return db
      .select({
        queue: cdr.queueNumber,
        total: sql<number>`count(*)::int`,
        answered: sql<number>`count(*) filter (where ${cdr.disposition} = 'ANSWERED')::int`,
        abandoned: sql<number>`count(*) filter (where ${cdr.disposition} != 'ANSWERED')::int`,
        avgWait: sql<number>`coalesce(avg(${waitExpr}) filter (where ${cdr.disposition} = 'ANSWERED'),0)::int`,
      })
      .from(cdr)
      // Calls that never entered a queue are not a queue of their own.
      .where(and(where, isNotNull(cdr.queueNumber)))
      .groupBy(cdr.queueNumber);
  });

  app.get("/api/v1/admin/reports/extensions", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const where = cdrRangeWhere(req.query as { from?: string; to?: string });
    return db
      .select({
        extension: cdr.extensionNumber,
        total: sql<number>`count(*)::int`,
        talk: sql<number>`coalesce(sum(${cdr.billsec}),0)::int`,
      })
      .from(cdr)
      .where(where)
      .groupBy(cdr.extensionNumber);
  });

  app.get("/api/v1/admin/reports/ivr", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const q = req.query as { from?: string; to?: string };
    // The period is part of the query: limiting first returned the newest 500
    // events of all time and then dropped those outside the period.
    const inPeriod = (type: string) =>
      and(
        eq(callEvents.type, type),
        ...(q.from ? [gte(callEvents.at, new Date(q.from))] : []),
        ...(q.to ? [lte(callEvents.at, new Date(q.to))] : []),
      );
    const filtered = await db
      .select()
      .from(callEvents)
      .where(inPeriod("ivr.dtmf"))
      .orderBy(desc(callEvents.at))
      .limit(500);
    const counts: Record<string, number> = {};
    for (const e of filtered) {
      const digit = String((e.data as { digit?: string })?.digit ?? "?");
      counts[digit] = (counts[digit] ?? 0) + 1;
    }
    const exits = await db
      .select()
      .from(callEvents)
      .where(inPeriod("flow.exit"))
      .orderBy(desc(callEvents.at))
      .limit(500);
    const hangups: Record<string, number> = {};
    for (const e of exits) {
      const d = e.data as { nodeId?: string; reason?: string; nodeType?: string };
      const key = d.nodeType
        ? `${d.nodeType}:${d.nodeId ?? "?"}`
        : d.nodeId
          ? `node:${d.nodeId}`
          : d.reason ?? "hangup";
      hangups[key] = (hangups[key] ?? 0) + 1;
    }
    return {
      items: Object.entries(counts).map(([digit, count]) => ({ digit, count })),
      hangups: Object.entries(hangups).map(([where, count]) => ({ where, count })),
      recent: filtered.slice(0, 50),
    };
  });

  // Settings / webhooks / api keys / audit
  /** PBX time zone, current time and the last NTP drift measurement. */
  app.get("/api/v1/admin/time", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { systemTimezone, utcOffsetLabel, lastClockCheck, MAX_DRIFT_MS } = await import(
      "../lib/system-time.js"
    );
    const tz = systemTimezone();
    return {
      timezone: tz,
      utcOffset: utcOffsetLabel(tz),
      now: new Date().toISOString(),
      maxDriftMs: MAX_DRIFT_MS,
      clock: lastClockCheck(),
    };
  });

  /** Measure clock drift now (Settings → Time → Check). */
  app.post("/api/v1/admin/time/check", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({ servers: z.array(z.string().trim().min(1).max(253)).max(6).optional() })
      .parse(req.body ?? {});
    const { checkClock } = await import("../lib/system-time.js");
    return checkClock(body.servers);
  });

  app.get("/api/v1/admin/settings", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const [row] = await db.select().from(settings).where(eq(settings.id, 1));
    return row?.data ?? SettingsSchema.parse({});
  });

  app.patch("/api/v1/admin/settings", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const body = onlyGiven(SettingsSchema.partial().parse(req.body), req.body);
    // Normalize blank hostname/email to null
    if (body.hostname !== undefined) {
      body.hostname = body.hostname?.trim() ? body.hostname.trim().toLowerCase() : null;
    }
    if (body.sslEmail !== undefined) {
      body.sslEmail = body.sslEmail?.trim() ? body.sslEmail.trim() : null;
    }
    if (body.stunServers !== undefined) {
      const { normalizeStunServerList } = await import("../lib/stun-discover.js");
      body.stunServers = normalizeStunServerList(body.stunServers);
    }
    const [row] = await db.select().from(settings).where(eq(settings.id, 1));
    const next = SettingsSchema.parse({ ...(row?.data as object), ...body });
    if (row) await db.update(settings).set({ data: next }).where(eq(settings.id, 1));
    else await db.insert(settings).values({ id: 1, data: next });
    const audited: Record<string, unknown> = { ...body };
    for (const key of SECRET_SETTINGS) {
      if (audited[key]) audited[key] = "(changed)";
    }
    await writeAudit({
      actor: actor as never,
      action: "settings.update",
      after: audited,
      ip: req.ip,
    });
    if (body.stunEnabled !== undefined || body.stunServers !== undefined) {
      const { clearExternalIpCache } = await import("../lib/external-ip.js");
      clearExternalIpCache();
    }
    if (body.timezone !== undefined) {
      // One zone for the whole PBX: schedules follow it too.
      const { applyTimezone, writeAsteriskTimezoneFile } = await import("../lib/system-time.js");
      const tz = applyTimezone(next.timezone);
      await db.update(schedules).set({ timezone: tz });
      await writeAsteriskTimezoneFile(tz);
    }
    if (body.ntpEnabled !== undefined || body.ntpServers !== undefined) {
      const { checkClock } = await import("../lib/system-time.js");
      void checkClock().catch(() => undefined);
    }
    // KVKK and queue language are baked into the dialplan; SIP nets live in PJSIP.
    // Unchanged files do not reload a module.
    await tryReloadAsterisk();
    // Auto-SSL: issue/renew when enabled or hostname changes
    if (body.autoSsl === true || (next.autoSsl && body.hostname !== undefined)) {
      void import("../lib/ssl-certs.js")
        .then(({ issueOrRenewCertificate }) => issueOrRenewCertificate({ force: true }))
        .catch((e) => console.warn("[ssl] issue after settings", (e as Error).message));
    } else if (body.autoSsl === false) {
      const cleared = SettingsSchema.parse({
        ...next,
        sslStatus: "none",
        sslLastError: null,
        sslLastCheckAt: new Date().toISOString(),
      });
      await db.update(settings).set({ data: cleared }).where(eq(settings.id, 1));
      return cleared;
    }
    return next;
  });

  app.get("/api/v1/admin/ssl/status", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { getSslStatus } = await import("../lib/ssl-certs.js");
    return getSslStatus();
  });

  /** Effective public IPv4 for SIP NAT (env / STUN / DNS) + configured STUN list. */
  app.get("/api/v1/admin/network/external-ip", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const force = String((req.query as { refresh?: string }).refresh ?? "") === "1";
    const { resolveExternalIpDetailed, clearExternalIpCache } = await import("../lib/external-ip.js");
    if (force) clearExternalIpCache();
    return resolveExternalIpDetailed({ force });
  });

  app.post("/api/v1/admin/ssl/renew", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { issueOrRenewCertificate } = await import("../lib/ssl-certs.js");
    return issueOrRenewCertificate({ force: true });
  });

  // Encrypted secrets for API-node auth (never returned in plaintext after create)
  app.get("/api/v1/admin/secrets", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const rows = await db.select({ id: secrets.id, name: secrets.name, createdAt: secrets.createdAt }).from(secrets);
    return rows;
  });

  app.post("/api/v1/admin/secrets", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const body = z.object({ name: lineText(100, 1), value: z.string().min(1) }).parse(req.body);
    const [row] = await db
      .insert(secrets)
      .values({ name: body.name, valueEnc: encrypt(body.value) })
      .returning({ id: secrets.id, name: secrets.name });
    await writeAudit({
      actor: actor as never,
      action: "secret.create",
      objectType: "secret",
      objectId: row.id,
      ip: req.ip,
    });
    return row;
  });

  app.delete("/api/v1/admin/secrets/:id", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [gone] = await db.delete(secrets).where(eq(secrets.id, id)).returning({ id: secrets.id });
    if (!gone) return reply.code(404).send({ error: "Not found" });
    await writeAudit({
      actor: actor as never,
      action: "secret.delete",
      objectType: "secret",
      objectId: id,
      ip: req.ip,
    });
    return { ok: true };
  });

  app.get("/api/v1/admin/webhooks", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(webhooks);
  });

  app.post("/api/v1/admin/webhooks", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = WebhookSchema.parse(req.body);
    // Deliveries are HTTP POSTs; file:, ftp: and the like are never a webhook.
    if (!["http:", "https:"].includes(new URL(body.url).protocol)) {
      return reply.code(400).send({ error: "Webhook URL must start with http:// or https://" });
    }
    const [row] = await db
      .insert(webhooks)
      .values({ ...body, secret: randomSecret(24) })
      .returning();
    return row;
  });

  app.delete("/api/v1/admin/webhooks/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [gone] = await db.delete(webhooks).where(eq(webhooks.id, id)).returning({ id: webhooks.id });
    if (!gone) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  app.get("/api/v1/admin/api-keys", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const rows = await db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        keyId: apiKeys.keyId,
        keyPrefix: apiKeys.keyPrefix,
        permissions: apiKeys.permissions,
        allowedIps: apiKeys.allowedIps,
        prefixes: apiKeys.prefixes,
        callsPerMinute: apiKeys.callsPerMinute,
        maxConcurrent: apiKeys.maxConcurrent,
        expiresAt: apiKeys.expiresAt,
        lastUsedAt: apiKeys.lastUsedAt,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys);
    return rows.map(publicApiKey);
  });

  /** API keys open the integration API: every change to one is on record (never its secrets). */
  const auditApiKey = (req: FastifyRequest, actor: unknown, action: string, id: string, after?: unknown) =>
    writeAudit({ actor: actor as never, action: `api_key.${action}`, objectType: "api_key", objectId: id, after, ip: req.ip });

  app.post("/api/v1/admin/api-keys", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const body = z.object({ ...apiKeyWrite, name: ApiKeyName }).parse(req.body);
    const key = `monosip_${randomSecret(20)}`;
    const barrier = randomSecret(32);
    const barrierHash = hashToken(barrier);
    const [row] = await db
      .insert(apiKeys)
      .values({
        name: body.name,
        keyHash: barrierHash,
        keyPrefix: key.slice(0, 12),
        keyId: key,
        barrierHash,
        permissions: body.permissions ?? ["cdr", "originate"],
        allowedIps: cleanList(body.allowedIps),
        prefixes: cleanList(body.prefixes),
        callsPerMinute: body.callsPerMinute ?? null,
        maxConcurrent: body.maxConcurrent ?? null,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      })
      .returning();
    await auditApiKey(req, actor, "create", row.id, { name: row.name, permissions: row.permissions });
    return { ...publicApiKey(row), key, barrier };
  });

  app.post("/api/v1/admin/api-keys/:id/barrier", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [current] = await db.select().from(apiKeys).where(eq(apiKeys.id, id));
    if (!current) return reply.code(404).send({ error: "Not found" });
    const key = current.keyId ?? `monosip_${randomSecret(20)}`;
    const barrier = randomSecret(32);
    const barrierHash = hashToken(barrier);
    const [row] = await db
      .update(apiKeys)
      .set({ keyId: key, keyPrefix: key.slice(0, 12), keyHash: barrierHash, barrierHash })
      .where(eq(apiKeys.id, id))
      .returning();
    if (!row) return reply.code(404).send({ error: "Not found" });
    await auditApiKey(req, actor, "rotate", id);
    return { ...publicApiKey(row), key, barrier };
  });

  app.patch("/api/v1/admin/api-keys/:id", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const body = z.object(apiKeyWrite).parse(req.body);
    const patch = {
      ...(body.name != null ? { name: body.name } : {}),
      ...(body.permissions != null ? { permissions: body.permissions } : {}),
      ...(body.allowedIps != null ? { allowedIps: cleanList(body.allowedIps) } : {}),
      ...(body.prefixes != null ? { prefixes: cleanList(body.prefixes) } : {}),
      ...(body.callsPerMinute !== undefined ? { callsPerMinute: body.callsPerMinute } : {}),
      ...(body.maxConcurrent !== undefined ? { maxConcurrent: body.maxConcurrent } : {}),
      ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt ? new Date(body.expiresAt) : null } : {}),
    };
    // An empty body leaves nothing to set, and drizzle throws "No values to set"
    // on an empty .set().
    if (Object.keys(patch).length === 0) {
      const [current] = await db.select().from(apiKeys).where(eq(apiKeys.id, id));
      if (!current) return reply.code(404).send({ error: "Not found" });
      return publicApiKey(current);
    }
    const [row] = await db.update(apiKeys).set(patch).where(eq(apiKeys.id, id)).returning();
    if (!row) return reply.code(404).send({ error: "Not found" });
    await auditApiKey(req, actor, "update", id, patch);
    return publicApiKey(row);
  });

  app.delete("/api/v1/admin/api-keys/:id", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [gone] = await db.delete(apiKeys).where(eq(apiKeys.id, id)).returning({ name: apiKeys.name });
    if (!gone) return reply.code(404).send({ error: "Not found" });
    await auditApiKey(req, actor, "delete", id, { name: gone.name });
    return { ok: true };
  });

  app.get("/api/v1/admin/audit-log", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    return db.select().from(auditLog).orderBy(desc(auditLog.at)).limit(200);
  });

  app.post("/api/v1/admin/system/reload", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const ok = await tryReloadAsterisk();
    return { ok, asterisk: ari.connected };
  });

  /** Diagnose softphone REGISTER: ARI endpoints + whether generated conf lists them. */
  app.get("/api/v1/admin/system/asterisk-sip", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const auth = Buffer.from(
      `${config.asterisk.ariUser}:${config.asterisk.ariPassword}`,
    ).toString("base64");
    let ariEndpoints: unknown = null;
    let ariEndpoint101: unknown = null;
    try {
      const res = await fetch(`${config.asterisk.ariUrl}/ari/endpoints`, {
        headers: { Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(3000),
      });
      ariEndpoints = res.ok ? await res.json() : { status: res.status };
    } catch (e) {
      ariEndpoints = { error: (e as Error).message };
    }
    try {
      const res = await fetch(`${config.asterisk.ariUrl}/ari/endpoints/PJSIP/101`, {
        headers: { Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(3000),
      });
      ariEndpoint101 = res.ok
        ? await res.json()
        : { status: res.status, body: await res.text() };
    } catch (e) {
      ariEndpoint101 = { error: (e as Error).message };
    }
    let confHas101 = false;
    let confReadable = false;
    let mediaEncryption = "";
    let externalSignaling = "";
    let cliAuth = "";
    try {
      const { readFile } = await import("node:fs/promises");
      const conf = await readFile(
        path.join(config.asterisk.configDir, "pjsip_monosip.conf"),
        "utf8",
      );
      confReadable = true;
      confHas101 = /\[101\][\s\S]*?type=auth/.test(conf);
      mediaEncryption =
        /media_encryption=(\S+)/.exec(conf)?.[1] ?? "(unset)";
      externalSignaling =
        /external_signaling_address=(\S+)/.exec(conf)?.[1] ?? "(unset)";
    } catch (e) {
      confReadable = false;
      ariEndpoints = ariEndpoints ?? { confError: (e as Error).message };
    }
    try {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const exec = promisify(execFile);
      const { stdout } = await exec("asterisk", ["-rx", "pjsip show auth 101"], {
        timeout: 5000,
      });
      // Redact password line if present
      cliAuth = stdout
        .split("\n")
        .filter((l) => !/password/i.test(l))
        .join("\n")
        .slice(0, 800);
    } catch (e) {
      cliAuth = (e as Error).message;
    }
    return {
      confReadable,
      confHas101,
      mediaEncryption,
      externalSignaling,
      externalIp: config.externalIp || "(unset)",
      ariEndpoint101,
      ariEndpointCount: Array.isArray(ariEndpoints) ? ariEndpoints.length : null,
      cliAuth,
    };
  });

  /**
   * Softphone stuck on "Connecting": is SIP-over-WebSocket processed at all?
   * Probes Asterisk /ws directly (no proxy), reports proxy counters, and runs
   * read-only CLI checks (PJSIP taskprocessor backlog shows a jammed stack).
   */
  app.get("/api/v1/admin/system/sip-diag", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { probeAsteriskSipWs } = await import("../lib/sip-probe.js");
    const { proxyStats } = await import("./asterisk-ws-proxy.js");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const cli = async (cmd: string, filter?: RegExp) => {
      try {
        const { stdout } = await exec("asterisk", ["-rx", cmd], { timeout: 5000 });
        const lines = stdout.split("\n").filter((l) => l.trim());
        return (filter ? lines.filter((l) => filter.test(l)) : lines).slice(0, 60).join("\n");
      } catch (e) {
        return `error: ${(e as Error).message}`;
      }
    };
    const probe = await probeAsteriskSipWs(config.asterisk.ariUrl);
    return {
      at: new Date().toISOString(),
      probe,
      proxy: proxyStats,
      cli: {
        uptime: await cli("core show uptime"),
        http: await cli("http show status"),
        transports: await cli("pjsip show transports"),
        contacts: await cli("pjsip show contacts", /Contact:|Objects found/),
        registrations: await cli("pjsip show registrations"),
        identifies: await cli("pjsip show identifies"),
        auths: await cli("pjsip show auths", /Auth:|trunk_|Objects found/),
        // Columns: Processed / In Queue / Max Depth / Low water / High water
        taskprocessors: await cli("core show taskprocessors", /pjsip|stasis\/m|sorcery/i),
        websocketModule: await cli("module show like websocket"),
        pjsipModulesRunning: await cli("module show like res_pjsip", /Running/),
      },
      // Asterisk's own warnings/errors (no SSH needed to see a wedged stack)
      asteriskLog: await (async () => {
        try {
          const { readFile } = await import("node:fs/promises");
          const txt = await readFile("/var/log/asterisk/console.log", "utf8");
          return txt
            .replace(/\x1b\[[0-9;]*m/g, "")
            .split("\n")
            .filter((l) =>
              /WARNING|ERROR|reload|deadlock|Interrupted|declined|Unable|Auth object|REGISTER|registration|identify|No matching endpoint|INVITE/i.test(
                l,
              ),
            )
            .filter((l) => !/rtpqos|cdr_csv|AstDB key/.test(l))
            .slice(-80)
            .join("\n");
        } catch (e) {
          return `unreadable: ${(e as Error).message}`;
        }
      })(),
    };
  });

  async function buildBackup() {
    const data: Record<string, unknown> = {
      format: BACKUP_FORMAT,
      at: new Date().toISOString(),
      notIncluded: [
        "audio files on disk (prompts, hold music, recordings, voicemail): copy the data volume for those",
        "call history, recordings and voicemail lists, missed calls, audit log, IP bans, admin accounts and sessions",
      ],
    };
    for (const part of BACKUP_PARTS) data[part.key] = await db.select().from(part.table);
    return data;
  }

  /** The file holds password hashes and encrypted secrets: taking one is on record. */
  async function sendBackup(req: FastifyRequest, reply: FastifyReply) {
    const actor = await admin(req, reply);
    if (!actor) return;
    const data = await buildBackup();
    await writeAudit({ actor: actor as never, action: "backup.download", objectType: "backup", ip: req.ip });
    reply.header("content-type", "application/json");
    reply.header("content-disposition", `attachment; filename="monosip-backup-${Date.now()}.json"`);
    return data;
  }

  app.get("/api/v1/admin/backups", sendBackup);
  app.post("/api/v1/admin/backups", sendBackup);

  /**
   * Restore a complete (v2) backup in one transaction: every object in the file
   * is written back under its id, and the members, ranges and forwarding rules
   * of those objects are replaced by the ones in the file. Objects the file does
   * not know are left alone. Returns the number of rows written.
   */
  async function restoreFullBackup(body: Record<string, unknown>): Promise<number> {
    const Rows = z.array(z.looseObject({ id: z.union([z.guid(), z.number().int()]) }));
    const parts = BACKUP_PARTS.map((part) => ({ ...part, rows: Rows.parse(body[part.key] ?? []) }));
    const idsOf = (key: string) => parts.find((p) => p.key === key)!.rows.map((r) => String(r.id));
    let restored = 0;
    await db.transaction(async (tx) => {
      for (const part of parts) {
        const columns = getTableColumns(part.table) as Record<string, PgColumn>;
        let rows = part.rows.map((raw) => backupRow(columns, raw));
        if (part.childOf) {
          // Children are replaced per parent in the file; a child whose parent
          // is not in the file has nowhere to go.
          const parentIds = idsOf(part.childOf.key);
          rows = rows.filter((r) => parentIds.includes(String(r[part.childOf!.column])));
          if (parentIds.length) await tx.delete(part.table).where(inArray(columns[part.childOf.column], parentIds));
        }
        for (const row of rows) {
          const { id: _id, ...rest } = row;
          await tx.insert(part.table).values(row).onConflictDoUpdate({ target: columns.id, set: rest });
        }
        restored += rows.length;
      }
    });
    return restored;
  }

  /** Run recording archive once (local path + optional SFTP). */
  app.post("/api/v1/admin/archive/run", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    const { runRecordingArchive } = await import("../jobs/archive.js");
    const n = await runRecordingArchive();
    await writeAudit({
      actor: actor as never,
      action: "archive.run",
      after: { archived: n },
      ip: req.ip,
    });
    return { ok: true, archived: n };
  });

  /** Probe SFTP URI from settings (or body.uri override). */
  app.post("/api/v1/admin/archive/test-sftp", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z.object({ uri: z.string().optional() }).parse(req.body ?? {});
    let uri = body.uri?.trim() || "";
    if (!uri) {
      const [row] = await db.select().from(settings).limit(1);
      const s = SettingsSchema.parse(row?.data ?? {});
      uri = s.recordingArchiveSftp?.trim() || "";
    }
    if (!uri) return reply.code(400).send({ error: "No SFTP URI configured" });
    const { testSftpUri } = await import("../jobs/archive.js");
    return testSftpUri(uri);
  });

  app.post("/api/v1/admin/backups/restore", async (req, reply) => {
    const actor = await admin(req, reply);
    if (!actor) return;
    if ((req.body as { format?: unknown } | null)?.format === BACKUP_FORMAT) {
      let restored: number;
      try {
        restored = await restoreFullBackup(req.body as Record<string, unknown>);
      } catch (e) {
        const issue = (e as { issues?: Array<{ path: PropertyKey[]; message: string }> }).issues?.[0];
        // The driver's own message: the wrapping one quotes the statement and its values.
        const cause = ((e as { cause?: Error }).cause ?? (e as Error)).message;
        const why = issue ? `${issue.path.join(".")}: ${issue.message}` : cause.split("\n")[0].slice(0, 200);
        return reply.code(400).send({ error: `Backup could not be restored, nothing was changed (${why})` });
      }
      await writeAudit({
        actor: actor as never,
        action: "backup.restore",
        objectType: "backup",
        after: { restored, format: BACKUP_FORMAT },
        ip: req.ip,
      });
      await tryReloadAsterisk();
      return { ok: true, restored, format: BACKUP_FORMAT };
    }

    // Backups taken before the complete format: only these parts, restored as before.
    const body = z
      .object({
        settings: z.array(z.any()).optional(),
        blacklist: z.array(z.any()).optional(),
        trunks: z.array(z.any()).optional(),
        flows: z.array(z.any()).optional(),
        inboundRoutes: z.array(z.any()).optional(),
        outboundRoutes: z.array(z.any()).optional(),
        queues: z.array(z.any()).optional(),
        extensions: z.array(z.any()).optional(),
      })
      .parse(req.body);

    let restored = 0;

    if (body.settings?.[0]?.data) {
      const [existing] = await db.select().from(settings).where(eq(settings.id, 1));
      if (existing) {
        await db.update(settings).set({ data: body.settings[0].data }).where(eq(settings.id, 1));
      } else {
        await db.insert(settings).values({ id: 1, data: body.settings[0].data });
      }
      restored += 1;
    }

    if (body.blacklist?.length) {
      await db.delete(blacklist);
      for (const b of body.blacklist) {
        await db.insert(blacklist).values({
          id: b.id,
          pattern: b.pattern,
          direction: b.direction ?? "inbound",
          note: b.note ?? null,
        });
      }
      restored += body.blacklist.length;
    }

    if (body.trunks?.length) {
      for (const t of body.trunks) {
        const [ex] = await db.select().from(trunks).where(eq(trunks.id, t.id));
        const row = {
          name: t.name,
          host: t.host,
          port: t.port ?? 5060,
          transport: t.transport ?? "udp",
          authType: t.authType ?? t.auth_type ?? "userpass",
          username: t.username ?? null,
          secretEnc: t.secretEnc ?? t.secret_enc ?? null,
          callerId: t.callerId ?? t.caller_id ?? null,
          fromDomain: t.fromDomain ?? t.from_domain ?? null,
          outboundProxy: t.outboundProxy ?? t.outbound_proxy ?? null,
          register: t.register ?? true,
          codecs: t.codecs ?? ["ulaw", "alaw", "opus"],
          maxChannels: t.maxChannels ?? t.max_channels ?? 10,
          notes: t.notes ?? null,
          enabled: t.enabled ?? true,
        };
        if (ex) await db.update(trunks).set(row).where(eq(trunks.id, t.id));
        else await db.insert(trunks).values({ id: t.id, ...row });
      }
      restored += body.trunks.length;
    }

    if (body.flows?.length) {
      for (const f of body.flows) {
        const [ex] = await db.select().from(flows).where(eq(flows.id, f.id));
        const extensionNumber = f.extensionNumber ?? f.extension_number;
        const row = {
          name: f.name,
          // Older backups carry no dial number: keep the current one then.
          ...(extensionNumber !== undefined ? { extensionNumber } : {}),
          draftJson: f.draftJson ?? f.draft_json ?? emptyFlow(),
          publishedVersionId: f.publishedVersionId ?? f.published_version_id ?? null,
          updatedAt: new Date(),
        };
        if (ex) await db.update(flows).set(row).where(eq(flows.id, f.id));
        else await db.insert(flows).values({ id: f.id, ...row });
      }
      restored += body.flows.length;
    }

    if (body.inboundRoutes?.length) {
      for (const r of body.inboundRoutes) {
        const [ex] = await db.select().from(inboundRoutes).where(eq(inboundRoutes.id, r.id));
        const row = {
          did: r.did,
          callerPattern: r.callerPattern ?? r.caller_pattern ?? null,
          destType: r.destType ?? r.dest_type,
          destId: r.destId ?? r.dest_id ?? null,
          priority: r.priority ?? 100,
        };
        if (ex) await db.update(inboundRoutes).set(row).where(eq(inboundRoutes.id, r.id));
        else await db.insert(inboundRoutes).values({ id: r.id, ...row });
      }
      restored += body.inboundRoutes.length;
    }

    if (body.outboundRoutes?.length) {
      for (const r of body.outboundRoutes) {
        const [ex] = await db.select().from(outboundRoutes).where(eq(outboundRoutes.id, r.id));
        const row = {
          name: r.name,
          pattern: r.pattern,
          trunkIds: r.trunkIds ?? r.trunk_ids ?? [],
          stripPrefix: r.stripPrefix ?? r.strip_prefix ?? r.strip ?? 0,
          prepend: r.prepend ?? "",
          requiredPermission: r.requiredPermission ?? r.required_permission ?? "localFixed",
          enabled: r.enabled ?? true,
        };
        if (ex) await db.update(outboundRoutes).set(row).where(eq(outboundRoutes.id, r.id));
        else await db.insert(outboundRoutes).values({ id: r.id, ...row });
      }
      restored += body.outboundRoutes.length;
    }

    if (body.queues?.length) {
      for (const q of body.queues) {
        const [ex] = await db.select().from(queues).where(eq(queues.id, q.id));
        const row = {
          name: q.name,
          number: q.number,
          strategy: q.strategy ?? "rrmemory",
          memberTimeout: q.memberTimeout ?? q.member_timeout ?? 15,
          wrapup: q.wrapup ?? 5,
          maxWait: q.maxWait ?? q.max_wait ?? 300,
          maxCallers: q.maxCallers ?? q.max_callers ?? 20,
          announceHoldtime: q.announceHoldtime ?? q.announce_holdtime ?? true,
          announcePosition: q.announcePosition ?? q.announce_position ?? true,
          mohId: q.mohId ?? q.moh_id ?? null,
          scheduleId: q.scheduleId ?? q.schedule_id ?? null,
          timeoutDestType: q.timeoutDestType ?? q.timeout_dest_type ?? null,
          timeoutDestId: q.timeoutDestId ?? q.timeout_dest_id ?? null,
          fullDestType: q.fullDestType ?? q.full_dest_type ?? null,
          fullDestId: q.fullDestId ?? q.full_dest_id ?? null,
          joinemptyDestType: q.joinemptyDestType ?? q.joinempty_dest_type ?? null,
          joinemptyDestId: q.joinemptyDestId ?? q.joinempty_dest_id ?? null,
          callbackEnabled: q.callbackEnabled ?? q.callback_enabled ?? false,
        };
        if (ex) await db.update(queues).set(row).where(eq(queues.id, q.id));
        else await db.insert(queues).values({ id: q.id, ...row });
      }
      restored += body.queues.length;
    }

    if (body.extensions?.length) {
      for (const e of body.extensions) {
        const [ex] = await db.select().from(extensions).where(eq(extensions.id, e.id));
        if (!ex) continue; // do not create extensions from backup (secrets/passwords)
        restored += 1;
        await db
          .update(extensions)
          .set({
            name: e.name ?? ex.name,
            dnd: e.dnd ?? ex.dnd,
            callPermissions: e.callPermissions ?? e.call_permissions ?? ex.callPermissions,
            bossSecretaryOf: e.bossSecretaryOf ?? e.boss_secretary_of ?? ex.bossSecretaryOf,
          })
          .where(eq(extensions.id, e.id));
      }
    }

    await writeAudit({
      actor: actor as never,
      action: "backup.restore",
      after: { restored },
      ip: req.ip,
    });
    await tryReloadAsterisk();
    return { ok: true, restored };
  });

  // Devices + softphone QR
  app.get("/api/v1/admin/devices", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const rows = await db.select().from(devices);
    // The provisioning secret is a credential: it is only ever handed out in
    // the provisioning URL from the QR route.
    return rows.map((d) => ({ ...d, provisionSecretEnc: undefined }));
  });

  app.post("/api/v1/admin/devices", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({
        extensionId: z.guid(),
        model: z.string().max(64).optional(),
        mac: z.string().max(64).nullable().optional(),
        provisioningProfile: z.string().max(64).optional(),
      })
      .parse(req.body);
    const mac = normalizeMac(body.mac);
    if (mac === false) {
      return reply.code(400).send({ error: "MAC address must be 12 hex digits (aa:bb:cc:dd:ee:ff)" });
    }
    if (!(await objectExists("extension", body.extensionId))) {
      return reply.code(400).send({ error: "Extension does not exist" });
    }
    // Provisioning finds the device by MAC: a second one with the same MAC
    // would make the first device's configuration URL stop working.
    const sameMac = mac
      ? (await db.select({ mac: devices.mac }).from(devices)).some((d) => normalizeMac(d.mac) === mac)
      : false;
    if (sameMac) return reply.code(409).send({ error: `A device with MAC ${mac} already exists` });
    const [row] = await db.insert(devices).values({ ...body, mac }).returning();
    return { ...row, provisionSecretEnc: undefined };
  });

  app.get("/api/v1/admin/devices/:id/qr", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [dev] = await db.select().from(devices).where(eq(devices.id, id));
    if (!dev) return reply.code(404).send({ error: "Not found" });
    const [ext] = await db.select().from(extensions).where(eq(extensions.id, dev.extensionId));
    if (!ext) return reply.code(404).send({ error: "Extension missing" });
    let sipPass = "";
    try {
      sipPass = decrypt(ext.sipSecretEnc);
    } catch {
      sipPass = "";
    }
    const host = config.publicUrl.replace(/^https?:\/\//, "").split("/")[0];
    const uri = `sip:${ext.number}@${host}`;
    const payload = JSON.stringify({
      uri,
      user: ext.number,
      password: sipPass,
      wss: config.sipWssUrl,
      displayName: ext.name,
    });
    const QRCode = (await import("qrcode")).default;
    const qr = await QRCode.toDataURL(payload);
    const macNorm = (dev.mac ?? "").replace(/[^a-fA-F0-9]/g, "").toLowerCase();
    // The provisioning URL carries the device secret: /cfg/:mac hands out the
    // SIP password, so the MAC on its own must not be enough to fetch it.
    // Phones fetch this before they have a trust setting. HTTPS here is the
    // certificate check that stops the download, so the URL stays on HTTP.
    const provisionUrl = macNorm
      ? `http://${host}/cfg/${macNorm}.cfg?t=${await ensureProvisionSecret(dev.id)}`
      : null;
    return { qr, uri, user: ext.number, displayName: ext.name, provisionUrl };
  });

  /**
   * Desk-phone autoprovision (Yealink/Fanvil/Grandstream-style). MAC from path.
   *
   * The handset must present the provisioning token issued for this device:
   * the MAC alone is not a secret (it leaks over LAN and is semi-guessable),
   * and this endpoint returns the SIP password. A missing or wrong token is
   * answered with 404, exactly like an unknown MAC, so the response does not
   * reveal which MACs exist.
   */
  app.get("/cfg/:mac", async (req, reply) => {
    const raw = (req.params as { mac: string }).mac.replace(/\.cfg$/i, "");
    const macNorm = raw.replace(/[^a-fA-F0-9]/g, "").toLowerCase();
    if (macNorm.length < 12) return reply.code(404).send("not found");
    const all = await db.select().from(devices);
    const dev = all.find(
      (d) => (d.mac ?? "").replace(/[^a-fA-F0-9]/g, "").toLowerCase() === macNorm,
    );
    if (!dev) return reply.code(404).send("not found");
    const token = (req.query as { t?: unknown }).t;
    if (!verifyProvisionSecret(dev.provisionSecretEnc, token)) {
      return reply.code(404).send("not found");
    }
    const [ext] = await db.select().from(extensions).where(eq(extensions.id, dev.extensionId));
    if (!ext) return reply.code(404).send("not found");
    let sipPass = "";
    try {
      sipPass = decrypt(ext.sipSecretEnc);
    } catch {
      sipPass = "";
    }
    const host = config.sipDomain || config.publicHost;
    const profile = (dev.provisioningProfile ?? "yealink").toLowerCase();
    const peers = (await db.select().from(extensions))
      .filter((e) => e.number !== ext.number)
      .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
    const cfg = deskPhoneConfig({
      profile,
      number: ext.number,
      name: ext.name,
      password: sipPass,
      host,
      peers: peers.map((p) => ({ number: p.number, name: p.name || p.number })),
    });
    reply.header("content-type", cfg.contentType);
    return cfg.body;
  });

  app.post("/api/v1/admin/holidays/import", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({
        scheduleId: z.guid().optional(),
        items: z.array(
          z.object({
            date: CalendarDate,
            name: lineText(100, 1),
            halfDay: z.boolean().optional(),
          }),
        ),
      })
      .parse(req.body);
    if (body.scheduleId && !(await objectExists("schedule", body.scheduleId))) {
      return reply.code(400).send({ error: "Schedule does not exist" });
    }
    // One statement: either the whole list is stored or none of it.
    if (body.items.length) {
      await db.insert(holidays).values(
        body.items.map((it) => ({
          scheduleId: body.scheduleId ?? null,
          date: it.date,
          name: it.name,
          halfDay: it.halfDay ?? false,
        })),
      );
    }
    return { ok: true, count: body.items.length };
  });

  /** Fixed TR public holidays for the given year (+ half-day arife for major bayrams when known). */
  app.post("/api/v1/admin/holidays/tr-pack", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const body = z
      .object({
        scheduleId: z.guid().optional().nullable(),
        year: z.coerce.number().int().min(2024).max(2035).optional(),
        locale: z.enum(["en", "tr"]).optional(),
      })
      .parse(req.body ?? {});
    if (body.scheduleId && !(await objectExists("schedule", body.scheduleId))) {
      return reply.code(400).send({ error: "Schedule does not exist" });
    }
    const year = body.year ?? new Date().getFullYear();
    const en = body.locale === "en";
    // Shifting bayrams (Diyanet-style published dates) + fixed national days
    const bayrams: Record<number, Array<{ date: string; name: string; halfDay?: boolean }>> = {
      2025: [
        { date: "2025-03-29", name: en ? "Eid al-Fitr eve" : "Ramazan Bayramı arifesi", halfDay: true },
        { date: "2025-03-30", name: en ? "Eid al-Fitr day 1" : "Ramazan Bayramı 1. gün" },
        { date: "2025-03-31", name: en ? "Eid al-Fitr day 2" : "Ramazan Bayramı 2. gün" },
        { date: "2025-04-01", name: en ? "Eid al-Fitr day 3" : "Ramazan Bayramı 3. gün" },
        { date: "2025-06-05", name: en ? "Eid al-Adha eve" : "Kurban Bayramı arifesi", halfDay: true },
        { date: "2025-06-06", name: en ? "Eid al-Adha day 1" : "Kurban Bayramı 1. gün" },
        { date: "2025-06-07", name: en ? "Eid al-Adha day 2" : "Kurban Bayramı 2. gün" },
        { date: "2025-06-08", name: en ? "Eid al-Adha day 3" : "Kurban Bayramı 3. gün" },
        { date: "2025-06-09", name: en ? "Eid al-Adha day 4" : "Kurban Bayramı 4. gün" },
      ],
      2026: [
        { date: "2026-03-19", name: en ? "Eid al-Fitr eve" : "Ramazan Bayramı arifesi", halfDay: true },
        { date: "2026-03-20", name: en ? "Eid al-Fitr day 1" : "Ramazan Bayramı 1. gün" },
        { date: "2026-03-21", name: en ? "Eid al-Fitr day 2" : "Ramazan Bayramı 2. gün" },
        { date: "2026-03-22", name: en ? "Eid al-Fitr day 3" : "Ramazan Bayramı 3. gün" },
        { date: "2026-05-26", name: en ? "Eid al-Adha eve" : "Kurban Bayramı arifesi", halfDay: true },
        { date: "2026-05-27", name: en ? "Eid al-Adha day 1" : "Kurban Bayramı 1. gün" },
        { date: "2026-05-28", name: en ? "Eid al-Adha day 2" : "Kurban Bayramı 2. gün" },
        { date: "2026-05-29", name: en ? "Eid al-Adha day 3" : "Kurban Bayramı 3. gün" },
        { date: "2026-05-30", name: en ? "Eid al-Adha day 4" : "Kurban Bayramı 4. gün" },
      ],
      2027: [
        { date: "2027-03-09", name: en ? "Eid al-Fitr eve" : "Ramazan Bayramı arifesi", halfDay: true },
        { date: "2027-03-10", name: en ? "Eid al-Fitr day 1" : "Ramazan Bayramı 1. gün" },
        { date: "2027-03-11", name: en ? "Eid al-Fitr day 2" : "Ramazan Bayramı 2. gün" },
        { date: "2027-03-12", name: en ? "Eid al-Fitr day 3" : "Ramazan Bayramı 3. gün" },
        { date: "2027-05-15", name: en ? "Eid al-Adha eve" : "Kurban Bayramı arifesi", halfDay: true },
        { date: "2027-05-16", name: en ? "Eid al-Adha day 1" : "Kurban Bayramı 1. gün" },
        { date: "2027-05-17", name: en ? "Eid al-Adha day 2" : "Kurban Bayramı 2. gün" },
        { date: "2027-05-18", name: en ? "Eid al-Adha day 3" : "Kurban Bayramı 3. gün" },
        { date: "2027-05-19", name: en ? "Eid al-Adha day 4" : "Kurban Bayramı 4. gün" },
      ],
    };
    const fixed: Array<{ date: string; name: string; halfDay?: boolean }> = [
      { date: `${year}-01-01`, name: en ? "New Year's Day" : "Yılbaşı" },
      { date: `${year}-04-23`, name: en ? "National Sovereignty and Children's Day" : "Ulusal Egemenlik ve Çocuk Bayramı" },
      { date: `${year}-05-01`, name: en ? "Labour and Solidarity Day" : "Emek ve Dayanışma Günü" },
      { date: `${year}-05-19`, name: en ? "Commemoration of Atatürk, Youth and Sports Day" : "Atatürk’ü Anma, Gençlik ve Spor Bayramı" },
      { date: `${year}-07-15`, name: en ? "Democracy and National Unity Day" : "Demokrasi ve Millî Birlik Günü" },
      { date: `${year}-08-30`, name: en ? "Victory Day" : "Zafer Bayramı" },
      { date: `${year}-10-29`, name: en ? "Republic Day" : "Cumhuriyet Bayramı" },
      { date: `${year}-10-28`, name: en ? "Republic Day eve" : "Cumhuriyet Bayramı arifesi", halfDay: true },
      ...(bayrams[year] ?? []),
    ];
    let inserted = 0;
    await db.transaction(async (tx) => {
      for (const it of fixed) {
        const existing = await tx
          .select()
          .from(holidays)
          .where(
            and(
              eq(holidays.date, it.date),
              body.scheduleId
                ? eq(holidays.scheduleId, body.scheduleId)
                : sql`${holidays.scheduleId} IS NULL`,
            ),
          )
          .limit(1);
        if (existing[0]) continue;
        await tx.insert(holidays).values({
          scheduleId: body.scheduleId ?? null,
          date: it.date,
          name: it.name,
          halfDay: it.halfDay ?? false,
        });
        inserted++;
      }
    });
    // The religious holidays move every year and are only known for some years:
    // the caller is told when a year came without them.
    return {
      ok: true,
      year,
      inserted,
      total: fixed.length,
      religiousHolidays: year in bayrams,
      completeYears: Object.keys(bayrams).map(Number),
    };
  });

  app.get("/api/v1/admin/flows/:id/export", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(flows).where(eq(flows.id, id)).limit(1);
    if (!row) return reply.code(404).send({ error: "Not found" });
    return {
      format: "monosip-flow-v1",
      exportedAt: new Date().toISOString(),
      name: row.name,
      extensionNumber: row.extensionNumber,
      draftJson: row.draftJson,
    };
  });

  app.post("/api/v1/admin/flows/:id/import", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = z
      .object({
        draftJson: FlowJsonSchema,
        name: z.string().optional(),
      })
      .parse(req.body);
    const errors = await validateStoredFlow(body.draftJson as never, id);
    if (errors.length) return reply.code(400).send({ error: "Invalid flow", errors });
    const [row] = await db
      .update(flows)
      .set({
        draftJson: body.draftJson,
        ...(body.name ? { name: body.name } : {}),
        updatedAt: new Date(),
      })
      .where(eq(flows.id, id))
      .returning({ id: flows.id });
    if (!row) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  app.post("/api/v1/admin/webhooks/:id/test", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [hook] = await db.select().from(webhooks).where(eq(webhooks.id, id));
    if (!hook) return reply.code(404).send({ error: "Not found" });
    const { createHmac } = await import("node:crypto");
    const body = JSON.stringify({
      event: "call.ringing",
      at: new Date().toISOString(),
      data: { test: true, webhookId: id },
    });
    const sig = createHmac("sha256", hook.secret).update(body).digest("hex");
    try {
      const res = await fetch(hook.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-monosip-signature": sig,
          "x-monosip-event": "call.ringing",
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
      return { ok: res.ok, status: res.status };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  app.delete("/api/v1/admin/devices/:id", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { id } = req.params as { id: string };
    const [gone] = await db.delete(devices).where(eq(devices.id, id)).returning({ id: devices.id });
    if (!gone) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });

  app.get("/api/v1/health", async (_req, reply) => {
    let dbOk = false;
    try {
      await db.execute(sql`select 1`);
      dbOk = true;
    } catch {
      dbOk = false;
    }
    const { asteriskUsable, isDialplanReady, isServingReady } = await import("../lib/service-readiness.js");
    const asteriskOk = await asteriskUsable(await ari.health());
    const dialplan = isDialplanReady();
    const { getMediaReadiness } = await import("../lib/media-readiness.js");
    const media = await getMediaReadiness();
    const { getCdrMetricsSnapshot } = await import("../lib/cdr.js");
    // NineDeploy cuts the old container over on a successful health check.
    // 200/ok only after Postgres, Asterisk, and the dialplan are actually up.
    const ok = isServingReady({ db: dbOk, asterisk: asteriskOk, dialplan });
    const body = {
      ok,
      db: dbOk,
      asterisk: asteriskOk,
      dialplan,
      publicUrl: config.publicUrl,
      media,
      cdr: getCdrMetricsSnapshot(),
    };
    if (!ok) return reply.code(503).send(body);
    return body;
  });

  /** Auth-required CDR integrity probe for ops monitoring. */
  app.get("/api/v1/admin/cdr-integrity", async (req, reply) => {
    if (!(await admin(req, reply))) return;
    const { getCdrMetricsSnapshot } = await import("../lib/cdr.js");
    const dup = await db.execute(sql`
      SELECT count(*)::int AS groups
      FROM (SELECT call_id FROM cdr GROUP BY call_id HAVING count(*) > 1) d
    `);
    const openLong = await db.execute(sql`
      SELECT count(*)::int AS n
      FROM cdr
      WHERE ended_at IS NULL
        AND started_at < now() - interval '2 hours'
    `);
    const dupRows = (dup as unknown as { rows?: Array<{ groups: number }> }).rows
      ?? (dup as unknown as Array<{ groups: number }>);
    const openRows = (openLong as unknown as { rows?: Array<{ n: number }> }).rows
      ?? (openLong as unknown as Array<{ n: number }>);
    const duplicateCallIdGroups = Array.isArray(dupRows) ? (dupRows[0]?.groups ?? 0) : 0;
    const openOlderThan2h = Array.isArray(openRows) ? (openRows[0]?.n ?? 0) : 0;
    return {
      ok: duplicateCallIdGroups === 0,
      duplicateCallIdGroups,
      openOlderThan2h,
      metrics: getCdrMetricsSnapshot(),
      thresholds: {
        duplicateCallIdGroups: { warn: 1, critical: 1 },
        openOlderThan2h: { warn: 20, critical: 100 },
        endErrors: { warn: 5, critical: 50 },
      },
    };
  });
}
