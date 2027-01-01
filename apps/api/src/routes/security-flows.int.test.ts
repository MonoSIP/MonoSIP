import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";
import { db } from "../db/client.js";
import { auditLog, ipBans, trunks } from "../db/schema.js";
import { config } from "../config.js";
import { clearLoginFailures, isIpBanned, recordLoginFailure } from "../lib/login-guard.js";
import { restoreSettings, setSettings, snapshotSettings } from "../test/jobs-harness.js";
import { isIpOrCidr } from "./security.js";

/**
 * Behaviour of the security routes beyond the auth gate (security.int.test.ts):
 * ban CRUD, the in-memory login-ban view, firewall exports, the status card,
 * the fail2ban webhook and the ACL re-apply action.
 */

let app: FastifyInstance;
let fx: Fixtures;
let snapshot: unknown;
const banIps = new Set<string>();
const trunkIds: string[] = [];
const MEMORY_IP = "192.0.2.201";

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  snapshot = await snapshotSettings();
});

afterAll(async () => {
  await restoreSettings(snapshot);
  await app.close();
  await closeDb();
});

beforeEach(async () => {
  fx = await seedActors();
});

afterEach(async () => {
  clearLoginFailures(MEMORY_IP);
  if (banIps.size) await db.delete(ipBans).where(inArray(ipBans.ip, [...banIps]));
  banIps.clear();
  if (trunkIds.length) await db.delete(trunks).where(inArray(trunks.id, trunkIds.splice(0)));
  await cleanupActors(fx);
});

const internal = () => ({ "x-monosip-internal": config.internalApiSecret });

async function banRow(ip: string) {
  const [row] = await db
    .select()
    .from(ipBans)
    .where(and(eq(ipBans.ip, ip), eq(ipBans.active, true)));
  return row;
}

describe("isIpOrCidr", () => {
  it.each([
    "203.0.113.4",
    "203.0.113.0/24",
    "0.0.0.0/0",
    "2001:db8::1",
    "2001:db8::/32",
    "::1/128",
  ])("accepts %s", (v) => {
    expect(isIpOrCidr(v)).toBe(true);
  });

  it.each([
    "abc",
    "999.1.1.1",
    "203.0.113.4/33",
    "2001:db8::/129",
    "203.0.113.4/",
    "203.0.113.4/x",
    "203.0.113.4/24/1",
    "/24",
    "203.0.113.4\n[evil]",
    "example.com",
  ])("rejects %j", (v) => {
    expect(isIpOrCidr(v)).toBe(false);
  });
});

describe("POST /api/v1/admin/security/bans", () => {
  it("stores a timed manual ban and audits it", async () => {
    banIps.add("198.51.100.41");
    const before = Date.now();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
      payload: { ip: " 198.51.100.41 ", reason: "scanner", expiresMinutes: 10 },
    });
    expect(res.statusCode).toBe(200);
    const { id } = res.json() as { id: string };
    const row = await banRow("198.51.100.41");
    expect(row?.id).toBe(id);
    expect(row?.source).toBe("manual");
    expect(row?.reason).toBe("scanner");
    const exp = row!.expiresAt!.getTime();
    expect(exp).toBeGreaterThanOrEqual(before + 10 * 60_000 - 1000);
    expect(exp).toBeLessThanOrEqual(Date.now() + 10 * 60_000 + 1000);
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "security.ban"), eq(auditLog.objectId, id)));
    expect(audits.length).toBe(1);
  });

  it("treats expiresMinutes 0 (or absent) as a permanent ban", async () => {
    banIps.add("198.51.100.42");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
      payload: { ip: "198.51.100.42", expiresMinutes: 0 },
    });
    expect(res.statusCode).toBe(200);
    expect((await banRow("198.51.100.42"))?.expiresAt).toBeNull();
  });

  it("accepts a CIDR range", async () => {
    banIps.add("198.51.100.0/24");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
      payload: { ip: "198.51.100.0/24" },
    });
    expect(res.statusCode).toBe(200);
  });

  it.each(["not-an-ip", "1.2.3.4\n[x]\npermit=0.0.0.0/0", "10.0.0.0/99"])(
    "rejects %j so it can never reach the Asterisk ACL",
    async (ip) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/security/bans",
        headers: auth(fx.adminToken),
        payload: { ip },
      });
      expect(res.statusCode).toBe(400);
      const rows = await db.select().from(ipBans).where(eq(ipBans.ip, ip));
      expect(rows).toEqual([]);
    },
  );
});

