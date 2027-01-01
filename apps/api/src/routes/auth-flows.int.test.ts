import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { authenticator } from "otplib";
import { and, eq, inArray } from "drizzle-orm";
import {
  buildApp,
  cleanupCredentials,
  closeDb,
  seedCredentials,
  type Credentials,
} from "../test/helpers.js";
import { clearLoginFailures } from "../lib/login-guard.js";
import { db } from "../db/client.js";
import { admins, auditLog, extensions, ipBans, sessions } from "../db/schema.js";
import { restoreSettings, setSettings, snapshotSettings } from "../test/jobs-harness.js";

const closeSockets = vi.hoisted(() => vi.fn((_token: string) => 0));
vi.mock("./ws.js", async (original) => ({
  ...(await original<typeof import("./ws.js")>()),
  closeSocketsForSession: closeSockets,
}));

/**
 * Flow-level contract for routes/auth.ts: lockout, the settings-driven IP
 * allowlists, the full TOTP lifecycle, password/email change edge cases and
 * logout of both cookie names.
 *
 * Requests arrive through a trusted loopback proxy with X-Forwarded-For, so
 * every lockout in this file lands on a documentation IP and never on
 * 127.0.0.1, which the other suites share.
 */

const CLIENT_IP = "198.51.100.150";
const ADMIN_LOGIN = "/api/v1/admin/auth/login";
const PORTAL_LOGIN = "/api/v1/auth/login";
const fwd = { "x-forwarded-for": CLIENT_IP };

let app: FastifyInstance;
let creds: Credentials;
let snapshot: unknown;

beforeAll(async () => {
  app = await buildApp({ trustedProxyCidrs: ["127.0.0.1/32", "::1/128"] });
  await app.ready();
  snapshot = await snapshotSettings();
});

afterAll(async () => {
  await restoreSettings(snapshot);
  await app.close();
  await closeDb();
});

async function resetGuards() {
  clearLoginFailures(CLIENT_IP);
  await db.delete(ipBans).where(eq(ipBans.ip, CLIENT_IP));
}

beforeEach(async () => {
  await resetGuards();
  await setSettings({});
  creds = await seedCredentials();
});

afterEach(async () => {
  await resetGuards();
  await cleanupCredentials(creds);
});

function cookieValue(res: { headers: Record<string, unknown> }, name = "monosip_session") {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const hit = list.find((c) => c.startsWith(`${name}=`));
  return hit ? decodeURIComponent(hit.split(";")[0]!.split("=")[1]!) : undefined;
}

async function adminLogin(password = creds.adminPassword, totpCode?: string) {
  return app.inject({
    method: "POST",
    url: ADMIN_LOGIN,
    headers: fwd,
    payload: { email: creds.adminEmail, password, ...(totpCode ? { totpCode } : {}) },
  });
}

async function adminToken(): Promise<string> {
  const res = await adminLogin();
  expect(res.statusCode).toBe(200);
  return cookieValue(res)!;
}

const bearer = (token: string) => ({ ...fwd, authorization: `Bearer ${token}` });

async function auditsFor(action: string, objectId: string) {
  return db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.action, action), eq(auditLog.objectId, objectId)));
}

