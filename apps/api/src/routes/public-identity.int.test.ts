import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";
import { config } from "../config.js";

/**
 * A zero-config install (PUBLIC_HOST still "localhost") learns its public host
 * from the address people use. That host ends up in softphone credentials, phone
 * provisioning files and widget sessions, so only an authenticated admin may
 * teach it: an anonymous request naming any host must change nothing.
 */

const PROXY = "172.18.0.5";
const STRANGER = "198.51.100.7";
const defaults = { publicHost: config.publicHost, publicUrl: config.publicUrl, sipDomain: config.sipDomain, sipWssUrl: config.sipWssUrl };

let app: FastifyInstance;
let fx: Fixtures;

beforeAll(async () => {
  app = await buildApp({ trustedProxyCidrs: ["172.16.0.0/12"] });
  await app.ready();
  fx = await seedActors();
});

afterAll(async () => {
  Object.assign(config, defaults);
  await cleanupActors(fx);
  await app.close();
  await closeDb();
});

beforeEach(() => {
  Object.assign(config, { publicHost: "localhost", publicUrl: "https://localhost", sipDomain: "localhost", sipWssUrl: "wss://localhost/asterisk-ws" });
});

const identity = () => ({ publicHost: config.publicHost, sipDomain: config.sipDomain, publicUrl: config.publicUrl });
const untouched = { publicHost: "localhost", sipDomain: "localhost", publicUrl: "https://localhost" };

describe("public host adoption", () => {
  it("ignores the Host and X-Forwarded-Host of anonymous requests", async () => {
    for (const url of ["/api/v1/health", "/api/v1/admin/extensions", "/api/v1/me/sip-credentials", "/api/v1/auth/me"]) {
      await app.inject({ url, remoteAddress: STRANGER, headers: { host: "evil.example.test", "x-forwarded-host": "evil.example.test" } });
      await app.inject({ url, remoteAddress: PROXY, headers: { host: "pbx.local", "x-forwarded-host": "evil.example.test" } });
    }
    expect(identity()).toEqual(untouched);
  });

  it("ignores a portal (extension) session too", async () => {
    const res = await app.inject({ url: "/api/v1/me", remoteAddress: STRANGER, headers: { host: "evil.example.test", ...auth(fx.extensionToken) } });
    expect(res.statusCode).toBe(200);
    expect(identity()).toEqual(untouched);
  });

  it("adopts the host an authenticated admin uses", async () => {
    const res = await app.inject({ url: "/api/v1/admin/extensions", remoteAddress: STRANGER, headers: { host: "pbx.example.com:8443", ...auth(fx.adminToken) } });
    expect(res.statusCode).toBe(200);
    expect(identity()).toEqual({ publicHost: "pbx.example.com", sipDomain: "pbx.example.com", publicUrl: "https://pbx.example.com" });
    expect(config.sipWssUrl).toBe("wss://pbx.example.com/asterisk-ws");
  });

  it("believes X-Forwarded-Host only from a trusted proxy", async () => {
    await app.inject({ url: "/api/v1/admin/extensions", remoteAddress: STRANGER, headers: { host: "10.0.0.9", "x-forwarded-host": "evil.example.test", ...auth(fx.adminToken) } });
    expect(identity()).toEqual(untouched); // direct peer: header ignored, and 10.0.0.9 is internal
    await app.inject({ url: "/api/v1/admin/extensions", remoteAddress: PROXY, headers: { host: "api:3000", "x-forwarded-host": "pbx.example.com", ...auth(fx.adminToken) } });
    expect(config.publicHost).toBe("pbx.example.com");
  });
});
