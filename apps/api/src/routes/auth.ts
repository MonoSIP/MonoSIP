import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { and, eq, ne, sql } from "drizzle-orm";
import { AdminLoginSchema, PortalLoginSchema } from "@monosip/shared";
import {
  COOKIE, LEGACY_COOKIE,
  destroySession,
  getSessionToken,
  loginAdmin,
  loginExtension,
  requireAdmin,
  resolveActor,
} from "../lib/auth.js";
import { scryptHash, scryptVerify } from "../lib/crypto.js";
import { db } from "../db/client.js";
import { admins, sessions } from "../db/schema.js";
import { generateTotpSecret, totpQrDataUrl, totpUri, verifyTotp } from "../lib/totp.js";
import { writeAudit } from "../lib/audit.js";
import { clientIsHttps } from "../lib/public-identity.js";
import { closeSocketsForSession } from "./ws.js";

function sessionCookie(req: {
  protocol: string;
  // Index signature so Fastify's IncomingHttpHeaders is assignable here.
  headers: { "x-forwarded-proto"?: string | string[]; [key: string]: string | string[] | undefined };
}) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: clientIsHttps(req.headers, req.protocol),
    maxAge: 7 * 86400,
  };
}

export async function authRoutes(app: FastifyInstance) {
  app.post("/api/v1/admin/auth/login", async (req, reply) => {
    const { isIpBanned, recordLoginFailure, clearLoginFailures } = await import(
      "../lib/login-guard.js"
    );
    const { loadSecuritySettings } = await import("../lib/security-settings.js");
    const { isIpActivelyBanned, upsertIpBan } = await import("../lib/ip-bans.js");
    const ip = req.ip || "unknown";
    let maxRetry = 8;
    let banMinutes = 15;
    try {
      const s = await loadSecuritySettings();
      maxRetry = s.securityLoginMaxRetry;
      banMinutes = s.securityLoginBanMinutes;
      const { ipAllowed } = await import("../lib/ip-allowlist.js");
      if (!ipAllowed(ip, s.adminIpAllowlist)) {
        return reply.code(403).send({ error: "Admin login not allowed from this IP" });
      }
    } catch {
      /* allow if settings unreadable */
    }
    if (await isIpActivelyBanned(ip) || isIpBanned(ip, maxRetry)) {
      return reply.code(429).send({ error: "Too many failed logins — try later" });
    }
    const body = AdminLoginSchema.parse(req.body);
    const result = await loginAdmin(body.email, body.password, body.totpCode);
    if ("error" in result) {
      const { banned } = recordLoginFailure(ip, { maxRetry, banMinutes });
      const { securityLog } = await import("../lib/security-log.js");
      await securityLog(
        `POST /api/v1/admin/auth/login HTTP/1.1" 401 remoteAddress:${ip}`,
      );
      if (banned) {
        await upsertIpBan({
          ip,
          source: "login",
          reason: "admin login flood",
          expiresAt: new Date(Date.now() + banMinutes * 60_000),
        });
        await securityLog(`[security] admin login ban ip=${ip}`);
        console.warn(`[security] admin login ban ip=${ip}`);
      }
      return reply.code(401).send(result);
    }
    clearLoginFailures(ip);
    reply.setCookie(COOKIE, result.token, sessionCookie(req));
    return { ok: true };
  });

  app.post("/api/v1/admin/auth/totp/setup", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const secret = generateTotpSecret();
    await db
      .update(admins)
      .set({ totpSecret: secret, totpEnabled: false })
      .where(eq(admins.id, actor.id));
    const otpauth = totpUri(actor.email, secret);
    const qr = await totpQrDataUrl(actor.email, secret);
    return { secret, qr, otpauth };
  });

  app.post("/api/v1/admin/auth/totp/enable", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const body = z.object({ code: z.string().min(6) }).parse(req.body);
    const [admin] = await db.select().from(admins).where(eq(admins.id, actor.id));
    if (!admin?.totpSecret || !verifyTotp(body.code, admin.totpSecret)) {
      return reply.code(400).send({ error: "Invalid TOTP code" });
    }
    await db.update(admins).set({ totpEnabled: true }).where(eq(admins.id, actor.id));
    await writeAudit({
      actor: actor as never,
      action: "admin.totp_enable",
      objectId: actor.id,
      ip: req.ip,
    });
    return { ok: true };
  });

  app.post("/api/v1/admin/auth/totp/disable", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const body = z.object({ code: z.string().min(6) }).parse(req.body);
    const [admin] = await db.select().from(admins).where(eq(admins.id, actor.id));
    if (!admin?.totpSecret || !verifyTotp(body.code, admin.totpSecret)) {
      return reply.code(400).send({ error: "Invalid TOTP code" });
    }
    await db
      .update(admins)
      .set({ totpEnabled: false, totpSecret: null })
      .where(eq(admins.id, actor.id));
    // Turning two-factor off weakens the account: it belongs in the audit log
    // just as much as turning it on.
    await writeAudit({
      actor: actor as never,
      action: "admin.totp_disable",
      objectId: actor.id,
      ip: req.ip,
    });
    return { ok: true };
  });

  app.post("/api/v1/admin/auth/password", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const body = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8).max(128).optional(),
        email: z.string().trim().email().max(255).optional(),
      })
      .parse(req.body);
    const [admin] = await db.select().from(admins).where(eq(admins.id, actor.id));
    if (!admin || !scryptVerify(body.currentPassword, admin.passwordHash)) {
      return reply.code(401).send({ error: "Current password is wrong" });
    }
    const nextEmail = body.email?.toLowerCase();
    const emailChanged = !!nextEmail && nextEmail !== admin.email.toLowerCase();
    if (emailChanged) {
      const [taken] = await db
        .select({ id: admins.id })
        .from(admins)
        .where(sql`lower(${admins.email}) = ${nextEmail}`)
        .limit(1);
      if (taken && taken.id !== admin.id) {
        return reply.code(409).send({ error: "That email is already in use" });
      }
    }
    const passwordChanged = body.newPassword != null;
    if (!emailChanged && !passwordChanged) {
      return reply.code(400).send({ error: "Nothing to change" });
    }
    if (passwordChanged && body.currentPassword === body.newPassword) {
      return reply.code(400).send({ error: "New password must be different" });
    }
    await db
      .update(admins)
      .set({
        ...(emailChanged ? { email: nextEmail } : {}),
        ...(passwordChanged ? { passwordHash: scryptHash(body.newPassword!) } : {}),
      })
      .where(eq(admins.id, actor.id));
    // requireAdmin resolved the actor from this token, so it is always present.
    const token = getSessionToken(req)!;
    await db.delete(sessions).where(
      and(
        eq(sessions.actorType, "admin"),
        eq(sessions.actorId, actor.id),
        ne(sessions.token, token),
      ),
    );
    // One request may change both; each change gets its own audit entry so a
    // password change is never hidden behind an email change.
    if (emailChanged) {
      await writeAudit({
        actor,
        action: "admin.email_change",
        objectId: actor.id,
        after: { email: nextEmail },
        ip: req.ip,
      });
    }
    if (passwordChanged) {
      await writeAudit({
        actor,
        action: "admin.password_change",
        objectId: actor.id,
        ip: req.ip,
      });
    }
    return { ok: true };
  });

  app.get("/api/v1/admin/auth/totp/status", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const [admin] = await db.select().from(admins).where(eq(admins.id, actor.id));
    return { enabled: !!admin?.totpEnabled };
  });

  app.post("/api/v1/auth/login", async (req, reply) => {
    const { isIpBanned, recordLoginFailure, clearLoginFailures } = await import(
      "../lib/login-guard.js"
    );
    const { loadSecuritySettings } = await import("../lib/security-settings.js");
    const { isIpActivelyBanned, upsertIpBan } = await import("../lib/ip-bans.js");
    const { ipAllowed } = await import("../lib/ip-allowlist.js");
    const ip = req.ip || "unknown";
    let maxRetry = 8;
    let banMinutes = 15;
    try {
      const s = await loadSecuritySettings();
      maxRetry = s.securityLoginMaxRetry;
      banMinutes = s.securityLoginBanMinutes;
      if (!ipAllowed(ip, s.portalIpAllowlist)) {
        return reply.code(403).send({ error: "Portal login not allowed from this IP" });
      }
    } catch {
      /* allow */
    }
    if (await isIpActivelyBanned(ip) || isIpBanned(ip, maxRetry)) {
      return reply.code(429).send({ error: "Too many failed logins — try later" });
    }
    const body = PortalLoginSchema.parse(req.body);
    const result = await loginExtension(body.extension, body.password);
    if ("error" in result) {
      const { banned } = recordLoginFailure(ip, { maxRetry, banMinutes });
      if (banned) {
        await upsertIpBan({
          ip,
          source: "login",
          reason: "portal login flood",
          expiresAt: new Date(Date.now() + banMinutes * 60_000),
        });
      }
      return reply.code(401).send(result);
    }
    clearLoginFailures(ip);
    reply.setCookie(COOKIE, result.token, sessionCookie(req));
    return { ok: true };
  });

  app.post("/api/v1/auth/logout", async (req, reply) => {
    const token = getSessionToken(req);
    // A session cookie from before the rename must end too
    const legacy = req.cookies?.[LEGACY_COOKIE];
    for (const ended of new Set([token, legacy])) {
      if (!ended) continue;
      await destroySession(ended);
      // Live-event sockets of this login stop now, not at their next re-check.
      closeSocketsForSession(ended);
    }
    // Clear with the same Secure flag the login set for this scheme. A reply
    // carries one Set-Cookie per name (a second clearCookie replaces the first),
    // and a browser ignores a Secure Set-Cookie on plain HTTP, so always sending
    // the Secure variant left the cookie in place on HTTP-only deployments.
    const { secure } = sessionCookie(req);
    for (const name of [COOKIE, LEGACY_COOKIE]) {
      reply.clearCookie(name, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure,
      });
    }
    return { ok: true };
  });

  app.get("/api/v1/auth/me", async (req, reply) => {
    const actor = await resolveActor(getSessionToken(req));
    if (!actor) return reply.code(401).send({ error: "Unauthorized" });
    return { actor };
  });
}
