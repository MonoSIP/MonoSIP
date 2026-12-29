import { SettingsSchema } from "@monosip/shared";
import { inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { db } from "../db/client.js";
import { extensions, outboundRoutes, trunks } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { checkExtensionOutbound, resolveOutboundDial } from "./call-policy.js";
import { encrypt } from "./crypto.js";

const made = { ext: [] as string[], trunk: [] as string[], route: [] as string[] };

afterEach(async () => {
  if (made.route.length) await db.delete(outboundRoutes).where(inArray(outboundRoutes.id, made.route));
  if (made.trunk.length) await db.delete(trunks).where(inArray(trunks.id, made.trunk));
  if (made.ext.length) await db.delete(extensions).where(inArray(extensions.id, made.ext));
  made.ext = [];
  made.trunk = [];
  made.route = [];
});

afterAll(async () => {
  await closeDb();
});

describe("checkExtensionOutbound", () => {
  it("falls back to 60/hour when maxOutboundPerHour is unset", async () => {
    const [e] = await db
      .insert(extensions)
      .values({ number: "7391", name: "cov", sipSecretEnc: encrypt("x"), callPermissions: { mobile: true } })
      .returning();
    made.ext.push(e!.id);
    const s = SettingsSchema.parse({ dailySpendLimitMinutes: 10_000_000, monthlySpendLimitMinutes: 10_000_000 });
    const settings = { ...s, maxOutboundPerHour: undefined } as unknown as typeof s;
    expect(await checkExtensionOutbound("7391", "05321234567", settings)).toEqual({ ok: true });
  });
});

describe("resolveOutboundDial", () => {
  it("treats a JSON-null trunk list as empty and dials digit-less input as typed", async () => {
    const [t] = await db.insert(trunks).values({ name: "cov-t", host: "cov.example.test", enabled: true }).returning();
    made.trunk.push(t!.id);
    const [nullRoute] = await db
      .insert(outboundRoutes)
      .values({ name: "cov null", pattern: "_!", trunkIds: sql`'null'::jsonb` })
      .returning();
    made.route.push(nullRoute!.id);
    const [r] = await db
      .insert(outboundRoutes)
      .values({ name: "cov any", pattern: "_.", prepend: "", trunkIds: [t!.id] })
      .returning();
    made.route.push(r!.id);

    // "_!" matches zero digits, but its JSON-null trunk list gives no endpoints;
    // "_." needs ≥1 digit so it does not match "s": falls back to the first enabled trunk, dialled as typed.
    const hit = await resolveOutboundDial("s");
    expect(hit?.routeId).toBe("fallback");
    expect(hit?.dialNumber).toBe("s");

    const viaRoute = await resolveOutboundDial("5551");
    expect(viaRoute).toMatchObject({ routeId: r!.id, dialNumber: "5551", trunkEndpoint: `trunk_${t!.id.slice(0, 8)}` });
  });

  it("dials digit-less input as typed on a matching route", async () => {
    const [t] = await db.insert(trunks).values({ name: "cov-t2", host: "cov2.example.test", enabled: true }).returning();
    made.trunk.push(t!.id);
    const [r] = await db
      .insert(outboundRoutes)
      .values({ name: "cov star", pattern: "_!", trunkIds: [t!.id] })
      .returning();
    made.route.push(r!.id);
    const hit = await resolveOutboundDial("s");
    expect(hit).toMatchObject({ routeId: r!.id, dialNumber: "s" });
  });
});
