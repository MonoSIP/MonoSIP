import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import {
  ExtensionCreateSchema,
  ExtensionUpdateSchema,
  ForwardingRuleSchema,
} from "@monosip/shared";
import { z } from "zod";
import { db } from "../db/client.js";
import {
  extensionForwarding,
  extensions,
  flows,
  queues,
  ringGroups,
  spendLimits,
} from "../db/schema.js";
import { requireAdmin } from "../lib/auth.js";
import { writeAudit } from "../lib/audit.js";
import { encrypt, randomSecret, scryptHash } from "../lib/crypto.js";
import { CSV_BOM, csvCell, parseCsv } from "../lib/csv.js";
import { forwardingRulesError } from "../lib/forwarding-rules.js";
import { describeReferences, findReferences } from "../lib/object-refs.js";
import { dropSipContacts } from "../lib/sip-contacts.js";
import {
  tryReloadAsterisk,
  webrtcEndpointId,
  writeAsteriskConfig,
} from "../asterisk/config-writer.js";
import { ari } from "../asterisk/ari.js";

/**
 * zod 4 still applies field defaults inside `.partial()`, so a PATCH body that
 * omits `dnd` parses as `dnd: false` and silently resets it. Keep only the keys
 * the caller actually sent.
 */
export function onlyGiven<T extends object>(parsed: T, raw: unknown): Partial<T> {
  const sent = raw && typeof raw === "object" ? Object.keys(raw) : [];
  return Object.fromEntries(
    Object.entries(parsed).filter(([key]) => sent.includes(key)),
  ) as Partial<T>;
}

/** What can own a dialable number in the generated dialplan. */
export type DialOwner = "extension" | "flow" | "queue" | "ring_group";

/**
 * Extension numbers share the dial plan with IVR flows, queues and ring groups
 * (the flow routes check the same set). Returns why `number` is taken, or null.
 * `except` skips the row being edited, so saving it unchanged is not a clash.
 */
export async function dialNumberConflict(
  number: string,
  except?: { kind: DialOwner; id: string },
): Promise<string | null> {
  const other = (kind: DialOwner, id: string) => !(except?.kind === kind && except.id === id);
  const exts = await db.select().from(extensions).where(eq(extensions.number, number));
  if (exts.some((r) => other("extension", r.id))) return `Extension ${number} already exists`;
  const fl = await db.select().from(flows).where(eq(flows.extensionNumber, number));
  if (fl.some((r) => other("flow", r.id))) return `Extension ${number} is used by an IVR flow`;
  const qs = await db.select().from(queues).where(eq(queues.number, number));
  if (qs.some((r) => other("queue", r.id))) return `Extension ${number} is a queue`;
  const rgs = await db.select().from(ringGroups).where(eq(ringGroups.number, number));
  if (rgs.some((r) => other("ring_group", r.id))) return `Extension ${number} is a ring group`;
  return null;
}

/**
 * Stored for a period the admin left without a limit. The columns are NOT NULL
 * and the outbound check compares used minutes against them, so "no limit" is
 * a ceiling that cannot be reached (about 4000 years of talk time).
 */
export const NO_SPEND_LIMIT = 2147483647;

/** Why `bossId` cannot be the boss of extension `selfId`, or null when it can. */
async function bossLinkError(bossId: string, selfId?: string): Promise<string | null> {
  const [boss] =
    bossId === selfId
      ? []
      : await db.select({ id: extensions.id }).from(extensions).where(eq(extensions.id, bossId));
  return boss ? null : "bossSecretaryOf must name another existing extension";
}

/** true/1 and false/0 from a CSV flag cell; an absent or empty cell says nothing. */
function csvFlag(cell: string | undefined, whenOther: boolean): boolean | undefined {
  if (cell === undefined || cell === "") return undefined;
  if (cell === "true" || cell === "1") return true;
  if (cell === "false" || cell === "0") return false;
  return whenOther;
}

const CSV_COLUMNS = ["number", "name", "email", "dnd", "portalenabled"];

/** Portal hash + SIP secret from the one extension password. */
export function extensionCredentials(password: string) {
  return { portalPasswordHash: scryptHash(password), sipSecretEnc: encrypt(password) };
}

