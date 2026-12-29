import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { ExtensionPasswordSchema, ForwardingRuleSchema } from "@monosip/shared";
import { db } from "../db/client.js";
import {
  cdr,
  extensionForwarding,
  extensions,
  missedCalls,
  recordingAccessLog,
  recordings,
  voicemails,
} from "../db/schema.js";
import { requireExtension } from "../lib/auth.js";
import { decrypt, encrypt, scryptHash } from "../lib/crypto.js";
import { config } from "../config.js";
import { browserWebsocketUrl, clientIsHttps } from "../lib/public-identity.js";
import { ari } from "../asterisk/ari.js";
import { createReadStream, existsSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { importMailboxFiles, voicemailGreetingMediaId } from "../lib/voicemail-inbox.js";
import { audioContentType } from "../lib/audio-mime.js";

/** Ids are uuid columns: a malformed one must be a 404, not a Postgres cast error (500). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function portalRoutes(app: FastifyInstance) {
  app.get("/api/v1/me", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string; number: string };
    const [ext] = await db.select().from(extensions).where(eq(extensions.id, a.id));
    if (!ext) return reply.code(404).send({ error: "Not found" });
    return {
      id: ext.id,
      number: ext.number,
      name: ext.name,
      dnd: ext.dnd,
      email: ext.email,
      mobileForwardAllowed: ext.mobileForwardAllowed,
      voicemailGreeting: ext.voicemailGreeting ?? "",
      voicemailGreetingVoice: ext.voicemailGreetingVoice,
      voicemailGreetingLang: ext.voicemailGreetingLang,
      // Times in the portal are shown in the PBX time zone, not the browser's.
      timezone: (await import("../lib/system-time.js")).systemTimezone(),
    };
  });

  app.get("/api/v1/me/sip-credentials", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string; number: string };
    const [ext] = await db.select().from(extensions).where(eq(extensions.id, a.id));
    if (!ext) return reply.code(404).send({ error: "Not found" });
    let password = "";
    try {
      password = decrypt(ext.sipSecretEnc);
    } catch {
      return reply.code(500).send({ error: "SIP secret unavailable" });
    }
    // Prefer live public identity (adopted from Host when vault left localhost).
    // Node's HTTP parser joins a repeated X-* header into one comma-separated string.
    const hostHdr = req.headers["x-forwarded-host"] as string | undefined;
    const hostRaw = hostHdr || req.hostname;
    const host = String(hostRaw)
      .split(",")[0]
      ?.trim()
      .split(":")[0];
    const domain =
      config.sipDomain && config.sipDomain !== "localhost"
        ? config.sipDomain
        : host || config.sipDomain;
    const websocketUrl = browserWebsocketUrl(
      host || "",
      clientIsHttps(req.headers, req.protocol),
      config.sipWssUrl,
    );

    return {
      extension: ext.number,
      password,
      domain,
      websocketUrl,
      displayName: ext.name,
      expiresIn: 300,
    };
  });

  app.get("/api/v1/me/calls", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { number: string };
    return db
      .select()
      .from(cdr)
      .where(
        or(eq(cdr.extensionNumber, a.number), eq(cdr.caller, a.number), eq(cdr.callee, a.number)),
      )
      .orderBy(desc(cdr.startedAt))
      .limit(100);
  });

  app.get("/api/v1/me/missed-calls", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { number: string };
    return db
      .select()
      .from(missedCalls)
      .where(eq(missedCalls.target, a.number))
      .orderBy(desc(missedCalls.at))
      .limit(50);
  });

  // Opening the Missed list acknowledges pending rows so the phone badge clears.
  app.post("/api/v1/me/missed-calls/seen", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { number: string };
    await db
      .update(missedCalls)
      .set({ seen: true })
      .where(
        and(
          eq(missedCalls.target, a.number),
          eq(missedCalls.status, "pending"),
          eq(missedCalls.seen, false),
        ),
      );
    return { ok: true };
  });

  app.get("/api/v1/me/recordings", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string; number: string };
    const [ext] = await db.select().from(extensions).where(eq(extensions.id, a.id));
    if (!ext?.recordingListenAllowed) return [];
    const myCalls = await db
      .select()
      .from(cdr)
      .where(
        or(eq(cdr.extensionNumber, a.number), eq(cdr.caller, a.number), eq(cdr.callee, a.number)),
      )
      .orderBy(desc(cdr.startedAt))
      .limit(200);
    const parties = new Map<string, { caller: string | null; callee: string | null }>();
    for (const call of myCalls) {
      if (!parties.has(call.callId)) {
        parties.set(call.callId, { caller: call.caller, callee: call.callee });
      }
    }
    if (!parties.size) return [];
    // Look up this extension's calls directly: taking the newest 200 rows
    // PBX-wide and filtering afterwards hid every recording of a quieter
    // extension once other extensions had recorded 200 newer calls.
    const all = await db
      .select()
      .from(recordings)
      .where(inArray(recordings.callId, [...parties.keys()]))
      .orderBy(desc(recordings.createdAt))
      .limit(200);
    return all
      .filter((r) => (r.duration ?? 0) > 0)
      .map((r) => {
        const party = parties.get(r.callId);
        return { ...r, caller: party?.caller ?? null, callee: party?.callee ?? null };
      });
  });

  app.get("/api/v1/me/recordings/:id/stream", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string; number: string };
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: "Not found" });
    const [extRow] = await db.select().from(extensions).where(eq(extensions.id, a.id));
    if (!extRow?.recordingListenAllowed) {
      return reply.code(403).send({ error: "Recording listen not allowed" });
    }
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, id));
    if (!rec || !existsSync(rec.filePath)) return reply.code(404).send({ error: "Not found" });
    // Ownership: recording must belong to a CDR involving this extension
    const [owned] = await db
      .select({ id: cdr.id })
      .from(cdr)
      .where(
        and(
          eq(cdr.callId, rec.callId),
          or(
            eq(cdr.extensionNumber, a.number),
            eq(cdr.caller, a.number),
            eq(cdr.callee, a.number),
          ),
        ),
      )
      .limit(1);
    if (!owned) return reply.code(404).send({ error: "Not found" });
    const { statSync } = await import("node:fs");
    const st = statSync(rec.filePath);
    if (st.size < 128) return reply.code(404).send({ error: "Recording file is empty" });
    await db.insert(recordingAccessLog).values({
      recordingId: id,
      actorType: "extension",
      actorId: a.id,
      action: "stream",
    });
    reply.header("content-type", audioContentType(rec.filePath));
    reply.header("content-disposition", "inline");
    reply.header("content-length", String(st.size));
    reply.header("accept-ranges", "bytes");
    return reply.send(createReadStream(rec.filePath));
  });

  app.get("/api/v1/me/voicemails", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string; number: string };
    try {
      await importMailboxFiles(a.id, a.number);
    } catch (err) {
      req.log.warn({ err }, "voicemail import failed");
    }
    return db
      .select()
      .from(voicemails)
      .where(eq(voicemails.extensionId, a.id))
      .orderBy(desc(voicemails.at));
  });

  app.patch("/api/v1/me/voicemails/:id", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string };
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: "Not found" });
    const body = z.object({ read: z.boolean() }).parse(req.body);
    await db
      .update(voicemails)
      .set({ read: body.read })
      .where(and(eq(voicemails.id, id), eq(voicemails.extensionId, a.id)));
    return { ok: true };
  });

  app.get("/api/v1/me/voicemails/:id/stream", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string };
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: "Not found" });
    const [vm] = await db
      .select()
      .from(voicemails)
      .where(and(eq(voicemails.id, id), eq(voicemails.extensionId, a.id)));
    if (!vm || !existsSync(vm.filePath)) return reply.code(404).send({ error: "Not found" });
    if (statSync(vm.filePath).size < 128) return reply.code(404).send({ error: "Recording file is empty" });
    const { browserWavBytes } = await import("../lib/recording-files.js");
    const body = await browserWavBytes(vm.filePath);
    if (body.length < 128) return reply.code(404).send({ error: "Recording file is empty" });
    reply.header("content-type", "audio/wav");
    reply.header("content-length", String(body.length));
    reply.header("accept-ranges", "bytes");
    reply.header("cache-control", "private, max-age=60");
    return reply.send(Readable.from(body));
  });

  app.delete("/api/v1/me/voicemails/:id", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string };
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: "Not found" });
    const [vm] = await db
      .select()
      .from(voicemails)
      .where(and(eq(voicemails.id, id), eq(voicemails.extensionId, a.id)));
    if (!vm) return reply.code(404).send({ error: "Not found" });
    const { unlink } = await import("node:fs/promises");
    await unlink(vm.filePath).catch(() => undefined);
    await db.delete(voicemails).where(eq(voicemails.id, vm.id));
    return { ok: true };
  });

  app.get("/api/v1/me/forwarding", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string };
    return db
      .select()
      .from(extensionForwarding)
      .where(eq(extensionForwarding.extensionId, a.id));
  });

  app.put("/api/v1/me/forwarding", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string };
    const rules = z.array(ForwardingRuleSchema).parse(req.body);
    const [extRow] = await db.select().from(extensions).where(eq(extensions.id, a.id)).limit(1);
    if (rules.some((r) => r.destType === "external") && !extRow?.mobileForwardAllowed) {
      return reply.code(403).send({ error: "Mobile/external forward not allowed for this extension" });
    }
    await db.delete(extensionForwarding).where(eq(extensionForwarding.extensionId, a.id));
    if (rules.length) {
      await db.insert(extensionForwarding).values(
        rules.map((r) => ({
          extensionId: a.id,
          condition: r.condition,
          ringSeconds: r.ringSeconds,
          destType: r.destType,
          destId: r.destId,
        })),
      );
    }
    const { tryReloadAsterisk } = await import("../asterisk/config-writer.js");
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.put("/api/v1/me/voicemail-greeting", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string; number: string };
    const body = z
      .object({
        text: z.string().max(500),
        voice: z.enum(["female", "male", "ema-lightning"]),
        language: z.enum(["en", "tr"]),
      })
      .parse(req.body);
    const text = body.text.trim();
    const voice = body.voice;
    const language = voice === "ema-lightning" ? "tr" : body.language;
    const mediaId = voicemailGreetingMediaId(a.number);
    const wavPath = path.join(config.asterisk.configDir, "sounds", "monosip", `${mediaId}.wav`);
    if (text) {
      try {
        const { synthesizeSpeech, writePromptWav } = await import("../lib/tts.js");
        const wav = await synthesizeSpeech(text, language, 1.05, voice);
        await writePromptWav(mediaId, wav);
      } catch (e) {
        return reply.code(503).send({ error: (e as Error).message });
      }
    } else {
      await unlink(wavPath).catch(() => undefined);
    }
    await db
      .update(extensions)
      .set({
        voicemailGreeting: text || null,
        voicemailGreetingVoice: voice,
        voicemailGreetingLang: language,
        updatedAt: new Date(),
      })
      .where(eq(extensions.id, a.id));
    const { tryReloadAsterisk } = await import("../asterisk/config-writer.js");
    await tryReloadAsterisk();
    return { ok: true };
  });

  app.put("/api/v1/me/dnd", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string; number: string };
    const body = z.object({ dnd: z.boolean() }).parse(req.body);
    await db.update(extensions).set({ dnd: body.dnd }).where(eq(extensions.id, a.id));
    ari.setExtensionState(a.number, body.dnd ? "dnd" : "idle");
    const { syncDndAstDb } = await import("../lib/astdb-dnd.js");
    await syncDndAstDb(a.number, body.dnd);
    // Rebuild queues so DND agents are skipped (same as admin DND)
    const { tryReloadAsterisk } = await import("../asterisk/config-writer.js");
    await tryReloadAsterisk();
    return { ok: true, dnd: body.dnd };
  });

  app.get("/api/v1/me/directory", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const rows = await db.select().from(extensions).orderBy(extensions.number);
    const { extensionPresence } = await import("../lib/presence.js");
    const presence = await extensionPresence(rows);
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      name: r.name,
      dnd: r.dnd,
      // extensionPresence returns a state for every row it is given.
      state: presence.get(r.number)!,
    }));
  });

  app.patch("/api/v1/me/password", async (req, reply) => {
    const actor = await requireExtension(req, reply);
    if (!actor) return;
    const a = actor as { id: string };
    const body = z.object({ password: ExtensionPasswordSchema }).parse(req.body);
    // Same password for the portal and SIP (see admin-extensions.ts)
    await db
      .update(extensions)
      .set({ portalPasswordHash: scryptHash(body.password), sipSecretEnc: encrypt(body.password) })
      .where(eq(extensions.id, a.id));
    const { tryReloadAsterisk } = await import("../asterisk/config-writer.js");
    await tryReloadAsterisk();
    return { ok: true };
  });
}
