import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    chmodFail: false,
    secrets: fn(),
    loadTz: fn(),
    writeTz: fn(),
    adoptHost: fn(),
    enforceIp: fn(),
    challenge: fn(),
    authRoutes: fn(),
    routes: {
      adminExtensionRoutes: fn(),
      adminResourceRoutes: fn(),
      updateRoutes: fn(),
      securityRoutes: fn(),
      portalRoutes: fn(),
      integrationRoutes: fn(),
      widgetRoutes: fn(),
      wsRoutes: fn(),
      asteriskWsProxyRoutes: fn(),
    },
    attachFlow: fn(),
    attachAnnounce: fn(),
    ariStart: fn(),
    writeConfig: fn(),
    dialplanReady: fn(),
    jobs: {
      startRetentionJob: fn(),
      startQueueCallbackJob: fn(),
      startSummaryEmailJob: fn(),
      startArchiveJob: fn(),
      startRecordingConvertJob: fn(),
      startSipGuard: fn(),
      startTrunkMonitorJob: fn(),
      startNightlyBackupJob: fn(),
      startSslRenewJob: fn(),
      startClockCheckJob: fn(),
    },
    purgeRecordings: fn(),
    purgeTts: fn(),
    synth: fn(),
    media: fn(),
    banner: fn(),
  };
});

vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:fs/promises")>();
  return {
    ...actual,
    chmod: (...a: Parameters<typeof actual.chmod>) =>
      h.chmodFail ? Promise.reject(new Error("EPERM")) : actual.chmod(...a),
  };
});
vi.mock("./lib/secret-check.js", () => ({ assertSecretsConfigured: h.secrets }));
vi.mock("./lib/system-time.js", () => ({
  loadSystemTimezone: h.loadTz,
  writeAsteriskTimezoneFile: h.writeTz,
}));
vi.mock("./lib/cors-origin.js", () => ({
  isAllowedCorsOrigin: (o: string | undefined) => o === "https://ok.example",
}));
vi.mock("./lib/public-identity.js", () => ({ adoptPublicIdentityFromHost: h.adoptHost }));
vi.mock("./lib/admin-ip-guard.js", () => ({ enforceAdminIpAccess: h.enforceIp }));
vi.mock("./lib/ssl-certs.js", () => ({ getHttp01Challenge: h.challenge }));
vi.mock("./routes/auth.js", () => ({ authRoutes: h.authRoutes }));
vi.mock("./routes/admin-extensions.js", () => ({ adminExtensionRoutes: h.routes.adminExtensionRoutes }));
vi.mock("./routes/admin-resources.js", () => ({ adminResourceRoutes: h.routes.adminResourceRoutes }));
vi.mock("./routes/updates.js", () => ({ updateRoutes: h.routes.updateRoutes }));
vi.mock("./routes/security.js", () => ({ securityRoutes: h.routes.securityRoutes }));
vi.mock("./routes/portal.js", () => ({ portalRoutes: h.routes.portalRoutes }));
vi.mock("./routes/integration.js", () => ({ integrationRoutes: h.routes.integrationRoutes }));
vi.mock("./routes/widgets.js", () => ({ widgetRoutes: h.routes.widgetRoutes }));
vi.mock("./routes/ws.js", () => ({ wsRoutes: h.routes.wsRoutes }));
vi.mock("./routes/asterisk-ws-proxy.js", () => ({ asteriskWsProxyRoutes: h.routes.asteriskWsProxyRoutes }));
vi.mock("./asterisk/flow-runtime.js", () => ({ attachFlowRuntime: h.attachFlow }));
vi.mock("./lib/announce-call.js", () => ({ attachAnnounceRuntime: h.attachAnnounce }));
vi.mock("./asterisk/ari.js", () => ({ ari: { start: h.ariStart } }));
vi.mock("./asterisk/config-writer.js", () => ({ writeAsteriskConfig: h.writeConfig }));
vi.mock("./lib/service-readiness.js", () => ({ markDialplanReady: h.dialplanReady }));
vi.mock("./jobs/retention.js", () => ({ startRetentionJob: h.jobs.startRetentionJob }));
vi.mock("./jobs/queue-callback.js", () => ({ startQueueCallbackJob: h.jobs.startQueueCallbackJob }));
vi.mock("./jobs/summary-email.js", () => ({ startSummaryEmailJob: h.jobs.startSummaryEmailJob }));
vi.mock("./jobs/archive.js", () => ({ startArchiveJob: h.jobs.startArchiveJob }));
vi.mock("./jobs/recording-convert.js", () => ({ startRecordingConvertJob: h.jobs.startRecordingConvertJob }));
vi.mock("./lib/sip-guard.js", () => ({ startSipGuard: h.jobs.startSipGuard }));
vi.mock("./jobs/trunk-monitor.js", () => ({ startTrunkMonitorJob: h.jobs.startTrunkMonitorJob }));
vi.mock("./jobs/nightly-backup.js", () => ({ startNightlyBackupJob: h.jobs.startNightlyBackupJob }));
vi.mock("./jobs/ssl-renew.js", () => ({ startSslRenewJob: h.jobs.startSslRenewJob }));
vi.mock("./jobs/clock-check.js", () => ({ startClockCheckJob: h.jobs.startClockCheckJob }));
vi.mock("./lib/recording-files.js", () => ({ purgeZeroSecondRecordings: h.purgeRecordings }));
vi.mock("./lib/tts.js", () => ({ purgeExpiredTtsCache: h.purgeTts, synthesizeSpeech: h.synth }));
vi.mock("./lib/media-readiness.js", () => ({
  getMediaReadiness: h.media,
  formatMediaDeployBanner: h.banner,
}));