describe("GET /api/v1/admin/security/bans", () => {
  it("lists DB bans next to in-memory login bans", async () => {
    await setSettings({ securityLoginMaxRetry: 3 });
    banIps.add("198.51.100.43");
    await app.inject({
      method: "POST",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
      payload: { ip: "198.51.100.43" },
    });
    for (let i = 0; i < 3; i++) recordLoginFailure(MEMORY_IP, { maxRetry: 3, banMinutes: 5 });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      bans: Array<{ ip: string }>;
      memoryBans: Array<{ ip: string; count: number; expiresAt: string; source: string }>;
    };
    expect(body.bans.some((b) => b.ip === "198.51.100.43")).toBe(true);
    const mem = body.memoryBans.find((m) => m.ip === MEMORY_IP);
    expect(mem).toMatchObject({ count: 3, source: "login" });
    expect(new Date(mem!.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("hides memory rows that are below the configured threshold", async () => {
    await setSettings({});
    recordLoginFailure(MEMORY_IP, { maxRetry: 8 });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
    });
    const body = res.json() as { memoryBans: Array<{ ip: string }> };
    expect(body.memoryBans.some((m) => m.ip === MEMORY_IP)).toBe(false);
  });
});

describe("ban guards", () => {
  const post = (payload: object, remoteAddress?: string) =>
    app.inject({
      method: "POST",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
      payload,
      remoteAddress,
    });

  it.each(["0.0.0.0/0", "::/0", "10.0.0.0/0"])("refuses the catch-all range %s", async (ip) => {
    const res = await post({ ip });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/every address/i);
    expect(await banRow(ip)).toBeUndefined();
  });

  it("refuses a ban of the requesting admin's own address, alone or inside a range", async () => {
    for (const ip of ["127.0.0.1", "127.0.0.0/8"]) {
      const res = await post({ ip });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/your own address \(127\.0\.0\.1\)/);
      expect(await banRow(ip)).toBeUndefined();
    }
  });

  it("the fail2ban webhook refuses a catch-all range too", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/internal/security/ban",
      headers: internal(),
      payload: { ip: "0.0.0.0/0" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/every address/i);
    expect(await banRow("0.0.0.0/0")).toBeUndefined();
  });

  it("a CIDR ban blocks admin requests from inside the range only", async () => {
    banIps.add("203.0.113.128/25");
    expect((await post({ ip: "203.0.113.128/25" })).statusCode).toBe(200);
    const from = (remoteAddress: string) =>
      app.inject({
        method: "GET",
        url: "/api/v1/admin/security/status",
        headers: auth(fx.adminToken),
        remoteAddress,
      });
    const inside = await from("203.0.113.200");
    expect(inside.statusCode).toBe(403);
    expect(inside.json()).toMatchObject({ error: "IP temporarily banned" });
    expect((await from("203.0.113.5")).statusCode).toBe(200);
  });
});