export async function adminExtensionRoutes(app: FastifyInstance) {
  app.get("/api/v1/admin/extensions", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const rows = await db.select().from(extensions).orderBy(extensions.number);
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      name: r.name,
      email: r.email,
      portalEnabled: r.portalEnabled,
      recordingMode: r.recordingMode,
      recordingListenAllowed: r.recordingListenAllowed,
      outboundCli: r.outboundCli,
      callPermissions: r.callPermissions,
      mobileForwardAllowed: r.mobileForwardAllowed,
      dnd: r.dnd,
      bossSecretaryOf: r.bossSecretaryOf,
      createdAt: r.createdAt,
    }));
  });

  app.post("/api/v1/admin/extensions", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const body = ExtensionCreateSchema.parse(req.body);
    const conflict = await dialNumberConflict(body.number);
    if (conflict) return reply.code(409).send({ error: conflict });
    const bossError = body.bossSecretaryOf ? await bossLinkError(body.bossSecretaryOf) : null;
    if (bossError) return reply.code(400).send({ error: bossError });
    // One password for portal and SIP; generated when the admin leaves it empty.
    const portalPassword = body.portalPassword ?? randomSecret(12);
    const [row] = await db
      .insert(extensions)
      .values({
        number: body.number,
        name: body.name,
        email: body.email,
        ...extensionCredentials(portalPassword),
        portalEnabled: body.portalEnabled,
        recordingMode: body.recordingMode,
        recordingListenAllowed: body.recordingListenAllowed,
        outboundCli: body.outboundCli,
        callPermissions: body.callPermissions,
        mobileForwardAllowed: body.mobileForwardAllowed,
        dnd: body.dnd,
        bossSecretaryOf: body.bossSecretaryOf,
      })
      .returning();
    await writeAudit({
      actor,
      action: "extension.create",
      objectType: "extension",
      objectId: row.id,
      after: { number: row.number, name: row.name },
      ip: req.ip,
    });
    await tryReloadAsterisk();
    return {
      ...row,
      sipSecretEnc: undefined,
      portalPasswordHash: undefined,
      portalPassword,
    };
  });

  app.get("/api/v1/admin/extensions/:id", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [row] = await db.select().from(extensions).where(eq(extensions.id, id));
    if (!row) return reply.code(404).send({ error: "Not found" });
    const forwarding = await db
      .select()
      .from(extensionForwarding)
      .where(eq(extensionForwarding.extensionId, id));
    return { ...row, sipSecretEnc: undefined, portalPasswordHash: undefined, forwarding };
  });

  app.patch("/api/v1/admin/extensions/:id", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const body = onlyGiven(ExtensionUpdateSchema.parse(req.body), req.body);
    // Unknown id first: nothing below may run, or answer, for a missing extension.
    const [current] = await db.select({ id: extensions.id }).from(extensions).where(eq(extensions.id, id));
    if (!current) return reply.code(404).send({ error: "Not found" });
    const bossError = body.bossSecretaryOf ? await bossLinkError(body.bossSecretaryOf, id) : null;
    if (bossError) return reply.code(400).send({ error: bossError });
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.email !== undefined) patch.email = body.email;
    if (body.portalEnabled !== undefined) patch.portalEnabled = body.portalEnabled;
    if (body.recordingMode !== undefined) patch.recordingMode = body.recordingMode;
    if (body.recordingListenAllowed !== undefined)
      patch.recordingListenAllowed = body.recordingListenAllowed;
    if (body.outboundCli !== undefined) patch.outboundCli = body.outboundCli;
    if (body.callPermissions !== undefined) patch.callPermissions = body.callPermissions;
    if (body.mobileForwardAllowed !== undefined)
      patch.mobileForwardAllowed = body.mobileForwardAllowed;
    if (body.dnd !== undefined) patch.dnd = body.dnd;
    if (body.bossSecretaryOf !== undefined) patch.bossSecretaryOf = body.bossSecretaryOf;
    // Setting the password changes the SIP secret too (phones re-register with it).
    if (body.portalPassword) Object.assign(patch, extensionCredentials(body.portalPassword));
    if (body.mobileForwardAllowed === false) {
      const existingFwd = await db
        .select()
        .from(extensionForwarding)
        .where(eq(extensionForwarding.extensionId, id));
      if (existingFwd.some((r) => r.destType === "external")) {
        return reply.code(403).send({
          error:
            "Cannot disable Mobile forward OK while an external forward rule exists — remove the rule first",
        });
      }
    }
    const [row] = await db
      .update(extensions)
      .set(patch)
      .where(eq(extensions.id, id))
      .returning();
    if (body.dnd !== undefined) {
      const { syncDndAstDb } = await import("../lib/astdb-dnd.js");
      await syncDndAstDb(row.number, body.dnd);
      ari.setExtensionState(row.number, body.dnd ? "dnd" : "idle");
    }
    await writeAudit({
      actor,
      action: "extension.update",
      objectType: "extension",
      objectId: id,
      // never store the password (portal + SIP) in the audit log
      after: { ...body, portalPassword: body.portalPassword ? "(changed)" : undefined },
      ip: req.ip,
    });
    await tryReloadAsterisk();
    return { id: row.id, number: row.number, name: row.name, dnd: row.dnd };
  });

  app.delete("/api/v1/admin/extensions/:id", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [ext] = await db
      .select({ id: extensions.id, number: extensions.number, name: extensions.name })
      .from(extensions)
      .where(eq(extensions.id, id));
    if (!ext) return reply.code(404).send({ error: "Not found" });
    // Calls routed to a deleted extension would go nowhere: the admin has to
    // repoint whatever still sends calls here first.
    const usedBy = await findReferences("extension", id);
    if (usedBy.length) {
      return reply.code(409).send({
        error: `Extension ${ext.number} is still used by: ${describeReferences(usedBy)}`,
        usedBy,
      });
    }
    // Memberships, devices, voicemail and its own forwarding rules go with the
    // row (foreign keys); the spend limit has none, so it is removed here.
    await db.transaction(async (tx) => {
      await tx
        .delete(spendLimits)
        .where(and(eq(spendLimits.scope, "extension"), eq(spendLimits.scopeId, id)));
      await tx.delete(extensions).where(eq(extensions.id, id));
    });
    await writeAudit({
      actor,
      action: "extension.delete",
      objectType: "extension",
      objectId: id,
      before: { number: ext.number, name: ext.name },
      ip: req.ip,
    });
    await tryReloadAsterisk();
    // After the reload the endpoint is gone and the phone cannot register back.
    await dropSipContacts([ext.number, webrtcEndpointId(ext.number)]);
    return { ok: true };
  });

  app.put("/api/v1/admin/extensions/:id/forwarding", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const rules = z.array(ForwardingRuleSchema).parse(req.body);
    const [extRow] = await db.select().from(extensions).where(eq(extensions.id, id)).limit(1);
    if (!extRow) return reply.code(404).send({ error: "Not found" });
    // Same gate as the portal: dialplan ignores external forwards when this is off.
    if (rules.some((r) => r.destType === "external") && !extRow.mobileForwardAllowed) {
      return reply.code(403).send({
        error: "Mobile/external forward not allowed for this extension (enable Mobile forward OK)",
      });
    }
    const rulesError = await forwardingRulesError(id, rules);
    if (rulesError) return reply.code(400).send({ error: rulesError });
    // One transaction: a rule set the database refuses must not wipe the saved one.
    await db.transaction(async (tx) => {
      await tx.delete(extensionForwarding).where(eq(extensionForwarding.extensionId, id));
      if (rules.length) {
        await tx.insert(extensionForwarding).values(
          rules.map((r) => ({
            extensionId: id,
            condition: r.condition,
            ringSeconds: r.ringSeconds,
            destType: r.destType,
            destId: r.destId,
          })),
        );
      }
    });
    await writeAudit({
      actor,
      action: "extension.forwarding",
      objectType: "extension",
      objectId: id,
      after: rules,
      ip: req.ip,
    });
    // Awaited like every other extension change: a 200 means calls already follow the rules.
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.post("/api/v1/admin/extensions/:id/reset-password", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const portalPassword = randomSecret(12);
    const [row] = await db
      .update(extensions)
      .set({ ...extensionCredentials(portalPassword), updatedAt: new Date() })
      .where(eq(extensions.id, id))
      .returning({ id: extensions.id });
    if (!row) return reply.code(404).send({ error: "Not found" });
    await writeAudit({
      actor,
      action: "extension.reset_password",
      objectType: "extension",
      objectId: id,
      ip: req.ip,
    });
    // Awaited: the phone is given this password now, so Asterisk must accept it.
    await tryReloadAsterisk();
    return { portalPassword };
  });

  app.get("/api/v1/admin/extensions/:id/spend-limit", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [ext] = await db.select({ id: extensions.id }).from(extensions).where(eq(extensions.id, id));
    if (!ext) return reply.code(404).send({ error: "Not found" });
    const [row] = await db
      .select()
      .from(spendLimits)
      .where(and(eq(spendLimits.scope, "extension"), eq(spendLimits.scopeId, id)))
      .limit(1);
    const shown = (minutes: number | undefined) =>
      minutes === undefined || minutes === NO_SPEND_LIMIT ? null : minutes;
    return {
      dailyLimitMinutes: shown(row?.dailyLimitMinutes),
      monthlyLimitMinutes: shown(row?.monthlyLimitMinutes),
    };
  });

  app.put("/api/v1/admin/extensions/:id/spend-limit", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const body = z
      .object({
        dailyLimitMinutes: z.number().int().min(0).max(100000).nullable(),
        monthlyLimitMinutes: z.number().int().min(0).max(1000000).nullable(),
      })
      .parse(req.body);
    const [ext] = await db
      .select({ id: extensions.id })
      .from(extensions)
      .where(eq(extensions.id, id))
      .limit(1);
    if (!ext) return reply.code(404).send({ error: "Not found" });
    const cleared = body.dailyLimitMinutes == null && body.monthlyLimitMinutes == null;
    await db.transaction(async (tx) => {
      await tx
        .delete(spendLimits)
        .where(and(eq(spendLimits.scope, "extension"), eq(spendLimits.scopeId, id)));
      if (cleared) return;
      // null is "no limit for this period", never a silent default.
      await tx.insert(spendLimits).values({
        scope: "extension",
        scopeId: id,
        dailyLimitMinutes: body.dailyLimitMinutes ?? NO_SPEND_LIMIT,
        monthlyLimitMinutes: body.monthlyLimitMinutes ?? NO_SPEND_LIMIT,
      });
    });
    return cleared ? { ok: true, cleared: true } : { ok: true };
  });

  app.get("/api/v1/admin/extensions/export", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const rows = await db.select().from(extensions).orderBy(extensions.number);
    const header = "number,name,email,dnd,portalEnabled\n";
    // The mark and the charset make spreadsheets read Turkish letters as UTF-8.
    const csv =
      CSV_BOM +
      header +
      rows
        .map((r) =>
          [r.number, r.name, r.email ?? "", r.dnd, r.portalEnabled].map(csvCell).join(","),
        )
        .join("\n");
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", "attachment; filename=extensions.csv");
    return csv;
  });

  app.post("/api/v1/admin/extensions/import", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const body = z.object({ csv: z.string().min(1) }).parse(req.body);
    const records = parseCsv(body.csv);
    // With a header row the columns are found by name; without one they are
    // in export order. A column the file does not carry is `undefined` below
    // and leaves that field of an existing extension as it is.
    const head = records[0]?.map((c) => c.toLowerCase()) ?? [];
    const hasHeader = head.includes("number");
    // Headerless rows start with the extension number. Anything else (prose,
    // JSON, another export) would be counted as rejected rows and answered
    // like an import that found nothing to do.
    if (!hasHeader && !/^\d+$/.test(head[0] ?? "")) {
      return reply.code(400).send({ error: "This is not an extensions CSV file" });
    }
    const columns = hasHeader ? head : CSV_COLUMNS;
    let created = 0;
    let updated = 0;
    // Same contract as the create route: rows that would fail
    // ExtensionCreateSchema (number /^\d{2,6}$/, name 1–100 chars) are skipped
    // and counted, not silently inserted into the generated pjsip/dialplan.
    const importRowSchema = ExtensionCreateSchema.pick({ number: true, name: true, email: true });
    let rejected = 0;
    // Passwords for extensions created by this import. One password serves both
    // the portal login and the SIP registration, so they are generated together.
    const credentials: Array<{ number: string; portalPassword: string }> = [];
    for (const record of records.slice(hasHeader ? 1 : 0)) {
      const cell = (column: string): string | undefined => record[columns.indexOf(column)];
      const email = cell("email");
      const row = importRowSchema.safeParse({
        number: cell("number"),
        name: cell("name") ?? "",
        email: email || null,
      });
      if (!row.success) {
        rejected++;
        continue;
      }
      const rowNumber = row.data.number;
      const rowName = row.data.name;
      const dnd = csvFlag(cell("dnd"), false);
      const portalEnabled = csvFlag(cell("portalenabled"), true);
      const existing = await db.select().from(extensions).where(eq(extensions.number, rowNumber));
      if (existing[0]) {
        await db
          .update(extensions)
          .set({
            name: rowName,
            ...(email !== undefined && { email: email || null }),
            ...(dnd !== undefined && { dnd }),
            ...(portalEnabled !== undefined && { portalEnabled }),
            updatedAt: new Date(),
          })
          .where(eq(extensions.id, existing[0].id));
        updated++;
      } else if (await dialNumberConflict(rowNumber)) {
        // The number dials an IVR flow, queue or ring group already.
        rejected++;
      } else {
        // Same credential path as the create route: one generated password
        // serves both the portal login and the SIP registration. It is never
        // derived from the extension number, which would be guessable.
        const portalPassword = randomSecret(12);
        await db.insert(extensions).values({
          number: rowNumber,
          name: rowName,
          email: email || null,
          ...extensionCredentials(portalPassword),
          dnd: dnd ?? false,
          portalEnabled: portalEnabled ?? true,
        });
        created++;
        credentials.push({ number: rowNumber, portalPassword });
      }
    }
    await writeAsteriskConfig();
    await writeAudit({
      actor: actor as never,
      action: "extension.import",
      after: { created, updated, rejected },
      ip: req.ip,
    });
    return { created, updated, rejected, credentials };
  });
}
