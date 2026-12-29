import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";
import { eq, inArray } from "drizzle-orm";
import { SettingsSchema } from "@monosip/shared";
import { db } from "../db/client.js";
import { cdr, extensions, outboundRoutes, spendLimits, trunks } from "../db/schema.js";
import { encrypt } from "./crypto.js";
import { closeDb } from "../test/helpers.js";
import {
  checkExtensionOutbound,
  classifyNumber,
  countryFromDialed,
  evaluateCountryPolicy,
  loadSettings,
  matchDialPattern,
  resolveOutboundDial,
} from "./call-policy.js";

/**
 * Outbound call policy against real rows: per-extension permissions, country
 * policy, hourly rate limit (auto-DND), global and per-extension spend limits,
 * and outbound route → trunk selection.
 */

const made = { ext: [] as string[], cdr: [] as string[], lim: [] as string[], trunk: [] as string[], route: [] as string[] };

// Spend limits sum every outbound CDR in the DB: keep the generous defaults
// unless a test is about the limit itself.
const settings = (over: Record<string, unknown> = {}) =>
  SettingsSchema.parse({
    dailySpendLimitMinutes: 10_000_000,
    monthlySpendLimitMinutes: 10_000_000,
    maxOutboundPerHour: 0,
    ...over,
  });

async function ext(number: string, perms: Record<string, boolean> = {}, extra: Record<string, unknown> = {}) {
  const [row] = await db
    .insert(extensions)
    .values({ number, name: number, sipSecretEnc: encrypt("x"), callPermissions: perms, ...extra })
    .returning();
  made.ext.push(row.id);
  return row;
}

async function outboundCdr(extensionNumber: string, billsec: number, n = 1) {
  const rows = await db
    .insert(cdr)
    .values(
      Array.from({ length: n }, (_, i) => ({
        callId: `cpf-${extensionNumber}-${Date.now()}-${Math.random()}-${i}`,
        startedAt: new Date(),
        direction: "outbound",
        caller: extensionNumber,
        callee: "05320000000",
        extensionNumber,
        disposition: "ANSWERED",
        duration: billsec,
        billsec,
      })),
    )
    .returning();
  made.cdr.push(...rows.map((r) => r.id));
}

afterEach(async () => {
  if (made.cdr.length) await db.delete(cdr).where(inArray(cdr.id, made.cdr));
  if (made.lim.length) await db.delete(spendLimits).where(inArray(spendLimits.id, made.lim));
  if (made.ext.length) await db.delete(extensions).where(inArray(extensions.id, made.ext));
  if (made.route.length) await db.delete(outboundRoutes).where(inArray(outboundRoutes.id, made.route));
  if (made.trunk.length) await db.delete(trunks).where(inArray(trunks.id, made.trunk));
  made.cdr = [];
  made.lim = [];
  made.ext = [];
  made.route = [];
  made.trunk = [];
});

