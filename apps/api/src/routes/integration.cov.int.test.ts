import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { eq, inArray, sql } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { buildApp, closeDb } from "../test/helpers.js";
import { db } from "../db/client.js";
import { apiKeys, blacklist, settings } from "../db/schema.js";
import { hashToken } from "../lib/crypto.js";
import { clearAuthFailure, noteAuthFailure } from "../lib/api-key-auth.js";
import { sendApiError } from "../lib/error-handler.js";
import { integrationRoutes } from "./integration.js";

/**
 * Edge flows of the API-key integration routes: corrupted JSON columns, a PBX
 * with no Settings row yet, and peers without a socket address.
 */

let app: FastifyInstance;
/** Same routes, but every request looks like it came from a closed socket (no address). */
let noAddr: FastifyInstance;
let ipSeq = 1;
const nextIp = () => `203.0.113.${100 + ipSeq++}`;
let seq = 0;
const tag = () => `${Date.now().toString(36)}c${seq++}`;
const keyIds: string[] = [];
const blIds: string[] = [];

async function makeKey(over: Partial<typeof apiKeys.$inferInsert> = {}) {
  const keyId = `mk_${tag()}`;
  const barrier = randomBytes(16).toString("hex");
  const [row] = await db
    .insert(apiKeys)
    .values({
      name: "cov key",
      keyHash: hashToken(`unused-${keyId}`),
      keyPrefix: keyId.slice(0, 12),
      keyId,
      barrierHash: hashToken(barrier),
      permissions: ["*"],
      ...over,
    })
    .returning();
  keyIds.push(row.id);
  return { row, headers: { "x-api-key": keyId, "x-api-barrier": barrier } };
}

beforeAll(async () => {
  app = await buildApp();
  await integrationRoutes(app);
  await app.ready();

  noAddr = Fastify({ logger: false });
  noAddr.addHook("onRequest", async (req) => {
    Object.defineProperty(req, "ip", { value: "" });
  });
  await integrationRoutes(noAddr);
  noAddr.setErrorHandler((err, _req, reply) => sendApiError(err, reply, () => undefined));
  await noAddr.ready();
});

afterEach(async () => {
  if (blIds.length) await db.delete(blacklist).where(inArray(blacklist.id, blIds.splice(0)));
  if (keyIds.length) await db.delete(apiKeys).where(inArray(apiKeys.id, keyIds.splice(0)));
});

afterAll(async () => {
  await app.close();
  await noAddr.close();
  await closeDb();
});

describe("API keys with JSON null columns", () => {
  it("null permissions grant nothing", async () => {
    const { row, headers } = await makeKey();
    await db.update(apiKeys).set({ permissions: sql`'null'::jsonb` }).where(eq(apiKeys.id, row.id));
    const res = await app.inject({ method: "GET", url: "/api/v1/ext/cdr", headers, remoteAddress: nextIp() });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "Missing permission: cdr" });
  });

  it("a null IP allowlist means no IP restriction", async () => {
    const { row, headers } = await makeKey();
    await db.update(apiKeys).set({ allowedIps: sql`'null'::jsonb` }).where(eq(apiKeys.id, row.id));
    const res = await app.inject({ method: "GET", url: "/api/v1/ext/cdr?limit=1", headers, remoteAddress: nextIp() });
    expect(res.statusCode).toBe(200);
  });

  it("null number prefixes mean no destination restriction", async () => {
    const { row, headers } = await makeKey();
    await db.update(apiKeys).set({ prefixes: sql`'null'::jsonb` }).where(eq(apiKeys.id, row.id));
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/ext/calls/originate",
      headers,
      payload: { extension: "no-such-extension", number: "905559990000" },
      remoteAddress: nextIp(),
    });
    // Past the prefix check: the request fails on the extension, not the number.
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Unknown extension" });
  });
});

describe("originate before Settings were ever saved", () => {
  it("uses Settings defaults (row present or not) and still enforces the blacklist", async () => {
    const saved = await db.select().from(settings);
    try {
      const { headers } = await makeKey({ permissions: ["originate"] });
      const number = `98${Date.now().toString().slice(-6)}`;
      const [bl] = await db.insert(blacklist).values({ pattern: number, direction: "outbound" }).returning();
      blIds.push(bl.id);
      const originate = () =>
        app.inject({
          method: "POST",
          url: "/api/v1/ext/calls/originate",
          headers,
          payload: { extension: "101", number },
          remoteAddress: nextIp(),
        });
      await db.insert(settings).values({ id: 1, data: {} }).onConflictDoNothing();
      const withRow = await originate();
      expect(withRow.statusCode).toBe(403);
      expect(withRow.json()).toEqual({ error: "Number blacklisted" });
      await db.delete(settings);
      const res = await originate();
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "Number blacklisted" });
    } finally {
      await db.delete(settings);
      if (saved.length) await db.insert(settings).values(saved).onConflictDoNothing();
    }
  });
});

describe("peer without a socket address", () => {
  it("is throttled under one shared 'unknown' bucket", async () => {
    for (let i = 0; i < 20; i++) noteAuthFailure("unknown");
    try {
      const blocked = await noAddr.inject({ method: "GET", url: "/api/v1/ext/cdr", headers: { "x-api-key": "nope" } });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toEqual({ error: "Too many attempts" });
    } finally {
      clearAuthFailure("unknown");
    }
    const open = await noAddr.inject({ method: "GET", url: "/api/v1/ext/cdr", headers: { "x-api-key": "nope" } });
    expect(open.statusCode).toBe(401);
    clearAuthFailure("unknown");
  });
});