import { config } from "./config.js";
import { main } from "./index.js";

const INDEX_PATH = fileURLToPath(new URL("./index.ts", import.meta.url));
const REPO_WEB_DIST = path.resolve(path.dirname(INDEX_PATH), "../../web/dist");

let root: string;
let webDist: string;
let app: FastifyInstance | undefined;
const saved = {
  port: config.port,
  recordingsDir: config.recordingsDir,
  uploadsDir: config.uploadsDir,
  configDir: config.asterisk.configDir,
  webDist: process.env.WEB_DIST,
};
const realSetTimeout = globalThis.setTimeout;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "index-cov-"));
  webDist = path.join(root, "web");
  await mkdir(path.join(webDist, "assets"), { recursive: true });
  await writeFile(path.join(webDist, "index.html"), "<!doctype html><title>spa</title>");
  await writeFile(path.join(webDist, "assets", "app-abc123.js"), "console.log(1)");
  await writeFile(path.join(webDist, "robots.txt"), "User-agent: *");
});

afterAll(async () => {
  config.port = saved.port;
  config.recordingsDir = saved.recordingsDir;
  config.uploadsDir = saved.uploadsDir;
  config.asterisk.configDir = saved.configDir;
  if (saved.webDist === undefined) delete process.env.WEB_DIST;
  else process.env.WEB_DIST = saved.webDist;
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const f of [
    h.secrets,
    h.loadTz,
    h.writeTz,
    h.adoptHost,
    h.enforceIp,
    h.challenge,
    h.authRoutes,
    h.attachFlow,
    h.attachAnnounce,
    h.ariStart,
    h.writeConfig,
    h.dialplanReady,
    h.purgeRecordings,
    h.purgeTts,
    h.synth,
    h.media,
    h.banner,
    ...Object.values(h.routes),
    ...Object.values(h.jobs),
  ]) {
    f.mockReset();
  }
  h.loadTz.mockResolvedValue("Europe/Istanbul");
  h.writeTz.mockResolvedValue(undefined);
  h.enforceIp.mockResolvedValue(true);
  h.ariStart.mockResolvedValue(undefined);
  h.writeConfig.mockResolvedValue(undefined);
  h.purgeRecordings.mockResolvedValue(0);
  h.purgeTts.mockResolvedValue(0);
  h.synth.mockResolvedValue({});
  h.media.mockResolvedValue({ warnings: [] });
  h.banner.mockReturnValue("[MonoSIP] OK");
  h.authRoutes.mockImplementation(async (a: FastifyInstance) => {
    a.get("/api/v1/boom", async () => {
      throw new Error("kaboom");
    });
    a.get("/api/v1/zod", async () => {
      throw Object.assign(new Error("bad"), { name: "ZodError", issues: [{ path: ["x"] }] });
    });
    a.get("/api/v1/ping", async () => ({ pong: true }));
  });

  const id = Math.random().toString(36).slice(2);
  config.port = 0;
  config.recordingsDir = path.join(root, id, "recordings");
  config.uploadsDir = path.join(root, id, "uploads");
  config.asterisk.configDir = path.join(root, id, "asterisk");
  process.env.WEB_DIST = webDist;
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  // The config-writer retry waits 3 s between attempts; skip that wait only.
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void, ms?: number, ...rest: unknown[]) =>
    ms === 3000 ? realSetTimeout(cb, 0) : realSetTimeout(cb, ms, ...rest)) as typeof setTimeout);
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
});

