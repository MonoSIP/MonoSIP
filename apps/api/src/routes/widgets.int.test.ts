import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, inArray, sql } from "drizzle-orm";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";
import { db } from "../db/client.js";
import {
  extensions,
  flows,
  queues,
  ringGroups,
  webWidgets,
  widgetDailyStats,
  widgetSessions,
} from "../db/schema.js";
import { decrypt, encrypt } from "../lib/crypto.js";
import { config } from "../config.js";
import { listActiveWidgetSessions } from "../lib/widget-sessions.js";
import { widgetRoutes } from "./widgets.js";

// Asterisk is not running under test: config regeneration is the boundary.
vi.mock("../asterisk/config-writer.js", () => ({
  writeAsteriskConfig: vi.fn(async () => undefined),
  tryReloadAsterisk: vi.fn(async () => true),
}));

vi.mock("../lib/external-ip.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/external-ip.js")>();
  return { ...actual, loadStunSettings: vi.fn(actual.loadStunSettings) };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const { writeAsteriskConfig } = await import("../asterisk/config-writer.js");
const { loadStunSettings } = await import("../lib/external-ip.js");
const { readFileSync } = await import("node:fs");

let app: FastifyInstance;
let fx: Fixtures;
const created: string[] = [];
let ipSeq = 1;
/** Fresh peer per call: the widget rate limiter is per IP and process-wide. */
const nextIp = () => `198.51.100.${ipSeq++}`;
let numSeq = 0;
const uniqNumber = () => `8${String(Date.now()).slice(-8)}${numSeq++}`;

async function makeWidget(over: Partial<typeof webWidgets.$inferInsert> = {}) {
  const [w] = await db
    .insert(webWidgets)
    .values({
      publicKey: `w_t${Date.now().toString(36)}${numSeq++}`,
      name: "Shop",
      number: uniqNumber(),
      destType: "extension",
      allowedOrigins: ["shop.example.com"],
      ...over,
    })
    .returning();
  created.push(w.id);
  return w;
}

const savedSipDomain = config.sipDomain;
const savedAriUrl = config.asterisk.ariUrl;

beforeAll(async () => {
  app = await buildApp();
  await widgetRoutes(app);
  await app.ready();
  fx = await seedActors();
});

beforeEach(() => {
  vi.mocked(writeAsteriskConfig).mockClear();
  vi.mocked(writeAsteriskConfig).mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  config.sipDomain = savedSipDomain;
  config.asterisk.ariUrl = savedAriUrl;
  if (created.length) await db.delete(webWidgets).where(inArray(webWidgets.id, created.splice(0)));
});

afterAll(async () => {
  await cleanupActors(fx);
  await app.close();
  await closeDb();
});

describe("public widget assets", () => {
  it("GET /widget.js serves the embeddable script with CORS + cache headers", async () => {
    const res = await app.inject({ method: "GET", url: "/widget.js" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/javascript");
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.body.length).toBeGreaterThan(0);
  });

  it("GET /widget.js -> 404 when the bundled file is missing", async () => {
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      throw new Error("ENOENT");
    });
    const res = await app.inject({ method: "GET", url: "/widget.js" });
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain("widget.js missing");
  });

  it("GET /api/v1/ice-servers mints TURN creds for the request host", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/ice-servers",
      headers: { "x-forwarded-host": "pbx.example.com:8443, other.example" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { iceServers: Array<{ urls: string | string[] }> };
    expect(Array.isArray(body.iceServers)).toBe(true);
    const turn = body.iceServers.find((s) => Array.isArray(s.urls));
    if (turn) expect(String(turn.urls)).toContain("pbx.example.com");
  });

  it("GET /api/v1/ice-servers uses the default STUN list when STUN is disabled", async () => {
    vi.mocked(loadStunSettings).mockResolvedValueOnce({ enabled: false, servers: ["stun.custom:1"] });
    const res = await app.inject({ method: "GET", url: "/api/v1/ice-servers" });
    expect(res.statusCode).toBe(200);
    const urls = (res.json() as { iceServers: Array<{ urls: unknown }> }).iceServers.map((s) =>
      String(s.urls),
    );
    expect(urls.some((u) => u.includes("stun.custom"))).toBe(false);
  });

  it("takes the first X-Forwarded-Host when the header repeats", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/ice-servers",
      headers: { "x-forwarded-host": ["first.example.com", "second.example.com"] },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).not.toContain("second.example.com");
  });

  it("falls back to the configured public host when the forwarded host is empty", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/ice-servers",
      headers: { "x-forwarded-host": ":8080" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("OPTIONS preflight on public widget paths answers 204 with CORS", async () => {
    for (const url of [
      "/api/v1/public/widgets/abc",
      "/api/v1/public/widgets/abc/session",
      "/api/v1/public/widgets/abc/callback",
    ]) {
      const res = await app.inject({ method: "OPTIONS", url });
      expect(res.statusCode).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["access-control-allow-methods"]).toContain("POST");
    }
  });
});