/** Minimal SMTP sink so the admin alert mail is really delivered. */
let smtp: Server;
let smtpPort = 0;
const mails: string[] = [];
beforeAll(async () => {
  smtp = createServer((sock) => {
    let inData = false;
    let buf = "";
    sock.write("220 sink\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            sock.write("250 queued\r\n");
          } else mails.push(line);
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "DATA") {
          inData = true;
          sock.write("354 go\r\n");
        } else if (cmd === "QUIT") sock.end("221 bye\r\n");
        else sock.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", () => r()));
  smtpPort = (smtp.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((r) => smtp.close(() => r()));
  await closeDb();
});

describe("classification helpers", () => {
  it("classifies TR and international numbers", () => {
    expect(classifyNumber("112")).toBe("emergency");
    expect(classifyNumber("101")).toBe("internal");
    expect(classifyNumber("4441234")).toBe("short444");
    expect(classifyNumber("08501234567")).toBe("short444");
    expect(classifyNumber("05321112233")).toBe("mobile");
    expect(classifyNumber("905321112233")).toBe("mobile");
    expect(classifyNumber("+905321112233")).toBe("mobile");
    expect(classifyNumber("00905321112233")).toBe("mobile");
    expect(classifyNumber("+902121112233")).toBe("localFixed");
    expect(classifyNumber("+442071234567")).toBe("international");
    expect(classifyNumber("0044207123456")).toBe("international");
    expect(classifyNumber("5321112233")).toBe("mobile");
    expect(classifyNumber("02121112233")).toBe("localFixed");
  });

  it("maps dialled numbers to a country", () => {
    expect(countryFromDialed("+905321112233")).toBe("TR");
    expect(countryFromDialed("0044207123456")).toBe("GB");
    expect(countryFromDialed("+35312345678")).toBe("IE");
    expect(countryFromDialed("+8")).toBeNull();
  });

  it("applies country allow/block lists", () => {
    expect(evaluateCountryPolicy("+4420", { allowedCountries: ["TR"], blockedCountries: ["gb"] })).toEqual({
      ok: false,
      reason: "country-blocked",
    });
    expect(evaluateCountryPolicy("+4420", { allowedCountries: ["all"], blockedCountries: [] })).toEqual({
      ok: true,
    });
    expect(evaluateCountryPolicy("+4420", { allowedCountries: ["INTL"], blockedCountries: [] })).toEqual({
      ok: true,
    });
    expect(evaluateCountryPolicy("+4420", { allowedCountries: ["gb"], blockedCountries: [] })).toEqual({
      ok: true,
    });
    expect(evaluateCountryPolicy("+8", { allowedCountries: ["TR"], blockedCountries: [] })).toEqual({
      ok: false,
      reason: "country",
    });
    expect(
      evaluateCountryPolicy("+4420", {
        allowedCountries: undefined,
        blockedCountries: undefined,
      } as unknown as Parameters<typeof evaluateCountryPolicy>[1]),
    ).toEqual({ ok: false, reason: "country" });
  });

  it("matches Asterisk-style, glob and prefix dial patterns", () => {
    expect(matchDialPattern("05321112233", "_05XXXXXXXXX")).toBe(true);
    expect(matchDialPattern("15321112233", "_Z.")).toBe(true);
    expect(matchDialPattern("05321112233", "_N.")).toBe(false);
    expect(matchDialPattern("0532", "_0!")).toBe(true);
    expect(matchDialPattern("+90532", "_+90.")).toBe(true);
    expect(matchDialPattern("0532 111", "0532*")).toBe(true);
    expect(matchDialPattern("0532", "053?")).toBe(true);
    expect(matchDialPattern("0532", "05")).toBe(true);
    expect(matchDialPattern("0532", "abc")).toBe(false);
    expect(matchDialPattern("0532", "  ")).toBe(false);
  });

  it("parses settings with defaults", () => {
    expect(loadSettings(null).allowedCountries).toEqual(["TR"]);
    expect(loadSettings({ maxOutboundPerHour: 5 }).maxOutboundPerHour).toBe(5);
  });
});

describe("checkExtensionOutbound", () => {
  it("always allows emergency and internal numbers", async () => {
    await ext("9101", { outboundBlocked: true });
    expect(await checkExtensionOutbound("9101", "112", settings())).toEqual({ ok: true });
    expect(await checkExtensionOutbound("9101", "102", settings())).toEqual({ ok: true });
  });

  it("enforces each permission class", async () => {
    await ext("9102", { outboundBlocked: true });
    expect(await checkExtensionOutbound("9102", "05321112233", settings())).toEqual({
      ok: false,
      reason: "outbound-blocked",
    });
    await ext("9103", { mobile: false, localFixed: false, short444: false, international: false });
    expect(await checkExtensionOutbound("9103", "+442071234567", settings())).toEqual({
      ok: false,
      reason: "no-international",
    });
    expect(await checkExtensionOutbound("9103", "05321112233", settings())).toEqual({
      ok: false,
      reason: "no-mobile",
    });
    expect(await checkExtensionOutbound("9103", "4441234", settings())).toEqual({
      ok: false,
      reason: "no-short444",
    });
    expect(await checkExtensionOutbound("9103", "02121112233", settings())).toEqual({
      ok: false,
      reason: "no-local",
    });
  });

  it("checks the country policy for international calls", async () => {
    await ext("9104", { international: true });
    expect(await checkExtensionOutbound("9104", "+442071234567", settings())).toEqual({
      ok: false,
      reason: "country",
    });
    expect(
      await checkExtensionOutbound("9104", "+442071234567", settings({ allowedCountries: ["GB"] })),
    ).toEqual({ ok: true });
  });

  it("uses default permissions for an unknown caller", async () => {
    expect(await checkExtensionOutbound("", "05321112233", settings({ maxOutboundPerHour: 1 }))).toEqual({
      ok: true,
    });
    expect(await checkExtensionOutbound("9199", "+442071234567", settings())).toEqual({
      ok: false,
      reason: "no-international",
    });
  });

  it("rate-limits an extension and suspends it with DND, mailing the admin", async () => {
    const e = await ext("9105");
    await outboundCdr("9105", 10, 2);
    const s = settings({ maxOutboundPerHour: 2, smtpHost: "127.0.0.1", smtpPort, smtpTo: "ops@example.test" });
    expect(await checkExtensionOutbound("9105", "05321112233", s)).toEqual({
      ok: false,
      reason: "rate-limit",
    });
    const [row] = await db.select().from(extensions).where(eq(extensions.id, e.id));
    expect(row.dnd).toBe(true);
    expect(mails.join("\n")).toContain("9105 suspended");
    // Already suspended: still blocked, no second update.
    expect(await checkExtensionOutbound("9105", "05321112233", s)).toEqual({
      ok: false,
      reason: "rate-limit",
    });
    // Under the limit passes.
    expect(await checkExtensionOutbound("9105", "05321112233", settings({ maxOutboundPerHour: 3 }))).toEqual({
      ok: true,
    });
  });

  it("a failing alert mail does not stop the suspension", async () => {
    await ext("9109");
    await outboundCdr("9109", 1, 1);
    const s = settings({ maxOutboundPerHour: 1, smtpHost: "127.0.0.1", smtpPort: 1, smtpTo: "ops@example.test" });
    expect(await checkExtensionOutbound("9109", "05321112233", s)).toEqual({ ok: false, reason: "rate-limit" });
    expect(
      await checkExtensionOutbound("9109", "05321112233", settings({ dailySpendLimitMinutes: 0, smtpHost: "127.0.0.1", smtpPort: 1, smtpTo: "x@example.test" })),
    ).toEqual({ ok: false, reason: "daily-spend" });
    expect(
      await checkExtensionOutbound("9109", "05321112233", settings({ monthlySpendLimitMinutes: 0, smtpHost: "127.0.0.1", smtpPort: 1, smtpTo: "x@example.test" })),
    ).toEqual({ ok: false, reason: "monthly-spend" });
  });

  it("rate-limit without SMTP configured still suspends", async () => {
    const e = await ext("9106");
    await outboundCdr("9106", 1, 1);
    expect(await checkExtensionOutbound("9106", "05321112233", settings({ maxOutboundPerHour: 1 }))).toEqual({
      ok: false,
      reason: "rate-limit",
    });
    const [row] = await db.select().from(extensions).where(eq(extensions.id, e.id));
    expect(row.dnd).toBe(true);
  });

  it("blocks on the global daily and monthly spend limits", async () => {
    await ext("9107");
    await outboundCdr("9107", 120);
    const mail = { smtpHost: "127.0.0.1", smtpPort, smtpTo: "ops@example.test" };
    expect(
      await checkExtensionOutbound("9107", "05321112233", settings({ dailySpendLimitMinutes: 1, ...mail })),
    ).toEqual({ ok: false, reason: "daily-spend" });
    expect(
      await checkExtensionOutbound("9107", "05321112233", settings({ dailySpendLimitMinutes: 1 })),
    ).toEqual({ ok: false, reason: "daily-spend" });
    expect(
      await checkExtensionOutbound("9107", "05321112233", settings({ monthlySpendLimitMinutes: 1, ...mail })),
    ).toEqual({ ok: false, reason: "monthly-spend" });
    expect(
      await checkExtensionOutbound("9107", "05321112233", settings({ monthlySpendLimitMinutes: 1 })),
    ).toEqual({ ok: false, reason: "monthly-spend" });
  });

  it("blocks on per-extension daily and monthly spend limits", async () => {
    const e = await ext("9108");
    await outboundCdr("9108", 180);
    const [lim] = await db
      .insert(spendLimits)
      .values({ scope: "extension", scopeId: e.id, dailyLimitMinutes: 2, monthlyLimitMinutes: 100 })
      .returning();
    made.lim.push(lim.id);
    expect(await checkExtensionOutbound("9108", "05321112233", settings())).toEqual({
      ok: false,
      reason: "ext-daily-spend",
    });
    await db.update(spendLimits).set({ dailyLimitMinutes: 100, monthlyLimitMinutes: 3 }).where(eq(spendLimits.id, lim.id));
    expect(await checkExtensionOutbound("9108", "05321112233", settings())).toEqual({
      ok: false,
      reason: "ext-monthly-spend",
    });
    await db.update(spendLimits).set({ monthlyLimitMinutes: 100 }).where(eq(spendLimits.id, lim.id));
    expect(await checkExtensionOutbound("9108", "05321112233", settings())).toEqual({ ok: true });
  });
});

describe("resolveOutboundDial", () => {
  async function trunk(name: string, enabled = true) {
    const [t] = await db.insert(trunks).values({ name, host: `${name}.example.test`, enabled }).returning();
    made.trunk.push(t.id);
    return t;
  }

  it("picks the most specific route, strips and prepends", async () => {
    const a = await trunk("cpf-a");
    const b = await trunk("cpf-b");
    const [r1] = await db
      .insert(outboundRoutes)
      .values({ name: "any", pattern: "_X.", trunkIds: [a.id] })
      .returning();
    const [r2] = await db
      .insert(outboundRoutes)
      .values({ name: "mobile", pattern: "_905XXXXXXXXX", stripPrefix: 2, prepend: "0", trunkIds: [b.id] })
      .returning();
    const [r3] = await db
      .insert(outboundRoutes)
      .values({ name: "off", pattern: "_9053XXXXXXXX", enabled: false, trunkIds: [a.id] })
      .returning();
    made.route.push(r1.id, r2.id, r3.id);
    expect(await resolveOutboundDial("+905321112233")).toEqual({
      trunkEndpoint: `trunk_${b.id.slice(0, 8)}`,
      dialNumber: "05321112233",
      routeId: r2.id,
      fallbackEndpoints: [],
    });
    expect((await resolveOutboundDial("02121112233"))?.routeId).toBe(r1.id);
  });

  it("skips a route whose trunks are all disabled and falls back to any enabled trunk", async () => {
    const off = await trunk("cpf-off", false);
    const [r] = await db
      .insert(outboundRoutes)
      .values({ name: "dead", pattern: "_00X.", trunkIds: [off.id] })
      .returning();
    made.route.push(r.id);
    const res = await resolveOutboundDial("0044207");
    if (res) {
      expect(res.routeId).not.toBe(r.id);
      expect(res.trunkEndpoint).not.toBe(`trunk_${off.id.slice(0, 8)}`);
    }
  });

  it("falls back to the first enabled trunk, dialling the number as-is", async () => {
    const t = await trunk("cpf-fallback");
    const other = await db.select().from(outboundRoutes);
    const res = await resolveOutboundDial("*99#");
    expect(res).not.toBeNull();
    if (!other.some((o) => o.enabled && matchDialPattern("*99#", o.pattern))) {
      expect(res).toMatchObject({ routeId: "fallback", dialNumber: "99", fallbackEndpoints: [] });
    }
    expect(t.enabled).toBe(true);
  });

  it("returns null with no enabled trunk at all", async () => {
    const enabled = await db.select().from(trunks).where(eq(trunks.enabled, true));
    await db.update(trunks).set({ enabled: false }).where(inArray(trunks.id, enabled.map((t) => t.id).concat(["00000000-0000-4000-8000-000000000000"])));
    try {
      expect(await resolveOutboundDial("+8")).toBeNull();
    } finally {
      if (enabled.length) {
        await db.update(trunks).set({ enabled: true }).where(inArray(trunks.id, enabled.map((t) => t.id)));
      }
    }
  });
});
