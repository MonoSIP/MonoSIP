import type { FastifyInstance } from "fastify";
import { isIP } from "node:net";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { trunks } from "../db/schema.js";
import { requireAdmin } from "../lib/auth.js";
import { writeAudit } from "../lib/audit.js";
import {
  deactivateIpBan,
  listActiveIpBans,
  upsertIpBan,
} from "../lib/ip-bans.js";
import { clearLoginFailures, listMemoryBans } from "../lib/login-guard.js";
import { ipInRange, isCatchAllRange } from "../lib/ip-match.js";
import { loadSecuritySettings } from "../lib/security-settings.js";
import { buildFirewallExport } from "../lib/firewall-export.js";
import { requireInternalSecret } from "../lib/internal-auth.js";
import { tryReloadAsterisk } from "../asterisk/config-writer.js";

/**
 * A ban is written verbatim into the Asterisk named ACL (`deny=<ip>`), so it
 * must be a bare IPv4/IPv6 address or CIDR. Anything else (a hostname, a typo,
 * an embedded newline) would break the ACL file or inject extra config lines.
 */
export function isIpOrCidr(value: string): boolean {
  const [addr, prefix, ...rest] = value.split("/");
  if (rest.length || !addr) return false;
  const family = isIP(addr);
  if (!family) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

const BanIp = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .refine(isIpOrCidr, { message: "Expected an IP address or CIDR" });

const CATCH_ALL_REFUSED = "A ban of every address (prefix /0) is not allowed";

export async function securityRoutes(app: FastifyInstance) {
  app.get("/api/v1/admin/security/bans", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const s = await loadSecuritySettings();
    const dbBans = await listActiveIpBans();
    const memory = listMemoryBans(s.securityLoginMaxRetry);
    return {
      bans: dbBans,
      memoryBans: memory.map((m) => ({
        ip: m.ip,
        count: m.count,
        expiresAt: new Date(m.until).toISOString(),
        source: "login" as const,
      })),
    };
  });

  app.post("/api/v1/admin/security/bans", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const body = z
      .object({
        ip: BanIp,
        reason: z.string().optional(),
        expiresMinutes: z.number().int().min(0).optional(),
      })
      .parse(req.body);
    // Bans also feed the SIP ACL: either of these cuts the PBX off, and the
    // second leaves nobody able to undo it from this address.
    if (isCatchAllRange(body.ip)) {
      return reply.code(400).send({ error: CATCH_ALL_REFUSED });
    }
    if (ipInRange(req.ip, body.ip)) {
      return reply.code(400).send({
        error: `This ban covers your own address (${req.ip}) and would lock you out`,
      });
    }
    const expiresAt =
      body.expiresMinutes && body.expiresMinutes > 0
        ? new Date(Date.now() + body.expiresMinutes * 60_000)
        : null;
    const { id } = await upsertIpBan({
      ip: body.ip,
      source: "manual",
      reason: body.reason,
      expiresAt,
    });
    await writeAudit({
      actor: actor as never,
      action: "security.ban",
      objectId: id,
      after: { ip: body.ip, expiresAt },
      ip: req.ip,
    });
    void tryReloadAsterisk();
    return { ok: true, id };
  });

  app.delete("/api/v1/admin/security/bans/:id", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const { id } = req.params as { id: string };
    // ip_bans.id is a uuid column: a malformed id would surface as a 500 from Postgres.
    const lifted = z.string().uuid().safeParse(id).success ? await deactivateIpBan(id) : null;
    if (!lifted) return reply.code(404).send({ error: "Not found" });
    // The login guard keeps its own lockout in memory; without this the address
    // stays refused until that expires although the ban is gone.
    clearLoginFailures(lifted.ip);
    await writeAudit({
      actor: actor as never,
      action: "security.unban",
      objectId: id,
      ip: req.ip,
    });
    void tryReloadAsterisk();
    return { ok: true };
  });

  app.get("/api/v1/admin/security/firewall-export", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const s = await loadSecuritySettings();
    const trks = await db.select().from(trunks).where(eq(trunks.enabled, true));
    const trunkHosts = trks.map((t) => t.host).filter(Boolean);
    const exp = buildFirewallExport({ settings: s, trunkHosts });
    const format = (req.query as { format?: string }).format ?? "json";
    if (format === "nftables") {
      reply.header("content-type", "text/plain; charset=utf-8");
      reply.header("content-disposition", 'attachment; filename="monosip-nftables.conf"');
      return exp.nftables;
    }
    if (format === "ufw") {
      reply.header("content-type", "text/plain; charset=utf-8");
      reply.header("content-disposition", 'attachment; filename="monosip-ufw.sh"');
      return exp.ufw;
    }
    return exp;
  });

  app.get("/api/v1/admin/security/status", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const s = await loadSecuritySettings();
    return {
      adminIpAllowlist: s.adminIpAllowlist,
      portalIpAllowlist: s.portalIpAllowlist,
      sipIpAllowlist: s.sipIpAllowlist,
      sipIpDenylist: s.sipIpDenylist,
      securityLoginMaxRetry: s.securityLoginMaxRetry,
      securityLoginBanMinutes: s.securityLoginBanMinutes,
      fail2banHint:
        "Lab: docker compose --profile fail2ban up -d (mounts Asterisk log volume)",
      clientIp: req.ip,
    };
  });

  /** Fail2ban action webhook → panel ban list */
  app.post("/api/v1/internal/security/ban", async (req, reply) => {
    if (!requireInternalSecret(req, reply)) return;
    const body = z
      .object({
        ip: BanIp,
        reason: z.string().optional(),
        bantime: z.coerce.number().int().optional(),
        jail: z.string().optional(),
      })
      .parse(req.body);
    if (isCatchAllRange(body.ip)) {
      return reply.code(400).send({ error: CATCH_ALL_REFUSED });
    }
    const expiresAt =
      body.bantime && body.bantime > 0
        ? new Date(Date.now() + body.bantime * 1000)
        : new Date(Date.now() + 900_000);
    const { id } = await upsertIpBan({
      ip: body.ip,
      source: "fail2ban",
      reason: body.reason ?? body.jail ?? "fail2ban",
      expiresAt,
    });
    void tryReloadAsterisk();
    return { ok: true, id };
  });

  /** After security settings change, rewrite Asterisk ACL */
  app.post("/api/v1/admin/security/apply-sip-acl", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor) return;
    const ok = await tryReloadAsterisk();
    await writeAudit({
      actor: actor as never,
      action: "security.apply_sip_acl",
      ip: req.ip,
    });
    return { ok };
  });
}
