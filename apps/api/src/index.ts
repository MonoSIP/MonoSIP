import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { QuietAccessLogController } from "./lib/http-access-log.js";
import { createTrustProxy } from "./lib/trust-proxy.js";
import { ari } from "./asterisk/ari.js";
import { attachFlowRuntime } from "./asterisk/flow-runtime.js";
import { attachAnnounceRuntime } from "./lib/announce-call.js";
import { authRoutes } from "./routes/auth.js";
import { adminExtensionRoutes } from "./routes/admin-extensions.js";
import { adminResourceRoutes } from "./routes/admin-resources.js";
import { portalRoutes } from "./routes/portal.js";
import { integrationRoutes } from "./routes/integration.js";
import { wsRoutes } from "./routes/ws.js";
import { asteriskWsProxyRoutes } from "./routes/asterisk-ws-proxy.js";
import { isDirectRun, runCli } from "./db/cli-entry.js";

/** Boot the API: routes, Asterisk runtime, background jobs, then listen. */
export async function main() {
  const { assertSecretsConfigured } = await import("./lib/secret-check.js");
  assertSecretsConfigured();
  await mkdir(config.recordingsDir, { recursive: true });
  // umask 0077 would leave this 0700, and MixMonitor then cannot store the wav.
  await chmod(config.recordingsDir, 0o777).catch(() => undefined);
  await mkdir(config.uploadsDir, { recursive: true });
  await mkdir(config.asterisk.configDir, { recursive: true });
  await mkdir(path.join(config.asterisk.configDir, "voicemail"), { recursive: true });
  // Settings time zone for this process: schedules, nightly jobs, reports.
  const { loadSystemTimezone, writeAsteriskTimezoneFile } = await import("./lib/system-time.js");
  const tz = await loadSystemTimezone();
  await writeAsteriskTimezoneFile(tz);
  console.info(`[time] timezone ${tz}`);

  const app = Fastify({
    logger: true,
    // Quiet health probes + SPA assets; keep API traffic and failures.
    logController: new QuietAccessLogController(),
    // Only the configured reverse proxies may set the client address via
    // X-Forwarded-For; every other peer is identified by its socket address.
    trustProxy: createTrustProxy(config.trustedProxyCidrs),
  });

  const { isAllowedCorsOrigin } = await import("./lib/cors-origin.js");
  await app.register(cors, {
    // Only same-origin / configured / LAN origins may send credentials; an
    // arbitrary site must not be reflected back with Allow-Credentials.
    origin: (origin, cb) => cb(null, isAllowedCorsOrigin(origin ?? undefined)),
    credentials: true,
  });
  await app.register(cookie, {
    secret: config.sessionSecret,
  });
  await app.register(multipart, {
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  });
  await app.register(websocket);
  const { registerInternalFormParser } = await import("./lib/internal-form.js");
  registerInternalFormParser(app);

  const { sendApiError } = await import("./lib/error-handler.js");
  app.setErrorHandler((err, _req, reply) => sendApiError(err, reply, (e) => app.log.error(e)));

  app.addHook("onRequest", async (req, reply) => {
    const { adoptPublicIdentityFromHost } = await import("./lib/public-identity.js");
    // First value when the header arrives as an array (Node joins repeats with ", ",
    // which adoptPublicIdentityFromHost splits itself).
    const forwarded = [req.headers["x-forwarded-host"]].flat()[0];
    adoptPublicIdentityFromHost(forwarded || req.hostname);

    const { enforceAdminIpAccess } = await import("./lib/admin-ip-guard.js");
    const ok = await enforceAdminIpAccess(req, reply);
    if (!ok) return;
  });

  // Let's Encrypt HTTP-01 (proxied from nginx :80) — public, no auth
  app.get("/.well-known/acme-challenge/:token", async (req, reply) => {
    const { getHttp01Challenge } = await import("./lib/ssl-certs.js");
    const { token } = req.params as { token: string };
    const body = getHttp01Challenge(token);
    if (!body) return reply.code(404).send("not found");
    return reply.type("text/plain").send(body);
  });

  await authRoutes(app);
  await adminExtensionRoutes(app);
  await adminResourceRoutes(app);
  const { updateRoutes } = await import("./routes/updates.js");
  await updateRoutes(app);
  const { securityRoutes } = await import("./routes/security.js");
  await securityRoutes(app);
  await portalRoutes(app);
  await integrationRoutes(app);
  const { widgetRoutes } = await import("./routes/widgets.js");
  await widgetRoutes(app);
  await wsRoutes(app);
  await asteriskWsProxyRoutes(app);

  attachFlowRuntime();
  attachAnnounceRuntime();
  await ari.start();

  // Sync PJSIP secrets + dialplan on boot (seed may have raced empty conf / bad perms).
  // Health stays 503 until this finishes, so NineDeploy does not cut over early.
  void (async () => {
    const { writeAsteriskConfig } = await import("./asterisk/config-writer.js");
    const { markDialplanReady } = await import("./lib/service-readiness.js");
    for (;;) {
      try {
        await writeAsteriskConfig();
        markDialplanReady();
        return;
      } catch (e) {
        console.warn("[boot] asterisk config:", (e as Error).message);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  })();

  const { startRetentionJob } = await import("./jobs/retention.js");
  startRetentionJob();
  // Drop legacy empty / 0s recording rows once at boot
  void import("./lib/recording-files.js")
    .then(({ purgeZeroSecondRecordings }) => purgeZeroSecondRecordings())
    .catch((e) => console.warn("[recording] purge", (e as Error).message));
  const { startQueueCallbackJob } = await import("./jobs/queue-callback.js");
  startQueueCallbackJob();
  const { startSummaryEmailJob } = await import("./jobs/summary-email.js");
  startSummaryEmailJob();
  const { startArchiveJob } = await import("./jobs/archive.js");
  startArchiveJob();
  const { startRecordingConvertJob } = await import("./jobs/recording-convert.js");
  startRecordingConvertJob();
  // Ban addresses that brute-force SIP (AMI security events → SIP ACL deny)
  const { startSipGuard } = await import("./lib/sip-guard.js");
  startSipGuard();
  const { startTrunkMonitorJob } = await import("./jobs/trunk-monitor.js");
  startTrunkMonitorJob();
  const { startNightlyBackupJob } = await import("./jobs/nightly-backup.js");
  startNightlyBackupJob();
  const { startSslRenewJob } = await import("./jobs/ssl-renew.js");
  startSslRenewJob();
  const { startClockCheckJob } = await import("./jobs/clock-check.js");
  startClockCheckJob();

  // Queue announce TTS packs are built from writeAsteriskConfig when a queue
  // needs position/holdtime/callback prompts (avoids a second boot-time scan).

  // One tts import for both boot tasks (vitest mocks hand a second concurrent
  // import of a mocked module the real one; a single import is simpler anyway).
  void import("./lib/tts.js")
    .then(async ({ purgeExpiredTtsCache, synthesizeSpeech }) => {
      // Drop expired live IVR TTS cache rows (+ WAV files)
      void purgeExpiredTtsCache(true).catch((e) => console.warn("[tts-cache]", (e as Error).message));
      // Warm the neural TTS models: the first synth after boot loads them (~25 s),
      // which the first caller after a deploy would otherwise hear as silence.
      for (const [text, lang, voice] of [["Merhaba.", "tr", "ema-lightning"]] as const) {
        const t0 = Date.now();
        await synthesizeSpeech(text, lang, 1.05, voice)
          .then(() => console.log(`[tts] warm ${voice} ${Date.now() - t0}ms`))
          .catch((e) => console.warn(`[tts] warm ${voice} skipped:`, (e as Error).message));
      }
    })
    .catch((e) => console.warn("[tts]", (e as Error).message));

  // NineDeploy / single-container: serve the Vite SPA next to the API.
  const webDist =
    process.env.WEB_DIST?.trim() ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  if (existsSync(path.join(webDist, "index.html"))) {
    await app.register(fastifyStatic, {
      root: webDist,
      wildcard: false,
      // dist/ ships .br / .gz next to each asset (apps/web/scripts/precompress.mjs)
      preCompressed: true,
      // Cache-Control is set below; the plugin's own "max-age=0" overwrote it.
      cacheControl: false,
      // @fastify/static v11 passes a FastifyReply here (v8 passed the raw
      // ServerResponse), so use reply.header(), not res.setHeader().
      setHeaders: (reply, filePath) => {
        // Hashed Vite chunks never change; index.html must always be revalidated
        // so a redeploy doesn't leave tabs pointing at deleted chunk hashes.
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          reply.header("Cache-Control", "public, max-age=31536000, immutable");
        } else if (filePath.endsWith(".html")) {
          reply.header("Cache-Control", "no-cache");
        }
      },
    });
    app.setNotFoundHandler((req, reply) => {
      const u = req.url.replace(/\?.*$/s, "").replace(/\/+$/, "") || "/";
      if (
        req.method === "GET" &&
        // Missing files (e.g. stale chunk hashes after a deploy) must 404, not get index.html.
        !u.startsWith("/assets/") &&
        !/\.[a-z0-9]+$/i.test(u) &&
        !u.startsWith("/api") &&
        !u.startsWith("/ws") &&
        !u.startsWith("/asterisk-ws") &&
        !u.startsWith("/.well-known")
      ) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({
        message: `Route ${req.method}:${u} not found`,
        error: "Not Found",
        statusCode: 404,
      });
    });
    app.log.info(`Serving web UI from ${webDist}`);
  } else {
    app.log.warn(`Web UI not found at ${webDist} — only API routes available`);
  }

  await app.listen({ port: config.port, host: "0.0.0.0" });
  app.log.info(`MonoSIP API listening on :${config.port}`);

  // NineDeploy logs: tell operators softphone needs host UDP RTP (no port-forward expertise assumed).
  void import("./lib/media-readiness.js")
    .then(async ({ getMediaReadiness, formatMediaDeployBanner }) => {
      const media = await getMediaReadiness();
      const banner = formatMediaDeployBanner(media);
      for (const line of banner.split("\n")) {
        if (line.length) console.log(line);
      }
    })
    .catch((e) => console.warn("[media]", (e as Error).message));
  return app;
}

// `tsx src/index.ts` (container entrypoint) / `node dist/index.js`; not on import.
if (isDirectRun(import.meta.url)) void runCli(main);
