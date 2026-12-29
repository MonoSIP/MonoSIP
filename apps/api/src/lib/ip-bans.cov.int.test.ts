import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../db/client.js";
import { ipBans } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { deactivateIpBan, isIpActivelyBanned, listActiveIpBans, upsertIpBan } from "./ip-bans.js";

// reset-bans.ts wipes ip_bans before every test.
afterAll(async () => {
  await closeDb();
});

const IP = "198.51.100.77";
const row = async (id: string) => (await db.select().from(ipBans).where(eq(ipBans.id, id)))[0]!;

describe("ip-bans", () => {
  it("inserts a new ban with defaults", async () => {
    const { id } = await upsertIpBan({ ip: IP, source: "login" });
    const r = await row(id);
    expect(r).toMatchObject({ ip: IP, source: "login", reason: null, expiresAt: null, active: true });
    expect(await isIpActivelyBanned(IP)).toBe(true);
    expect(await isIpActivelyBanned("198.51.100.78")).toBe(false);
  });

  it("updates the existing active ban, keeping reason/expiry unless given", async () => {
    const exp = new Date(Date.now() + 3600_000);
    const { id } = await upsertIpBan({ ip: IP, source: "login", reason: "flood", expiresAt: exp });
    const again = await upsertIpBan({ ip: IP, source: "sip-guard" });
    expect(again.id).toBe(id);
    let r = await row(id);
    expect(r.source).toBe("sip-guard");
    expect(r.reason).toBe("flood");
    expect(r.expiresAt?.getTime()).toBe(exp.getTime());

    await upsertIpBan({ ip: IP, source: "manual", reason: "admin", expiresAt: null });
    r = await row(id);
    expect(r).toMatchObject({ source: "manual", reason: "admin", expiresAt: null, active: true });
    expect((await db.select().from(ipBans).where(eq(ipBans.ip, IP))).length).toBe(1);
  });

  it("expired bans do not count and are not listed", async () => {
    await upsertIpBan({ ip: IP, source: "fail2ban", expiresAt: new Date(Date.now() - 1000) });
    expect(await isIpActivelyBanned(IP)).toBe(false);
    expect(await listActiveIpBans()).toEqual([]);
    const live = await upsertIpBan({ ip: "198.51.100.79", source: "manual", expiresAt: new Date(Date.now() + 60_000) });
    expect((await listActiveIpBans(10)).map((r) => r.id)).toEqual([live.id]);
  });

  it("deactivates a ban and reports unknown ids", async () => {
    const { id } = await upsertIpBan({ ip: IP, source: "manual" });
    expect(await deactivateIpBan(id)).toBe(true);
    expect(await isIpActivelyBanned(IP)).toBe(false);
    expect(await deactivateIpBan("00000000-0000-0000-0000-000000000000")).toBe(false);
  });
});