describe("DELETE /api/v1/admin/security/bans/:id", () => {
  it("lifts the in-memory login lockout of the address with the ban", async () => {
    for (let i = 0; i < 8; i++) recordLoginFailure(MEMORY_IP);
    expect(isIpBanned(MEMORY_IP)).toBe(true);
    banIps.add(MEMORY_IP);
    const [ban] = await db.insert(ipBans).values({ ip: MEMORY_IP, source: "login", active: true }).returning();
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/security/bans/${ban.id}`,
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(isIpBanned(MEMORY_IP)).toBe(false);
  });

  it("lifting a range ban lifts the lockouts inside it", async () => {
    for (let i = 0; i < 8; i++) recordLoginFailure(MEMORY_IP);
    banIps.add("192.0.2.0/24");
    const [ban] = await db.insert(ipBans).values({ ip: "192.0.2.0/24", source: "manual", active: true }).returning();
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/security/bans/${ban.id}`,
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(isIpBanned(MEMORY_IP)).toBe(false);
  });

  it("deactivates the ban and audits it", async () => {
    banIps.add("198.51.100.44");
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/admin/security/bans",
      headers: auth(fx.adminToken),
      payload: { ip: "198.51.100.44" },
    });
    const { id } = created.json() as { id: string };
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/security/bans/${id}`,
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(await banRow("198.51.100.44")).toBeUndefined();
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "security.unban"), eq(auditLog.objectId, id)));
    expect(audits.length).toBe(1);
  });

  it("404s an unknown id", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/security/bans/00000000-0000-4000-8000-000000000000",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(404);
  });

  it("404s a malformed id instead of leaking a Postgres 500", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/security/bans/not-a-uuid",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects a non-admin caller", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/security/bans/00000000-0000-4000-8000-000000000000",
      headers: auth(fx.extensionToken),
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("GET /api/v1/admin/security/firewall-export", () => {
  beforeEach(async () => {
    const [t] = await db
      .insert(trunks)
      .values({ name: "fw-trunk", host: "sip.fw-test.example", enabled: true, status: "disabled" })
      .returning();
    trunkIds.push(t.id);
  });

  it("returns the JSON export by default with enabled trunk hosts", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/security/firewall-export",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { nftables: string; ufw: string };
    expect(typeof body.nftables).toBe("string");
    expect(typeof body.ufw).toBe("string");
    expect(JSON.stringify(body)).toContain("sip.fw-test.example");
  });

  it("serves nftables as a downloadable text file", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/security/firewall-export?format=nftables",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.headers["content-disposition"]).toContain("monosip-nftables.conf");
  });

  it("serves the ufw script as a downloadable text file", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/security/firewall-export?format=ufw",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toContain("monosip-ufw.sh");
  });
});

describe("GET /api/v1/admin/security/status", () => {
  it("reports configured lists and defaults", async () => {
    await setSettings({ adminIpAllowlist: ["127.0.0.1"], sipIpDenylist: ["203.0.113.0/24"] });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/admin/security/status",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      adminIpAllowlist: ["127.0.0.1"],
      portalIpAllowlist: [],
      sipIpAllowlist: [],
      sipIpDenylist: ["203.0.113.0/24"],
      securityLoginMaxRetry: 8,
      securityLoginBanMinutes: 15,
      clientIp: "127.0.0.1",
    });
    await setSettings({});
  });
});

describe("POST /api/v1/internal/security/ban (fail2ban webhook)", () => {
  it("bans for the given bantime with the reason", async () => {
    banIps.add("203.0.113.61");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/internal/security/ban",
      headers: internal(),
      payload: { ip: "203.0.113.61", bantime: "120", reason: "sip scan" },
    });
    expect(res.statusCode).toBe(200);
    const row = await banRow("203.0.113.61");
    expect(row).toMatchObject({ source: "fail2ban", reason: "sip scan" });
    const ttl = row!.expiresAt!.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(100_000);
    expect(ttl).toBeLessThanOrEqual(120_000);
  });

  it("falls back to the jail name and a 15-minute ban", async () => {
    banIps.add("203.0.113.62");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/internal/security/ban",
      headers: internal(),
      payload: { ip: "203.0.113.62", jail: "asterisk", bantime: 0 },
    });
    expect(res.statusCode).toBe(200);
    const row = await banRow("203.0.113.62");
    expect(row?.reason).toBe("asterisk");
    const ttl = row!.expiresAt!.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(880_000);
    expect(ttl).toBeLessThanOrEqual(900_000);
  });

  it("uses a generic reason when neither reason nor jail is given", async () => {
    banIps.add("203.0.113.63");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/internal/security/ban",
      headers: internal(),
      payload: { ip: "203.0.113.63" },
    });
    expect(res.statusCode).toBe(200);
    expect((await banRow("203.0.113.63"))?.reason).toBe("fail2ban");
  });

  it("rejects a non-IP value from the webhook as well", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/internal/security/ban",
      headers: internal(),
      payload: { ip: "evil\ndeny=0.0.0.0/0" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /api/v1/admin/security/apply-sip-acl", () => {
  it("reloads Asterisk and audits the action", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/security/apply-sip-acl",
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(typeof (res.json() as { ok: unknown }).ok).toBe("boolean");
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "security.apply_sip_acl"), eq(auditLog.actorId, fx.adminId)));
    expect(audits.length).toBe(1);
  });

  it("rejects a portal session", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/security/apply-sip-acl",
      headers: auth(fx.extensionToken),
    });
    expect(res.statusCode).toBe(401);
  });
});
