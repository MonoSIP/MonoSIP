import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { cleanupCredentials, closeDb, seedCredentials, type Credentials } from "../test/helpers.js";
import { clearLoginFailures, listMemoryBans } from "../lib/login-guard.js";
import { sendApiError } from "../lib/error-handler.js";
import { authRoutes } from "./auth.js";

/**
 * A request whose socket is already gone has no address. Login failures from
 * such peers must still be counted (under "unknown") rather than slip past the
 * flood guard.
 */
let app: FastifyInstance;
let creds: Credentials;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(cookie, { secret: "auth-cov-secret" });
  app.addHook("onRequest", async (req) => {
    Object.defineProperty(req, "ip", { value: "" });
  });
  await authRoutes(app);
  app.setErrorHandler((err, _req, reply) => sendApiError(err, reply, () => undefined));
  await app.ready();
  creds = await seedCredentials();
});

afterEach(() => clearLoginFailures("unknown"));

afterAll(async () => {
  await cleanupCredentials(creds);
  await app.close();
  await closeDb();
});

const unknownFailures = () => listMemoryBans(1).find((b) => b.ip === "unknown");

describe("login from a peer without an address", () => {
  it("admin login failure is counted under 'unknown'; success clears it", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/login",
      payload: { email: creds.adminEmail, password: "wrong-pw" },
    });
    expect(bad.statusCode).toBe(401);
    expect(unknownFailures()).toBeDefined();
    const ok = await app.inject({
      method: "POST",
      url: "/api/v1/admin/auth/login",
      payload: { email: creds.adminEmail, password: creds.adminPassword },
    });
    expect(ok.statusCode).toBe(200);
    expect(unknownFailures()).toBeUndefined();
  });

  it("portal login failure is counted under 'unknown'", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { extension: creds.extensionNumber, password: "wrong-pw" },
    });
    expect(bad.statusCode).toBe(401);
    expect(unknownFailures()).toBeDefined();
  });
});