async function boot(): Promise<FastifyInstance> {
  app = await main();
  return app;
}

describe("main() boot wiring", () => {
  it("prepares dirs and time zone, registers every route module, starts runtime and jobs, then listens", async () => {
    const a = await boot();

    expect(h.secrets).toHaveBeenCalledTimes(1);
    for (const d of [config.recordingsDir, config.uploadsDir, path.join(config.asterisk.configDir, "voicemail")]) {
      expect(existsSync(d)).toBe(true);
    }
    expect((await stat(config.recordingsDir)).mode & 0o777).toBe(0o777);
    expect(h.writeTz).toHaveBeenCalledWith("Europe/Istanbul");
    expect(console.info).toHaveBeenCalledWith("[time] timezone Europe/Istanbul");

    expect(h.authRoutes).toHaveBeenCalledWith(a);
    for (const [name, f] of Object.entries(h.routes)) {
      expect(f, name).toHaveBeenCalledWith(a);
    }
    expect(h.attachFlow).toHaveBeenCalledTimes(1);
    expect(h.attachAnnounce).toHaveBeenCalledTimes(1);
    expect(h.ariStart).toHaveBeenCalledTimes(1);
    for (const [name, f] of Object.entries(h.jobs)) {
      expect(f, name).toHaveBeenCalledTimes(1);
    }
    expect(a.server.listening).toBe(true);
    await vi.waitFor(() => {
      expect(h.dialplanReady).toHaveBeenCalledTimes(1);
      expect(h.purgeRecordings).toHaveBeenCalledTimes(1);
      expect(h.purgeTts).toHaveBeenCalledWith(true);
      expect(h.synth).toHaveBeenCalledWith("Merhaba.", "tr", 1.05, "ema-lightning");
      expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^\[tts\] warm ema-lightning \d+ms$/));
      expect(console.log).toHaveBeenCalledWith("[MonoSIP] OK");
    });
    expect(h.writeConfig).toHaveBeenCalledTimes(1);
  });

  it("retries the Asterisk config until it succeeds before marking the dialplan ready", async () => {
    h.writeConfig.mockRejectedValueOnce(new Error("conf dir busy")).mockRejectedValueOnce(new Error("again"));
    await boot();
    await vi.waitFor(() => expect(h.dialplanReady).toHaveBeenCalledTimes(1));
    expect(h.writeConfig).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledWith("[boot] asterisk config:", "conf dir busy");
    expect(console.warn).toHaveBeenCalledWith("[boot] asterisk config:", "again");
  });

  it("logs (and survives) failing boot side tasks; prints only non-empty banner lines", async () => {
    h.purgeRecordings.mockRejectedValue(new Error("rec db"));
    h.purgeTts.mockRejectedValue(new Error("tts db"));
    h.synth.mockRejectedValue(new Error("model missing"));
    h.banner.mockReturnValue("\nline one\n\nline two\n");
    await boot();
    await vi.waitFor(() => {
      expect(console.warn).toHaveBeenCalledWith("[recording] purge", "rec db");
      expect(console.warn).toHaveBeenCalledWith("[tts-cache]", "tts db");
      expect(console.warn).toHaveBeenCalledWith("[tts] warm ema-lightning skipped:", "model missing");
      expect(console.log).toHaveBeenCalledWith("line two");
    });
    const logged = vi.mocked(console.log).mock.calls.map((c) => c[0]);
    expect(logged).toContain("line one");
    expect(logged).not.toContain("");
  });

  it("logs a tts module that throws synchronously", async () => {
    h.purgeTts.mockImplementation(() => {
      throw new Error("tts not configured");
    });
    await boot();
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith("[tts]", "tts not configured"));
    expect(h.synth).not.toHaveBeenCalled();
  });

  it("logs a failing media readiness check", async () => {
    h.media.mockRejectedValue(new Error("stun down"));
    await boot();
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith("[media]", "stun down"));
    expect(h.banner).not.toHaveBeenCalled();
  });

  it("ignores a recordings dir chmod failure", async () => {
    h.chmodFail = true;
    try {
      await expect(boot()).resolves.toBeDefined();
    } finally {
      h.chmodFail = false;
    }
    expect(existsSync(config.recordingsDir)).toBe(true);
    expect(h.ariStart).toHaveBeenCalledTimes(1);
  });

  it("propagates boot failures (e.g. missing secrets) without listening", async () => {
    h.secrets.mockImplementation(() => {
      throw new Error("SESSION_SECRET is a default");
    });
    await expect(main()).rejects.toThrow("SESSION_SECRET is a default");
    expect(h.ariStart).not.toHaveBeenCalled();
  });
});