describe("admin login lockout", () => {
  it("bans the client after the configured failures, persists the ban, and blocks even the right password", async () => {
    await setSettings({ securityLoginMaxRetry: 3, securityLoginBanMinutes: 2 });
    for (let i = 0; i < 2; i++) expect((await adminLogin("wrong")).statusCode).toBe(401);
    expect(await db.select().from(ipBans).where(eq(ipBans.ip, CLIENT_IP))).toEqual([]);

    const third = await adminLogin("wrong");
    expect(third.statusCode).toBe(401);
    const [ban] = await db.select().from(ipBans).where(eq(ipBans.ip, CLIENT_IP));
    expect(ban).toMatchObject({ source: "login", reason: "admin login flood", active: true });
    const ttl = ban!.expiresAt!.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(100_000);
    expect(ttl).toBeLessThanOrEqual(120_000);

    const blocked = await adminLogin();
    expect(blocked.statusCode).toBe(429);
    expect(cookieValue(blocked)).toBeUndefined();
  });

  it("honours a DB ban on its own (e.g. after an API restart cleared memory)", async () => {
    await db.insert(ipBans).values({
      ip: CLIENT_IP,
      source: "login",
      reason: "admin login flood",
      active: true,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await adminLogin()).statusCode).toBe(429);
  });

  it("a successful login clears the failure counter", async () => {
    await setSettings({ securityLoginMaxRetry: 3 });
    expect((await adminLogin("wrong")).statusCode).toBe(401);
    expect((await adminLogin("wrong")).statusCode).toBe(401);
    expect((await adminLogin()).statusCode).toBe(200);
    // Two more failures would ban if the earlier ones still counted.
    expect((await adminLogin("wrong")).statusCode).toBe(401);
    expect((await adminLogin("wrong")).statusCode).toBe(401);
    expect((await adminLogin()).statusCode).toBe(200);
  });

  it("rejects a client outside the admin allowlist with 403", async () => {
    await setSettings({ adminIpAllowlist: ["10.200.0.0/16"] });
    const res = await adminLogin();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: "Admin login not allowed from this IP" });
  });

  it("falls back to defaults when the stored settings are unreadable", async () => {
    // Out-of-range values fail SettingsSchema; login must still work.
    await setSettings({ securityLoginMaxRetry: 9999 });
    expect((await adminLogin()).statusCode).toBe(200);
  });
});

describe("portal login lockout and allowlist", () => {
  async function portalLogin(password = creds.extensionPassword) {
    return app.inject({
      method: "POST",
      url: PORTAL_LOGIN,
      headers: fwd,
      payload: { extension: creds.extensionNumber, password },
    });
  }

  it("bans after the configured failures with a portal reason", async () => {
    await setSettings({ securityLoginMaxRetry: 3, securityLoginBanMinutes: 1 });
    for (let i = 0; i < 3; i++) expect((await portalLogin("nope")).statusCode).toBe(401);
    const [ban] = await db.select().from(ipBans).where(eq(ipBans.ip, CLIENT_IP));
    expect(ban?.reason).toBe("portal login flood");
    expect((await portalLogin()).statusCode).toBe(429);
  });

  it("rejects a client outside the portal allowlist with 403", async () => {
    await setSettings({ portalIpAllowlist: ["10.200.0.1"] });
    const res = await portalLogin();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: "Portal login not allowed from this IP" });
  });

  it("admits a client inside the portal allowlist", async () => {
    await setSettings({ portalIpAllowlist: [CLIENT_IP] });
    const res = await portalLogin();
    expect(res.statusCode).toBe(200);
    expect(cookieValue(res)).toBeTruthy();
  });

  it("still logs in when settings cannot be parsed", async () => {
    await setSettings({ securityLoginBanMinutes: -5 });
    expect((await portalLogin()).statusCode).toBe(200);
  });

  it("rejects a portal login once portal access is disabled", async () => {
    await db
      .update(extensions)
      .set({ portalEnabled: false })
      .where(eq(extensions.id, creds.extensionId));
    expect((await portalLogin()).statusCode).toBe(401);
  });
});

