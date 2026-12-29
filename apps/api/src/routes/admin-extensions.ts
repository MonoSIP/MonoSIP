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
import { csvCell } from "../lib/csv.js";
import { tryReloadAsterisk, writeAsteriskConfig } from "../asterisk/config-writer.js";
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
 * Splits one CSV line into cells, honouring the quoting `csvCell` writes on
 * export ("a, b" and doubled quotes), so an exported file imports unchanged.
 */
export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.trim() === "") {
      cur = "";
      quoted = true;
    } else if (ch === ",") {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}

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
    if (!row) return reply.code(404).send({ error: "Not found" });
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
    await db.delete(extensions).where(eq(extensions.id, id));
    await writeAudit({
      actor,
      action: "extension.delete",
      objectType: "extension",
      objectId: id,
      ip: req.ip,
    });
    await tryReloadAsterisk();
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
    await db.delete(extensionForwarding).where(eq(extensionForwarding.extensionId, id));
    if (rules.length) {
      await db.insert(extensionForwarding).values(
        rules.map((r) => ({
          extensionId: id,
          condition: r.condition,
          ringSeconds: r.ringSeconds,
          destType: r.destType,
          destId: r.destId,
        })),
      );
    }
    await writeAudit({
      actor,
      action: "extension.forwarding",
      objectType: "extension",
      objectId: id,
      after: rules,
      ip: req.ip,
    });
    const { tryReloadAsterisk } = await import("../asterisk/config-writer.js");
    void tryReloadAsterisk();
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
    void tryReloadAsterisk();
    await writeAudit({
      actor,
      action: "extension.reset_password",
      objectType: "extension",
      objectId: id,
      ip: req.ip,
    });
    return { portalPassword };
  });

  app.get("/api/v1/admin/extensions/:id/spend-limit", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const [row] = await db
      .select()
      .from(spendLimits)
      .where(and(eq(spendLimits.scope, "extension"), eq(spendLimits.scopeId, id)))
      .limit(1);
    return row
      ? {
          dailyLimitMinutes: row.dailyLimitMinutes,
          monthlyLimitMinutes: row.monthlyLimitMinutes,
        }
      : { dailyLimitMinutes: null, monthlyLimitMinutes: null };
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
    await db
      .delete(spendLimits)
      .where(and(eq(spendLimits.scope, "extension"), eq(spendLimits.scopeId, id)));
    if (body.dailyLimitMinutes == null && body.monthlyLimitMinutes == null) {
      return { ok: true, cleared: true };
    }
    await db.insert(spendLimits).values({
      scope: "extension",
      scopeId: id,
      dailyLimitMinutes: body.dailyLimitMinutes ?? 1000,
      monthlyLimitMinutes: body.monthlyLimitMinutes ?? 20000,
    });
    return { ok: true };
  });

  app.get("/api/v1/admin/extensions/export", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const rows = await db.select().from(extensions);
    const header = "number,name,email,dnd,portalEnabled\n";
    const csv =
      header +
      rows
        .map((r) =>
          [r.number, r.name, r.email ?? "", r.dnd, r.portalEnabled].map(csvCell).join(","),
        )
        .join("\n");
    reply.header("content-type", "text/csv");
    reply.header("content-disposition", "attachment; filename=extensions.csv");
    return csv;
  });

  app.post("/api/v1/admin/extensions/import", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const body = z.object({ csv: z.string().min(1) }).parse(req.body);
    const lines = body.csv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const start = lines[0]?.toLowerCase().startsWith("number") ? 1 : 0;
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
    for (const line of lines.slice(start)) {
      const [number, name, email, dnd, portalEnabled] = parseCsvLine(line);
      const row = importRowSchema.safeParse({
        number,
        name: name ?? "",
        email: email || null,
      });
      if (!row.success) {
        rejected++;
        continue;
      }
      const rowNumber = row.data.number;
      const rowName = row.data.name;
      const existing = await db.select().from(extensions).where(eq(extensions.number, rowNumber));
      if (existing[0]) {
        await db
          .update(extensions)
          .set({
            name: rowName,
            email: email || null,
            dnd: dnd === "true" || dnd === "1",
            portalEnabled: portalEnabled !== "false" && portalEnabled !== "0",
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
          dnd: dnd === "true" || dnd === "1",
          portalEnabled: portalEnabled !== "false" && portalEnabled !== "0",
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