describe("main() HTTP behaviour", () => {
  it("adopts the public host from X-Forwarded-Host (first value) or Host on every request", async () => {
    const a = await boot();
    await a.inject({ url: "/api/v1/ping", headers: { host: "pbx.local", "x-forwarded-host": "pbx.example.com" } });
    expect(h.adoptHost).toHaveBeenLastCalledWith("pbx.example.com");
    // Repeated X-Forwarded-Host headers arrive joined; adoptPublicIdentityFromHost takes the first.
    await a.inject({
      url: "/api/v1/ping",
      headers: { host: "pbx.local", "x-forwarded-host": ["first.example.com", "second.example.com"] as unknown as string },
    });
    expect(String(h.adoptHost.mock.lastCall?.[0]).split(",")[0]).toBe("first.example.com");
    await a.inject({ url: "/api/v1/ping", headers: { host: "pbx.local", "x-forwarded-host": "" } });
    expect(h.adoptHost).toHaveBeenLastCalledWith("pbx.local");
    const res = await a.inject({ url: "/api/v1/ping", headers: { host: "pbx.local" } });
    expect(h.adoptHost).toHaveBeenLastCalledWith("pbx.local");
    expect(res.json()).toEqual({ pong: true });
    expect(h.enforceIp).toHaveBeenCalledTimes(4);
  });

  it("stops the request when the admin IP guard rejects it", async () => {
    h.enforceIp.mockImplementation(async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
      reply.code(403).send({ error: "ip not allowed" });
      return false;
    });
    const a = await boot();
    const res = await a.inject({ url: "/api/v1/ping" });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "ip not allowed" });
  });

  it("serves ACME HTTP-01 challenges as plain text, 404 for unknown tokens", async () => {
    h.challenge.mockImplementation((t: string) => (t === "tok" ? "tok.keyauth" : undefined));
    const a = await boot();
    const ok = await a.inject({ url: "/.well-known/acme-challenge/tok" });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toMatch(/^text\/plain/);
    expect(ok.body).toBe("tok.keyauth");
    const miss = await a.inject({ url: "/.well-known/acme-challenge/nope" });
    expect(miss.statusCode).toBe(404);
    expect(miss.body).toBe("not found");
  });

  it("routes thrown errors through the API error handler", async () => {
    const a = await boot();
    const res = await a.inject({ url: "/api/v1/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Internal error" });
    const zod = await a.inject({ url: "/api/v1/zod" });
    expect(zod.statusCode).toBe(400);
    expect(zod.json()).toEqual({ error: "Validation failed", details: { issues: [{ path: ["x"] }], name: "ZodError" } });
  });

  it("reflects only allowed CORS origins with credentials", async () => {
    const a = await boot();
    const ok = await a.inject({ url: "/api/v1/ping", headers: { origin: "https://ok.example" } });
    expect(ok.headers["access-control-allow-origin"]).toBe("https://ok.example");
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    const bad = await a.inject({ url: "/api/v1/ping", headers: { origin: "https://evil.example" } });
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("serves the SPA with immutable assets, no-cache HTML and an index.html fallback", async () => {
    const a = await boot();
    const asset = await a.inject({ url: "/assets/app-abc123.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

    const html = await a.inject({ url: "/index.html" });
    expect(html.headers["cache-control"]).toBe("no-cache");

    const txt = await a.inject({ url: "/robots.txt" });
    expect(txt.statusCode).toBe(200);
    expect(txt.headers["cache-control"]).toBeUndefined();

    for (const url of ["/", "/portal/calls", "/portal/calls/?tab=2", "/admin//"]) {
      const res = await a.inject({ url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain("<title>spa</title>");
      expect(res.headers["cache-control"], url).toBe("no-cache");
    }
  });

  it("404s (JSON) for missing assets, files, API/WS paths and non-GET requests", async () => {
    const a = await boot();
    const cases: Array<[string, string, string]> = [
      ["GET", "/assets/app-old999.js", "/assets/app-old999.js"],
      ["GET", "/favicon.png", "/favicon.png"],
      ["GET", "/api/v1/nope/", "/api/v1/nope"],
      ["GET", "/ws/x?y=1", "/ws/x"],
      ["GET", "/asterisk-ws/x", "/asterisk-ws/x"],
      ["GET", "/.well-known/security.txt", "/.well-known/security.txt"],
      ["POST", "/portal/calls", "/portal/calls"],
      ["POST", "/?a=1?b", "/"],
      ["GET", "/api?x=/y/", "/api"],
    ];
    for (const [method, url, u] of cases) {
      const res = await a.inject({ method: method as "GET" | "POST", url });
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({
        message: `Route ${method}:${u} not found`,
        error: "Not Found",
        statusCode: 404,
      });
    }
  });

  it("serves API routes only when the web build is missing", async () => {
    process.env.WEB_DIST = path.join(root, "no-such-dist");
    const a = await boot();
    const res = await a.inject({ url: "/portal/calls" });
    expect(res.statusCode).toBe(404);
    expect((await a.inject({ url: "/api/v1/ping" })).statusCode).toBe(200);
  });

  it("falls back to apps/web/dist next to the API when WEB_DIST is blank", async () => {
    process.env.WEB_DIST = "   ";
    const a = await boot();
    const res = await a.inject({ url: "/portal/calls" });
    expect(res.statusCode).toBe(existsSync(path.join(REPO_WEB_DIST, "index.html")) ? 200 : 404);
  });
});

describe("process entry", () => {
  it("does not boot on import", () => {
    expect(h.secrets).not.toHaveBeenCalled();
  });

  it("boots via runCli when run directly, exiting 1 on a boot failure", async () => {
    const argv1 = process.argv[1];
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.secrets.mockImplementation(() => {
      throw new Error("secrets missing");
    });
    try {
      process.argv[1] = INDEX_PATH;
      vi.resetModules();
      await import("./index.js");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(err).toHaveBeenCalledWith(expect.objectContaining({ message: "secrets missing" }));
    } finally {
      process.argv[1] = argv1;
    }
  });
});