describe("TOTP lifecycle", () => {
  it("setup → enable → login needs the code → disable", async () => {
    const token = await adminToken();

    const status0 = await app.inject({
      method: "GET",
      url: "/api/v1/admin/auth/totp/status",
      headers: bearer(token),
    });
    expect(status0.json()).toEqual({ enabled: false });

    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/totp/setup",
      headers: bearer(token),
    });
    expect(setup.statusCode).toBe(200);
    const { secret, qr, otpauth } = setup.json() as { secret: string; qr: string; otpauth: string };
    expect(qr.startsWith("data:image/png;base64,")).toBe(true);
    expect(otpauth).toContain(encodeURIComponent(creds.adminEmail));
    expect(otpauth).toContain(`secret=${secret}`);
    const [pending] = await db.select().from(admins).where(eq(admins.id, creds.adminId));
    expect(pending).toMatchObject({ totpSecret: secret, totpEnabled: false });

    // Setup alone does not switch the challenge on.
    expect((await adminLogin()).statusCode).toBe(200);

    const enable = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/totp/enable",
      headers: bearer(token),
      payload: { code: authenticator.generate(secret) },
    });
    expect(enable.statusCode).toBe(200);
    expect(await auditsFor("admin.totp_enable", creds.adminId)).toHaveLength(1);

    const status1 = await app.inject({
      method: "GET",
      url: "/api/v1/admin/auth/totp/status",
      headers: bearer(token),
    });
    expect(status1.json()).toEqual({ enabled: true });

    const noCode = await adminLogin();
    expect(noCode.statusCode).toBe(401);
    expect(noCode.json()).toMatchObject({ needTotp: true });
    clearLoginFailures(CLIENT_IP);
    expect((await adminLogin(creds.adminPassword, authenticator.generate(secret))).statusCode).toBe(
      200,
    );

    const badDisable = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/totp/disable",
      headers: bearer(token),
      payload: { code: "000000" },
    });
    expect(badDisable.statusCode).toBe(400);
    const [still] = await db.select().from(admins).where(eq(admins.id, creds.adminId));
    expect(still?.totpEnabled).toBe(true);

    const disable = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/totp/disable",
      headers: bearer(token),
      payload: { code: authenticator.generate(secret) },
    });
    expect(disable.statusCode).toBe(200);
    const [after] = await db.select().from(admins).where(eq(admins.id, creds.adminId));
    expect(after).toMatchObject({ totpEnabled: false, totpSecret: null });
    expect(await auditsFor("admin.totp_disable", creds.adminId)).toHaveLength(1);
    expect((await adminLogin()).statusCode).toBe(200);
  });

  it("disable without a configured secret is a 400", async () => {
    const token = await adminToken();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/totp/disable",
      headers: bearer(token),
      payload: { code: "123456" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a code shorter than 6 digits as a validation error", async () => {
    const token = await adminToken();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/totp/enable",
      headers: bearer(token),
      payload: { code: "12" },
    });
    expect(res.statusCode).toBe(400);
  });

  it.each([
    ["POST", "/api/v1/admin/auth/totp/setup"],
    ["POST", "/api/v1/admin/auth/totp/enable"],
    ["POST", "/api/v1/admin/auth/totp/disable"],
    ["GET", "/api/v1/admin/auth/totp/status"],
    ["POST", "/api/v1/admin/auth/password"],
  ])("%s %s refuses a portal session", async (method, url) => {
    const login = await app.inject({
      method: "POST",
      url: PORTAL_LOGIN,
      headers: fwd,
      payload: { extension: creds.extensionNumber, password: creds.extensionPassword },
    });
    const token = cookieValue(login)!;
    const res = await app.inject({
      method: method as "GET",
      url,
      headers: bearer(token),
      payload: method === "POST" ? { code: "123456", currentPassword: "x" } : undefined,
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("password / email change edge cases", () => {
  async function change(token: string, payload: object) {
    return app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/password",
      headers: bearer(token),
      payload,
    });
  }

  it("400 when nothing changes (same email in another case, no new password)", async () => {
    const token = await adminToken();
    const res = await change(token, {
      currentPassword: creds.adminPassword,
      email: creds.adminEmail.toUpperCase(),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "Nothing to change" });
  });

  it("400 when the new password equals the current one", async () => {
    const token = await adminToken();
    const res = await change(token, {
      currentPassword: creds.adminPassword,
      newPassword: creds.adminPassword,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "New password must be different" });
  });

  it("changing both email and password audits both changes", async () => {
    const token = await adminToken();
    const nextEmail = `both-${Date.now()}@test.local`;
    const res = await change(token, {
      currentPassword: creds.adminPassword,
      newPassword: "brand-new-pw-1",
      email: nextEmail.toUpperCase(),
    });
    expect(res.statusCode).toBe(200);
    const [row] = await db.select().from(admins).where(eq(admins.id, creds.adminId));
    expect(row?.email).toBe(nextEmail);
    const emailAudits = await auditsFor("admin.email_change", creds.adminId);
    expect(emailAudits).toHaveLength(1);
    expect(emailAudits[0]?.after).toEqual({ email: nextEmail });
    expect(await auditsFor("admin.password_change", creds.adminId)).toHaveLength(1);
    // The old password no longer works, the new one does (with the new email).
    creds.adminEmail = nextEmail;
    expect((await adminLogin("admin-pw")).statusCode).toBe(401);
    expect((await adminLogin("brand-new-pw-1")).statusCode).toBe(200);
  });

  it("keeps the email when another admin already owns it (case-insensitive)", async () => {
    const other = await seedCredentials();
    try {
      const token = await adminToken();
      const res = await change(token, {
        currentPassword: creds.adminPassword,
        email: other.adminEmail.toUpperCase(),
      });
      expect(res.statusCode).toBe(409);
    } finally {
      await cleanupCredentials(other);
    }
  });

  it("a cookie-less bearer change still drops every other admin session", async () => {
    const t1 = await adminToken();
    const t2 = await adminToken();
    const res = await change(t1, { currentPassword: creds.adminPassword, newPassword: "another-pw-2" });
    expect(res.statusCode).toBe(200);
    const left = await db
      .select({ token: sessions.token })
      .from(sessions)
      .where(inArray(sessions.token, [t1, t2]));
    expect(left.map((r) => r.token)).toEqual([t1]);
  });
});

function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers["set-cookie"];
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String);
}