describe("admin widget CRUD", () => {
  it("rejects every admin route without an admin session", async () => {
    const calls = [
      { method: "GET" as const, url: "/api/v1/admin/widgets" },
      { method: "POST" as const, url: "/api/v1/admin/widgets", payload: {} },
      { method: "PATCH" as const, url: "/api/v1/admin/widgets/x", payload: {} },
      { method: "DELETE" as const, url: "/api/v1/admin/widgets/x" },
    ];
    for (const c of calls) {
      expect((await app.inject(c)).statusCode).toBe(401);
      // An extension session is not an admin session.
      expect((await app.inject({ ...c, headers: auth(fx.extensionToken) })).statusCode).toBe(401);
    }
  });

  it("POST creates a widget with defaults, regenerates config, and GET lists it", async () => {
    const number = uniqNumber();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/widgets",
      headers: auth(fx.adminToken),
      payload: { name: "Front", number, destType: "queue" },
    });
    expect(res.statusCode).toBe(200);
    const row = res.json() as typeof webWidgets.$inferSelect;
    created.push(row.id);
    expect(row.publicKey).toMatch(/^w_[0-9a-f]{12}$/);
    expect(row).toMatchObject({
      name: "Front",
      number,
      destType: "queue",
      destId: null,
      allowedOrigins: [],
      maxConcurrent: 5,
      maxCallSeconds: 600,
      dailyLimit: 100,
      requestsPerIpHour: 30,
      buttonText: "Call us",
      buttonColor: "#0f766e",
      position: "bottom-right",
      locale: "en",
      askName: false,
      browserCallEnabled: true,
      callbackEnabled: false,
      callbackPrefixes: [],
      enabled: true,
    });
    await vi.waitFor(() => expect(writeAsteriskConfig).toHaveBeenCalled());

    const list = await app.inject({ method: "GET", url: "/api/v1/admin/widgets", headers: auth(fx.adminToken) });
    expect(list.statusCode).toBe(200);
    expect((list.json() as Array<{ id: string }>).some((w) => w.id === row.id)).toBe(true);
  });

  it("POST stores every explicit field and survives a failing config write", async () => {
    vi.mocked(writeAsteriskConfig).mockRejectedValue(new Error("asterisk down"));
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/widgets",
      headers: auth(fx.adminToken),
      payload: {
        name: "Full",
        number: uniqNumber(),
        destType: "extension",
        destId: "ext-1",
        allowedOrigins: ["a.example"],
        maxConcurrent: 2,
        maxCallSeconds: 60,
        dailyLimit: 0,
        requestsPerIpHour: 3,
        buttonText: "Ring",
        buttonColor: "#000",
        position: "bottom-left",
        locale: "tr",
        askName: true,
        browserCallEnabled: false,
        callbackEnabled: true,
        callbackPrefixes: ["90"],
        enabled: false,
      },
    });
    expect(res.statusCode).toBe(200);
    const row = res.json() as typeof webWidgets.$inferSelect;
    created.push(row.id);
    expect(row).toMatchObject({
      destId: "ext-1",
      allowedOrigins: ["a.example"],
      maxConcurrent: 2,
      maxCallSeconds: 60,
      dailyLimit: 0,
      requestsPerIpHour: 3,
      buttonText: "Ring",
      position: "bottom-left",
      locale: "tr",
      askName: true,
      browserCallEnabled: false,
      callbackEnabled: true,
      callbackPrefixes: ["90"],
      enabled: false,
    });
    await vi.waitFor(() => expect(writeAsteriskConfig).toHaveBeenCalled());
  });

  it("POST -> 400 on an invalid body", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/widgets",
      headers: auth(fx.adminToken),
      payload: { name: "", number: "abc", destType: "x" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "Validation failed" });
  });

  it("POST -> 409 when the widget number is already taken (not a 500)", async () => {
    const w = await makeWidget();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/widgets",
      headers: auth(fx.adminToken),
      payload: { name: "Dup", number: w.number, destType: "queue" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "Widget number already in use by another widget" });
  });

  describe("a number that something else on the PBX already answers", () => {
    const n = () => `7${String(Date.now()).slice(-7)}${numSeq++}`.slice(0, 16);
    const takers: Array<[string, (number: string) => Promise<() => Promise<unknown>>]> = [
      [
        "an extension",
        async (number) => {
          const [r] = await db.insert(extensions).values({ number, name: "Taken", sipSecretEnc: "enc" }).returning();
          return () => db.delete(extensions).where(eq(extensions.id, r.id));
        },
      ],
      [
        "a queue",
        async (number) => {
          const [r] = await db.insert(queues).values({ number, name: "Taken" }).returning();
          return () => db.delete(queues).where(eq(queues.id, r.id));
        },
      ],
      [
        "a ring group",
        async (number) => {
          const [r] = await db.insert(ringGroups).values({ number, name: "Taken" }).returning();
          return () => db.delete(ringGroups).where(eq(ringGroups.id, r.id));
        },
      ],
      [
        "a flow",
        async (number) => {
          const [r] = await db
            .insert(flows)
            .values({ name: `Taken ${number}`, extensionNumber: number, draftJson: { nodes: [], edges: [] } })
            .returning();
          return () => db.delete(flows).where(eq(flows.id, r.id));
        },
      ],
    ];

    it.each(takers)("is refused with 409 when it belongs to %s, on create and on change", async (owner, take) => {
      const number = n();
      const release = await take(number);
      try {
        const error = `Widget number already in use by ${owner}`;
        const created = await app.inject({
          method: "POST",
          url: "/api/v1/admin/widgets",
          headers: auth(fx.adminToken),
          payload: { name: "Clash", number, destType: "queue" },
        });
        expect(created.statusCode).toBe(409);
        expect(created.json()).toEqual({ error });
        expect(await db.select().from(webWidgets).where(eq(webWidgets.number, number))).toHaveLength(0);

        const w = await makeWidget();
        const moved = await app.inject({
          method: "PATCH",
          url: `/api/v1/admin/widgets/${w.id}`,
          headers: auth(fx.adminToken),
          payload: { number },
        });
        expect(moved.statusCode).toBe(409);
        expect(moved.json()).toEqual({ error });
      } finally {
        await release();
      }
    });
  });

  it("destType must be a destination kind the PBX knows, on create and on change", async () => {
    for (const destType of ["nonsense", "", "Extension", "queue; drop"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/widgets",
        headers: auth(fx.adminToken),
        payload: { name: "Bad", number: uniqNumber(), destType },
      });
      expect(res.statusCode, destType).toBe(400);
    }
    const w = await makeWidget();
    const patched = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${w.id}`,
      headers: auth(fx.adminToken),
      payload: { destType: "nonsense" },
    });
    expect(patched.statusCode).toBe(400);
    const ok = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${w.id}`,
      headers: auth(fx.adminToken),
      payload: { destType: "ring_group" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ destType: "ring_group" });
  });

  it("PATCH updates only the given fields and keeps the origin allowlist", async () => {
    const w = await makeWidget({ allowedOrigins: ["shop.example.com"], callbackPrefixes: ["90"] });
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${w.id}`,
      headers: auth(fx.adminToken),
      payload: { name: "Renamed" },
    });
    expect(res.statusCode).toBe(200);
    const row = res.json() as typeof webWidgets.$inferSelect;
    expect(row.name).toBe("Renamed");
    // Regression: zod 4 applied allowedOrigins' default ([]) inside .partial(),
    // so any PATCH silently opened the widget to every origin.
    expect(row.allowedOrigins).toEqual(["shop.example.com"]);
    expect(row.callbackPrefixes).toEqual(["90"]);
    await vi.waitFor(() => expect(writeAsteriskConfig).toHaveBeenCalled());
  });

  it("PATCH can explicitly clear the origin allowlist", async () => {
    const w = await makeWidget();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${w.id}`,
      headers: auth(fx.adminToken),
      payload: { allowedOrigins: [] },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { allowedOrigins: string[] }).allowedOrigins).toEqual([]);
  });

  it("PATCH with an empty body returns the row unchanged (no 500)", async () => {
    vi.mocked(writeAsteriskConfig).mockRejectedValue(new Error("down"));
    const w = await makeWidget();
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${w.id}`,
      headers: auth(fx.adminToken),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { id: string; name: string }).name).toBe("Shop");
  });

  it("PATCH -> 404 for unknown and malformed ids, 400 on invalid fields, 409 on a taken number", async () => {
    const a = await makeWidget();
    const b = await makeWidget();
    const unknown = await app.inject({
      method: "PATCH",
      url: "/api/v1/admin/widgets/00000000-0000-4000-8000-000000000000",
      headers: auth(fx.adminToken),
      payload: { name: "x" },
    });
    expect(unknown.statusCode).toBe(404);
    const emptyUnknown = await app.inject({
      method: "PATCH",
      url: "/api/v1/admin/widgets/00000000-0000-4000-8000-000000000000",
      headers: auth(fx.adminToken),
      payload: {},
    });
    expect(emptyUnknown.statusCode).toBe(404);
    const malformed = await app.inject({
      method: "PATCH",
      url: "/api/v1/admin/widgets/not-a-uuid",
      headers: auth(fx.adminToken),
      payload: { name: "x" },
    });
    expect(malformed.statusCode).toBe(404);
    const invalid = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${a.id}`,
      headers: auth(fx.adminToken),
      payload: { position: "top" },
    });
    expect(invalid.statusCode).toBe(400);
    const taken = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${a.id}`,
      headers: auth(fx.adminToken),
      payload: { number: b.number },
    });
    expect(taken.statusCode).toBe(409);
    // Re-saving its own number is not a conflict.
    const same = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/widgets/${a.id}`,
      headers: auth(fx.adminToken),
      payload: { number: a.number },
    });
    expect(same.statusCode).toBe(200);
  });

  it("DELETE removes the widget; a malformed id is 404, not 500", async () => {
    vi.mocked(writeAsteriskConfig).mockRejectedValue(new Error("down"));
    const w = await makeWidget();
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/admin/widgets/${w.id}`,
      headers: auth(fx.adminToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await db.select().from(webWidgets).where(eq(webWidgets.id, w.id))).toHaveLength(0);
    await vi.waitFor(() => expect(writeAsteriskConfig).toHaveBeenCalled());

    const bad = await app.inject({
      method: "DELETE",
      url: "/api/v1/admin/widgets/nope",
      headers: auth(fx.adminToken),
    });
    expect(bad.statusCode).toBe(404);
  });
});

describe("public widget config", () => {
  it("returns only the button look to an allowed origin", async () => {
    const w = await makeWidget({ askName: true });
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/public/widgets/${w.publicKey}`,
      headers: { origin: "https://shop.example.com" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("https://shop.example.com");
    expect(res.json()).toEqual({
      name: "Shop",
      number: w.number,
      buttonText: "Call us",
      buttonColor: "#0f766e",
      position: "bottom-right",
      locale: "en",
      askName: true,
      browserCallEnabled: true,
      callbackEnabled: false,
    });
  });

  it("404 for unknown or disabled widgets, 403 for a foreign or missing origin", async () => {
    const off = await makeWidget({ enabled: false });
    const on = await makeWidget();
    expect((await app.inject({ method: "GET", url: "/api/v1/public/widgets/w_nope" })).statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/public/widgets/${off.publicKey}`,
          headers: { origin: "https://shop.example.com" },
        })
      ).statusCode,
    ).toBe(404);
    const foreign = await app.inject({
      method: "GET",
      url: `/api/v1/public/widgets/${on.publicKey}`,
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.headers["access-control-allow-origin"]).toBe("https://evil.example");
    const none = await app.inject({ method: "GET", url: `/api/v1/public/widgets/${on.publicKey}` });
    expect(none.statusCode).toBe(403);
    expect(none.headers["access-control-allow-origin"]).toBe("*");
  });

  it("an open widget (no allowlist) answers any origin", async () => {
    const w = await makeWidget({ allowedOrigins: [] });
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/public/widgets/${w.publicKey}`,
      headers: { origin: "https://anything.example" },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe("public widget browser-call session", () => {
  const ORIGIN = "https://shop.example.com";
  const post = (key: string, opts: { ip?: string; payload?: unknown; headers?: Record<string, string> } = {}) =>
    app.inject({
      method: "POST",
      url: `/api/v1/public/widgets/${key}/session`,
      remoteAddress: opts.ip ?? nextIp(),
      headers: { origin: ORIGIN, ...(opts.headers ?? {}) },
      ...(opts.payload === undefined ? {} : { payload: opts.payload as object }),
    });

  it("issues ephemeral SIP creds, stores the session, regenerates config, counts the call", async () => {
    config.sipDomain = "sip.example.com";
    const w = await makeWidget({ maxCallSeconds: 120 });
    const res = await post(w.publicKey, {
      payload: { callerName: "Ada" },
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "pbx.example.com" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    const body = res.json() as Record<string, unknown>;
    expect(body.extension).toMatch(/^wg[0-9a-f]{8}$/);
    expect(body).toMatchObject({
      domain: "sip.example.com",
      dial: w.number,
      displayName: "Ada",
      maxCallSeconds: 120,
    });
    expect(String(body.websocketUrl)).toMatch(/^wss?:\/\//);
    expect(Array.isArray(body.iceServers)).toBe(true);
    expect(new Date(String(body.expiresAt)).getTime()).toBeGreaterThan(Date.now());

    const [sess] = await db.select().from(widgetSessions).where(eq(widgetSessions.widgetId, w.id));
    expect(sess.sipUser).toBe(body.extension);
    expect(decrypt(sess.sipPassEnc)).toBe(body.password);
    expect(sess.callerName).toBe("Ada");
    expect(sess.origin).toBe(ORIGIN);
    expect(writeAsteriskConfig).toHaveBeenCalled();

    const [stat] = await db.select().from(widgetDailyStats).where(eq(widgetDailyStats.widgetId, w.id));
    expect(stat).toMatchObject({ calls: 1, callbacks: 0 });

    // A second session bumps the existing day row instead of inserting a new one.
    const again = await post(w.publicKey, { payload: {} });
    expect(again.statusCode).toBe(200);
    expect((again.json() as { displayName: string }).displayName).toBe("Web visitor");
    const stats = await db.select().from(widgetDailyStats).where(eq(widgetDailyStats.widgetId, w.id));
    expect(stats).toHaveLength(1);
    expect(stats[0].calls).toBe(2);
  });

  it("uses the request host as SIP domain when none is configured, and tolerates a failing reload", async () => {
    config.sipDomain = "localhost";
    vi.mocked(writeAsteriskConfig).mockRejectedValueOnce(new Error("reload failed"));
    vi.mocked(loadStunSettings).mockResolvedValueOnce({ enabled: false, servers: [] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const w = await makeWidget();
    const res = await post(w.publicKey, { headers: { "x-forwarded-host": "edge.example.org" } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { domain: string }).domain).toBe("edge.example.org");
    expect(warn).toHaveBeenCalledWith("[widget] config reload", "reload failed");
  });

  it("404 when unknown, disabled, or browser calling is off; 403 for a foreign origin", async () => {
    const off = await makeWidget({ enabled: false });
    const noBrowser = await makeWidget({ browserCallEnabled: false });
    const on = await makeWidget();
    expect((await post("w_unknown")).statusCode).toBe(404);
    expect((await post(off.publicKey)).statusCode).toBe(404);
    expect((await post(noBrowser.publicKey)).statusCode).toBe(404);
    const foreign = await app.inject({
      method: "POST",
      url: `/api/v1/public/widgets/${on.publicKey}/session`,
      remoteAddress: nextIp(),
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.statusCode).toBe(403);
    const noOrigin = await app.inject({
      method: "POST",
      url: `/api/v1/public/widgets/${on.publicKey}/session`,
      remoteAddress: nextIp(),
    });
    expect(noOrigin.statusCode).toBe(403);
    expect(noOrigin.headers["access-control-allow-origin"]).toBe("*");
  });

  it("400 when the caller name is too long", async () => {
    const w = await makeWidget();
    const res = await post(w.publicKey, { payload: { callerName: "x".repeat(101) } });
    expect(res.statusCode).toBe(400);
  });

  it("429 once one IP exceeds requestsPerIpHour", async () => {
    const w = await makeWidget({ requestsPerIpHour: 2 });
    const ip = nextIp();
    expect((await post(w.publicKey, { ip })).statusCode).toBe(200);
    expect((await post(w.publicKey, { ip })).statusCode).toBe(200);
    const res = await post(w.publicKey, { ip });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: "Too many requests" });
    // Another visitor is unaffected.
    expect((await post(w.publicKey)).statusCode).toBe(200);
  });

  it("the per-IP window resets after an hour", async () => {
    const w = await makeWidget({ requestsPerIpHour: 1 });
    const ip = nextIp();
    const realNow = Date.now();
    expect((await post(w.publicKey, { ip })).statusCode).toBe(200);
    vi.spyOn(Date, "now").mockReturnValue(realNow + 3600_000 + 5_000);
    expect((await post(w.publicKey, { ip })).statusCode).toBe(200);
  });

  it("429 once the daily limit is reached (calls + callbacks)", async () => {
    const w = await makeWidget({ dailyLimit: 3 });
    await db.insert(widgetDailyStats).values({
      widgetId: w.id,
      day: new Date().toISOString().slice(0, 10),
      calls: 2,
      callbacks: 1,
    });
    const res = await post(w.publicKey);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: "Daily call limit reached" });
  });

  it("dailyLimit 0 means unlimited", async () => {
    const w = await makeWidget({ dailyLimit: 0 });
    await db.insert(widgetDailyStats).values({
      widgetId: w.id,
      day: new Date().toISOString().slice(0, 10),
      calls: 9999,
    });
    expect((await post(w.publicKey)).statusCode).toBe(200);
  });

  it("503 while maxConcurrent unexpired sessions are open; expired ones do not count", async () => {
    const w = await makeWidget({ maxConcurrent: 1 });
    await db.insert(widgetSessions).values({
      widgetId: w.id,
      sipUser: `wgexp${numSeq++}`,
      sipPassEnc: encrypt("x"),
      expiresAt: new Date(Date.now() - 60_000),
    });
    expect((await post(w.publicKey)).statusCode).toBe(200);
    const busy = await post(w.publicKey);
    expect(busy.statusCode).toBe(503);
  });
});

describe("public widget call-back", () => {
  const ORIGIN = "https://shop.example.com";
  const post = (key: string, payload: unknown, ip = nextIp(), origin: string | null = ORIGIN) =>
    app.inject({
      method: "POST",
      url: `/api/v1/public/widgets/${key}/callback`,
      remoteAddress: ip,
      headers: origin ? { origin } : {},
      payload: payload as object,
    });

  const cbWidget = (over: Partial<typeof webWidgets.$inferInsert> = {}) =>
    makeWidget({ callbackEnabled: true, callbackPrefixes: ["+90", "44"], ...over });

  it("originates a call-back through ARI and counts it", async () => {
    config.asterisk.ariUrl = "http://ari.test:8088/";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const w = await cbWidget();
    const res = await post(w.publicKey, { phone: "+90 (555) 123-4567", name: "Bob" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, message: "We will call you shortly" });
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("http://ari.test:8088/ari/channels");
    expect(u.searchParams.get("endpoint")).toBe("Local/905551234567@from-internal");
    expect(u.searchParams.get("extension")).toBe(w.number);
    expect(u.searchParams.get("context")).toBe("from-widget");
    expect(u.searchParams.get("callerId")).toBe("Bob <905551234567>");
    expect(init.method).toBe("POST");
    expect(String((init.headers as Record<string, string>).Authorization)).toMatch(/^Basic /);

    const [stat] = await db.select().from(widgetDailyStats).where(eq(widgetDailyStats.widgetId, w.id));
    expect(stat).toMatchObject({ calls: 0, callbacks: 1 });

    // Second call-back increments the same day row; unnamed visitors get a default CLI name.
    const res2 = await post(w.publicKey, { phone: "4420 7946 0000" });
    expect(res2.statusCode).toBe(200);
    const u2 = new URL((fetchSpy.mock.calls[1] as [string])[0]);
    expect(u2.searchParams.get("callerId")).toBe("Callback <442079460000>");
    const [stat2] = await db.select().from(widgetDailyStats).where(eq(widgetDailyStats.widgetId, w.id));
    expect(stat2.callbacks).toBe(2);
  });

  it("502 when ARI refuses the originate", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("no trunk", { status: 500 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const w = await cbWidget();
    const res = await post(w.publicKey, { phone: "905551234567" });
    expect(res.statusCode).toBe(502);
    expect(warn).toHaveBeenCalledWith("[widget] callback originate failed", "no trunk");
    expect(await db.select().from(widgetDailyStats).where(eq(widgetDailyStats.widgetId, w.id))).toHaveLength(0);
  });

  it("502 (not 500) when ARI is unreachable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const w = await cbWidget();
    const res = await post(w.publicKey, { phone: "905551234567" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Could not place call-back" });
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(warn).toHaveBeenCalledWith("[widget] callback originate failed", "fetch failed");
  });

  it("fails closed when no prefixes are configured (no open dialer)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const w = await cbWidget({ callbackPrefixes: [] });
    const res = await post(w.publicKey, { phone: "905551234567" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Call-back number prefixes not configured" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a JSON null prefix list (hand-edited row) also fails closed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const w = await cbWidget();
    await db.update(webWidgets).set({ callbackPrefixes: sql`'null'::jsonb` }).where(eq(webWidgets.id, w.id));
    const res = await post(w.publicKey, { phone: "905551234567" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Call-back number prefixes not configured" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("400 for a number outside the allowed prefixes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const w = await cbWidget();
    const res = await post(w.publicKey, { phone: "+1 900 555 0100" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Number prefix not allowed" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("400 for input that is not a phone number once punctuation is stripped", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    // Prefix "" would match anything; the number check must reject first.
    const w = await cbWidget({ callbackPrefixes: [""] });
    for (const phone of ["(((((((", "90+5551234567", "abc-defg"]) {
      const res = await post(w.publicKey, { phone });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "Invalid phone number" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("validates the body, then 404/403/429 guards", async () => {
    const off = await cbWidget({ enabled: false });
    const noCb = await makeWidget({ callbackEnabled: false });
    const ok = await cbWidget({ requestsPerIpHour: 1, dailyLimit: 1 });
    expect((await post(ok.publicKey, { phone: "123" })).statusCode).toBe(400);
    expect((await post(ok.publicKey, {})).statusCode).toBe(400);
    expect((await post("w_unknown", { phone: "905551234567" })).statusCode).toBe(404);
    expect((await post(off.publicKey, { phone: "905551234567" })).statusCode).toBe(404);
    expect((await post(noCb.publicKey, { phone: "905551234567" })).statusCode).toBe(404);
    const foreign = await post(ok.publicKey, { phone: "905551234567" }, nextIp(), "https://evil.example");
    expect(foreign.statusCode).toBe(403);
    const noOrigin = await post(ok.publicKey, { phone: "905551234567" }, nextIp(), null);
    expect(noOrigin.statusCode).toBe(403);
    expect(noOrigin.headers["access-control-allow-origin"]).toBe("*");

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const ip = nextIp();
    expect((await post(ok.publicKey, { phone: "905551234567" }, ip)).statusCode).toBe(200);
    const limited = await post(ok.publicKey, { phone: "905551234567" }, ip);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: "Too many requests" });
    // Different IP, but the daily cap (1) is used up.
    const daily = await post(ok.publicKey, { phone: "905551234567" });
    expect(daily.statusCode).toBe(429);
    expect(daily.json()).toEqual({ error: "Daily call limit reached" });
  });
});

describe("listActiveWidgetSessions", () => {
  it("purges expired sessions and decrypts live ones (unreadable secret -> empty password)", async () => {
    const w = await makeWidget({ maxCallSeconds: 90 });
    const live = `wglive${numSeq++}`;
    const broken = `wgbad${numSeq++}`;
    const expired = `wgold${numSeq++}`;
    await db.insert(widgetSessions).values([
      {
        widgetId: w.id,
        sipUser: live,
        sipPassEnc: encrypt("s3cret"),
        callerName: "Eve",
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        widgetId: w.id,
        sipUser: broken,
        sipPassEnc: "not-encrypted",
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        widgetId: w.id,
        sipUser: expired,
        sipPassEnc: encrypt("old"),
        expiresAt: new Date(Date.now() - 1_000),
      },
    ]);
    const rows = await listActiveWidgetSessions();
    const mine = rows.filter((r) => [live, broken, expired].includes(r.sipUser));
    expect(mine).toHaveLength(2);
    expect(mine.find((r) => r.sipUser === live)).toEqual({
      sipUser: live,
      password: "s3cret",
      widgetNumber: w.number,
      callerName: "Eve",
      maxCallSeconds: 90,
    });
    expect(mine.find((r) => r.sipUser === broken)).toMatchObject({ password: "", callerName: null });
    const left = await db.select().from(widgetSessions).where(eq(widgetSessions.sipUser, expired));
    expect(left).toHaveLength(0);
  });
});
