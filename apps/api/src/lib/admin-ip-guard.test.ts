import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  banned: new Set<string>(),
  allowlist: [] as string[],
  settingsError: null as Error | null,
  banError: null as Error | null,
}));

vi.mock("./ip-bans.js", () => ({
  isIpActivelyBanned: vi.fn(async (ip: string) => {
    if (state.banError) throw state.banError;
    return state.banned.has(ip);
  }),
}));
vi.mock("./security-settings.js", () => ({
  loadSecuritySettings: vi.fn(async () => {
    if (state.settingsError) throw state.settingsError;
    return { adminIpAllowlist: state.allowlist };
  }),
}));

const { enforceAdminIpAccess, shouldSkipAdminIpGuard } = await import("./admin-ip-guard.js");

let app: FastifyInstance;

beforeEach(async () => {
  app = Fastify({ trustProxy: true });
  app.addHook("onRequest", async (req, reply) => {
    await enforceAdminIpAccess(req, reply);
  });
  app.get("/api/v1/admin/extensions", async () => ({ data: "secret admin list" }));
  app.get("/api/v1/admin/extensions/:id", async () => ({ data: "one" }));
  app.post("/api/v1/admin/auth/login", async () => ({ login: true }));
  app.get("/api/v1/health", async () => ({ ok: true }));
  app.get("/api/v1/portal/me", async () => ({ me: true }));
  await app.ready();
});

afterEach(async () => {
  await app.close();
  state.banned.clear();
  state.allowlist = [];
  state.settingsError = null;
  state.banError = null;
});

const from = (ip: string) => ({ "x-forwarded-for": ip });

describe("enforceAdminIpAccess", () => {
  it("empty allowlist and no ban: admin routes open (lab)", async () => {
    const r = await app.inject({ url: "/api/v1/admin/extensions", headers: from("203.0.113.5") });
    expect(r.statusCode).toBe(200);
  });

  it("a banned address gets 403 on admin routes", async () => {
    state.banned.add("203.0.113.5");
    const r = await app.inject({ url: "/api/v1/admin/extensions", headers: from("203.0.113.5") });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual({ error: "IP temporarily banned" });
  });

  it("enforces the allowlist (exact and CIDR) on admin routes", async () => {
    state.allowlist = ["198.51.100.0/24", "192.0.2.7"];
    expect((await app.inject({ url: "/api/v1/admin/extensions", headers: from("198.51.100.20") })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/admin/extensions", headers: from("192.0.2.7") })).statusCode).toBe(200);
    const denied = await app.inject({ url: "/api/v1/admin/extensions/5?x=1", headers: from("203.0.113.5") });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ error: "Admin access not allowed from this IP" });
  });

  it("non-admin routes and the login route are not guarded here", async () => {
    state.allowlist = ["198.51.100.0/24"];
    state.banned.add("203.0.113.5");
    const h = from("203.0.113.5");
    expect((await app.inject({ url: "/api/v1/portal/me", headers: h })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/health", headers: h })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/v1/admin/auth/login?next=/", headers: h })).statusCode).toBe(200);
  });

  it("a percent-encoded path cannot slip an admin route past the guard", async () => {
    state.allowlist = ["198.51.100.0/24"];
    const h = from("203.0.113.5");
    for (const url of ["/api/v1/%61dmin/extensions", "/api/v1/a%64min/extensions/7", "/api/%761/admin/extensions"]) {
      const r = await app.inject({ url, headers: h });
      expect(r.statusCode, url).toBe(403);
      expect(r.body).not.toContain("secret admin list");
    }
    state.allowlist = [];
    state.banned.add("203.0.113.5");
    expect((await app.inject({ url: "/api/v1/%61dmin/extensions", headers: h })).statusCode).toBe(403);
  });

  it("an unmatched admin path is still guarded (decoded), malformed escapes keep the raw path", async () => {
    state.allowlist = ["198.51.100.0/24"];
    const h = from("203.0.113.5");
    expect((await app.inject({ url: "/api/v1/%61dmin/nope", headers: h })).statusCode).toBe(403);
    const bad = await app.inject({ url: "/api/v1/admin/%E0%A4%A", headers: h });
    expect(bad.statusCode).not.toBe(200);
    // Called directly (no router in front): a malformed escape keeps the raw path.
    const reply = { code: () => reply, send: () => reply };
    expect(await enforceAdminIpAccess({ url: "/api/v1/admin/%E0%A4%A", ip: "203.0.113.5" } as never, reply as never)).toBe(false);
    expect(await enforceAdminIpAccess({ url: "/api/v1/%E0%A4%A", ip: "203.0.113.5" } as never, reply as never)).toBe(true);
  });

  it("fails open when settings or the ban table cannot be read (boot / lab)", async () => {
    state.settingsError = new Error("db down");
    expect((await app.inject({ url: "/api/v1/admin/extensions", headers: from("203.0.113.5") })).statusCode).toBe(200);
    state.settingsError = null;
    state.banError = new Error("db down");
    expect((await app.inject({ url: "/api/v1/admin/extensions", headers: from("203.0.113.5") })).statusCode).toBe(200);
  });

  it("returns false after answering, true when the request may continue", async () => {
    const sent: unknown[] = [];
    const reply = { code: () => reply, send: (b: unknown) => sent.push(b) };
    state.banned.add("unknown");
    expect(await enforceAdminIpAccess({ url: "/api/v1/admin/x", ip: "" } as never, reply as never)).toBe(false);
    expect(sent).toEqual([{ error: "IP temporarily banned" }]);
    expect(await enforceAdminIpAccess({ url: "/elsewhere", ip: "" } as never, reply as never)).toBe(true);
  });
});

describe("shouldSkipAdminIpGuard", () => {
  it("skips the exact login path and the listed subtrees only", () => {
    expect(shouldSkipAdminIpGuard("/api/v1/admin/auth/login")).toBe(true);
    expect(shouldSkipAdminIpGuard("/api/v1/admin/auth/login?x=1")).toBe(true);
    expect(shouldSkipAdminIpGuard("/api/v1/health")).toBe(true);
    expect(shouldSkipAdminIpGuard("/api/v1/health/live")).toBe(true);
    expect(shouldSkipAdminIpGuard("/api/v1/internal/cdr")).toBe(true);
    expect(shouldSkipAdminIpGuard("/api/v1/admin/auth/login-as")).toBe(false);
    expect(shouldSkipAdminIpGuard("/api/v1/healthz")).toBe(false);
    expect(shouldSkipAdminIpGuard("/api/v1/internal")).toBe(false);
    expect(shouldSkipAdminIpGuard("/api/v1/admin/auth/password")).toBe(false);
  });
});