describe("logout", () => {
  it("ends both the current and a legacy-named session and clears both cookies", async () => {
    const current = await adminToken();
    const legacy = await adminToken();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: fwd,
      cookies: { monosip_session: current, dsip_session: legacy },
    });
    expect(res.statusCode).toBe(200);
    const left = await db
      .select()
      .from(sessions)
      .where(inArray(sessions.token, [current, legacy]));
    expect(left).toEqual([]);
    // Open live-event sockets of both logins are dropped with them.
    expect(closeSockets.mock.calls.map((c) => c[0]).sort()).toEqual([current, legacy].sort());
    const list = setCookies(res);
    expect(list.filter((c) => c.startsWith("monosip_session=;"))).toHaveLength(1);
    expect(list.filter((c) => c.startsWith("dsip_session=;"))).toHaveLength(1);
    // Plain HTTP: a Secure clear would be ignored by the browser.
    expect(list.some((c) => /;\s*Secure/i.test(c))).toBe(false);
    expect(list.every((c) => /Max-Age=0/.test(c))).toBe(true);
  });

  it("clears with the Secure flag when the browser used HTTPS", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { ...fwd, "x-forwarded-proto": "https" },
    });
    const list = setCookies(res);
    expect(list).toHaveLength(2);
    expect(list.every((c) => /;\s*Secure/i.test(c))).toBe(true);
  });

  it("ends a session presented only through the legacy cookie", async () => {
    const legacy = await adminToken();
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: fwd,
      cookies: { dsip_session: legacy },
    });
    expect(await db.select().from(sessions).where(eq(sessions.token, legacy))).toEqual([]);
  });

  it("ends a bearer-token session", async () => {
    const token = await adminToken();
    await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: bearer(token) });
    expect(await db.select().from(sessions).where(eq(sessions.token, token))).toEqual([]);
  });

  it("is a harmless no-op without any session", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: fwd });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });
});

describe("/api/v1/auth/me", () => {
  it("resolves a portal session to the extension actor", async () => {
    const login = await app.inject({
      method: "POST",
      url: PORTAL_LOGIN,
      headers: fwd,
      payload: { extension: creds.extensionNumber, password: creds.extensionPassword },
    });
    const token = cookieValue(login)!;
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: bearer(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      actor: { type: "extension", id: creds.extensionId, number: creds.extensionNumber },
    });
  });

  it("drops a live portal session once portal access is revoked", async () => {
    const login = await app.inject({
      method: "POST",
      url: PORTAL_LOGIN,
      headers: fwd,
      payload: { extension: creds.extensionNumber, password: creds.extensionPassword },
    });
    const token = cookieValue(login)!;
    await db
      .update(extensions)
      .set({ portalEnabled: false })
      .where(eq(extensions.id, creds.extensionId));
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: bearer(token) });
    expect(res.statusCode).toBe(401);
  });

  it("rejects an expired session", async () => {
    const token = await adminToken();
    await db
      .update(sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.token, token));
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: bearer(token) });
    expect(res.statusCode).toBe(401);
  });
});
