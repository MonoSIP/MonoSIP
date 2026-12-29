import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  blacklist,
  extensionForwarding,
  extensions,
  flowVersions,
  flows,
  holidays,
  inboundRoutes,
  queues,
  ringGroups,
  scheduleRanges,
  schedules,
  webWidgets,
} from "../db/schema.js";
import { encrypt } from "../lib/crypto.js";
import { applyTimezone } from "../lib/system-time.js";
import { closeDb } from "../test/helpers.js";
import {
  evaluateScheduleStatus,
  destForScheduleStatus,
  forwardingOnStatus,
  isBlacklisted,
  loadPublishedFlow,
  resolveDestination,
  resolveExtensionDial,
  resolveInbound,
  resolveScheduleDestination,
} from "./routing.js";

/**
 * Inbound call routing against real tables: DID → route → destination type,
 * schedules (time conditions, holidays, overrides), blacklist, and the
 * extension forwarding / boss–secretary resolution.
 */

const FLOW_JSON = (label: string) => ({ nodes: [{ id: label, type: "start", data: {} }], edges: [] });

const ids = {
  ext: [] as string[],
  queue: [] as string[],
  rg: [] as string[],
  sched: [] as string[],
  flow: [] as string[],
  widget: [] as string[],
};

async function ext(number: string, extra: Partial<typeof extensions.$inferInsert> = {}) {
  const [row] = await db
    .insert(extensions)
    .values({ number, name: `Ext ${number}`, sipSecretEnc: encrypt("pw"), ...extra })
    .returning();
  ids.ext.push(row.id);
  return row;
}

async function flow(name: string, opts: { published?: boolean; draft?: unknown } = {}) {
  const [row] = await db
    .insert(flows)
    .values({ name, draftJson: (opts.draft ?? FLOW_JSON(`${name}-draft`)) as object })
    .returning();
  ids.flow.push(row.id);
  if (opts.published) {
    const [v] = await db
      .insert(flowVersions)
      .values({ flowId: row.id, version: 1, json: FLOW_JSON(`${name}-pub`) })
      .returning();
    await db.update(flows).set({ publishedVersionId: v.id }).where(inArray(flows.id, [row.id]));
  }
  return row;
}

async function schedule(values: Partial<typeof schedules.$inferInsert> = {}) {
  const [row] = await db.insert(schedules).values({ name: "s", ...values }).returning();
  ids.sched.push(row.id);
  return row;
}

async function clearRoutingTables() {
  await db.delete(inboundRoutes);
  await db.delete(blacklist);
  await db.delete(holidays);
  await db.delete(webWidgets);
  await db.delete(flowVersions);
  await db.delete(flows);
}

beforeAll(async () => {
  // Schedules evaluate in the PBX zone; pin it so the dates below are exact.
  applyTimezone("UTC");
  await clearRoutingTables();
});

beforeEach(async () => {
  await db.delete(inboundRoutes);
  await db.delete(blacklist);
  await db.delete(holidays);
});

afterAll(async () => {
  await clearRoutingTables();
  if (ids.ext.length) {
    await db.delete(extensionForwarding).where(inArray(extensionForwarding.extensionId, ids.ext));
    await db.delete(extensions).where(inArray(extensions.id, ids.ext));
  }
  if (ids.queue.length) await db.delete(queues).where(inArray(queues.id, ids.queue));
  if (ids.rg.length) await db.delete(ringGroups).where(inArray(ringGroups.id, ids.rg));
  if (ids.sched.length) await db.delete(schedules).where(inArray(schedules.id, ids.sched));
  await closeDb();
});

// 2026-12-28 is a Monday (dow 1); 2026-12-27 a Sunday.
const MON = (hhmm: string) => new Date(`2026-12-28T${hhmm}:00Z`);
const TUE = (hhmm: string) => new Date(`2026-12-29T${hhmm}:00Z`);

describe("isBlacklisted", () => {
  it("honours direction and 'both'", async () => {
    await db.insert(blacklist).values([
      { pattern: "05551112233", direction: "inbound" },
      { pattern: "0900*", direction: "outbound" },
      { pattern: "9055599*", direction: "both" },
    ]);
    expect(await isBlacklisted("05551112233", "inbound")).toBe(true);
    expect(await isBlacklisted("05551112233", "outbound")).toBe(false);
    expect(await isBlacklisted("09001234", "outbound")).toBe(true);
    expect(await isBlacklisted("09001234", "inbound")).toBe(false);
    // TR national form matches an E.164 pattern on either direction.
    expect(await isBlacklisted("05559912345", "inbound")).toBe(true);
    expect(await isBlacklisted("05559912345", "outbound")).toBe(true);
    expect(await isBlacklisted("02121234567", "inbound")).toBe(false);
  });
});

describe("evaluateScheduleStatus", () => {
  it("returns closed for unknown and non-uuid schedule ids", async () => {
    expect(await evaluateScheduleStatus("00000000-0000-4000-8000-000000000000")).toBe("closed");
    // Used to throw "invalid input syntax for type uuid" and fail the call.
    expect(await evaluateScheduleStatus("not-a-uuid")).toBe("closed");
  });

  it("applies open/closed overrides until they expire", async () => {
    const future = new Date(Date.now() + 3600_000);
    const past = new Date("2026-12-01T00:00:00Z");
    const openForever = await schedule({ overrideMode: "open" });
    const openUntil = await schedule({ overrideMode: "open", overrideUntil: future });
    const closedForever = await schedule({ overrideMode: "closed" });
    const closedExpired = await schedule({ overrideMode: "closed", overrideUntil: past });
    await db
      .insert(scheduleRanges)
      .values({ scheduleId: closedExpired.id, dayOfWeek: 1, startTime: "00:00", endTime: "23:59" });
    expect(await evaluateScheduleStatus(openForever.id)).toBe("open");
    expect(await evaluateScheduleStatus(openUntil.id)).toBe("open");
    expect(await evaluateScheduleStatus(closedForever.id)).toBe("closed");
    // Expired override falls back to the weekly ranges.
    expect(await evaluateScheduleStatus(closedExpired.id, MON("10:00"))).toBe("open");
    const openExpired = await schedule({ overrideMode: "open", overrideUntil: past });
    expect(await evaluateScheduleStatus(openExpired.id, MON("10:00"))).toBe("closed");
  });

  it("evaluates weekly open and lunch ranges", async () => {
    const s = await schedule();
    await db.insert(scheduleRanges).values([
      { scheduleId: s.id, dayOfWeek: 1, startTime: "09:00", endTime: "12:00" },
      { scheduleId: s.id, dayOfWeek: 1, startTime: "12:00", endTime: "13:00", status: "lunch" },
      { scheduleId: s.id, dayOfWeek: 1, startTime: "13:00", endTime: "18:00" },
    ]);
    expect(await evaluateScheduleStatus(s.id, MON("08:59"))).toBe("closed");
    expect(await evaluateScheduleStatus(s.id, MON("09:00"))).toBe("open");
    expect(await evaluateScheduleStatus(s.id, MON("12:30"))).toBe("lunch");
    expect(await evaluateScheduleStatus(s.id, MON("17:59"))).toBe("open");
    expect(await evaluateScheduleStatus(s.id, MON("18:00"))).toBe("closed");
    expect(await evaluateScheduleStatus(s.id, TUE("10:00"))).toBe("closed");
  });

  it("keeps a range that ends at midnight or runs overnight open", async () => {
    const s = await schedule();
    await db.insert(scheduleRanges).values([
      { scheduleId: s.id, dayOfWeek: 1, startTime: "18:00", endTime: "00:00" },
      { scheduleId: s.id, dayOfWeek: 2, startTime: "22:00", endTime: "06:00" },
    ]);
    expect(await evaluateScheduleStatus(s.id, MON("23:30"))).toBe("open");
    expect(await evaluateScheduleStatus(s.id, MON("17:00"))).toBe("closed");
    expect(await evaluateScheduleStatus(s.id, TUE("23:00"))).toBe("open");
    // Wednesday 05:00 is still inside Tuesday's 22:00–06:00 shift.
    expect(await evaluateScheduleStatus(s.id, new Date("2026-12-30T05:00:00Z"))).toBe("open");
    expect(await evaluateScheduleStatus(s.id, new Date("2026-12-30T06:00:00Z"))).toBe("closed");
    // Monday's 18:00–00:00 must not leak into Tuesday morning.
    expect(await evaluateScheduleStatus(s.id, TUE("01:00"))).toBe("closed");
  });

  it("treats holidays (global or per schedule) and half days", async () => {
    const s = await schedule();
    const other = await schedule();
    await db.insert(scheduleRanges).values([
      { scheduleId: s.id, dayOfWeek: 1, startTime: "09:00", endTime: "18:00" },
      { scheduleId: s.id, dayOfWeek: 2, startTime: "09:00", endTime: "18:00" },
    ]);
    await db.insert(holidays).values([
      { date: "2026-12-28", name: "global" },
      { date: "2026-12-29", name: "half", halfDay: true, scheduleId: s.id },
      { date: "2026-12-29", name: "other schedule", scheduleId: other.id },
    ]);
    expect(await evaluateScheduleStatus(s.id, MON("10:00"))).toBe("holiday");
    expect(await evaluateScheduleStatus(s.id, TUE("10:00"))).toBe("open");
    expect(await evaluateScheduleStatus(s.id, TUE("13:00"))).toBe("holiday");
    // Half-day morning keeps normal hours: 03:00 is closed, not open.
    expect(await evaluateScheduleStatus(s.id, TUE("03:00"))).toBe("closed");
  });
});

describe("loadPublishedFlow", () => {
  it("loads the published version, the draft, or nothing", async () => {
    const pub = await flow("Published", { published: true });
    const draft = await flow("Draft only");
    expect(await loadPublishedFlow(pub.id)).toEqual(FLOW_JSON("Published-pub"));
    expect(await loadPublishedFlow(draft.id)).toEqual(FLOW_JSON("Draft only-draft"));
    expect(await loadPublishedFlow("00000000-0000-4000-8000-000000000000")).toBeNull();
    expect(await loadPublishedFlow("05321112233")).toBeNull();
  });

  it("falls back to the draft when the published version row is gone", async () => {
    const f = await flow("Dangling");
    await db
      .update(flows)
      .set({ publishedVersionId: "00000000-0000-4000-8000-0000000000ff" })
      .where(inArray(flows.id, [f.id]));
    expect(await loadPublishedFlow(f.id)).toEqual(FLOW_JSON("Dangling-draft"));
  });

  it("prefers the flow named Main IVR when no id is given", async () => {
    await flow("Main IVR", { published: true });
    expect(await loadPublishedFlow()).toEqual(FLOW_JSON("Main IVR-pub"));
    expect(await loadPublishedFlow(null)).toEqual(FLOW_JSON("Main IVR-pub"));
  });
});

describe("resolveDestination", () => {
  let e1: typeof extensions.$inferSelect;
  let q1: typeof queues.$inferSelect;
  let rg1: typeof ringGroups.$inferSelect;
  let f1: typeof flows.$inferSelect;

  beforeAll(async () => {
    e1 = await ext("8801");
    const [q] = await db.insert(queues).values({ name: "Q", number: "8850" }).returning();
    q1 = q;
    ids.queue.push(q.id);
    const [rg] = await db.insert(ringGroups).values({ name: "RG", number: "8860" }).returning();
    rg1 = rg;
    ids.rg.push(rg.id);
    f1 = await flow("Dest flow", { published: true });
  });

  it("maps hangup-like types to a hangup", async () => {
    for (const t of ["hangup", "busy", "announce_hangup", "park"]) {
      expect(await resolveDestination({ destType: t, destId: null })).toEqual({
        kind: "hangup",
        reason: t,
      });
    }
  });

  it("resolves external numbers trimmed", async () => {
    expect(await resolveDestination({ destType: "external", destId: " 05321112233 " })).toEqual({
      kind: "external",
      number: "05321112233",
    });
  });

  it("resolves flows by id and reports a missing flow", async () => {
    expect(await resolveDestination({ destType: "flow", destId: f1.id })).toEqual({
      kind: "flow",
      flow: FLOW_JSON("Dest flow-pub"),
    });
    expect(
      await resolveDestination({ destType: "flow", destId: "00000000-0000-4000-8000-000000000000" }),
    ).toEqual({ kind: "hangup", reason: "no-flow" });
  });

  it("resolves extensions by number or uuid, and an unknown number without throwing", async () => {
    expect(await resolveDestination({ destType: "extension", destId: "8801" })).toEqual({
      kind: "extension",
      number: "8801",
    });
    expect(await resolveDestination({ destType: "extension", destId: e1.id })).toEqual({
      kind: "extension",
      number: "8801",
    });
    // Unknown number: used to hit the uuid column and throw.
    expect(await resolveDestination({ destType: "extension", destId: "8899" })).toEqual({
      kind: "hangup",
      reason: "unresolved",
    });
  });

  it("resolves queues by number or uuid, and an unknown number without throwing", async () => {
    expect(await resolveDestination({ destType: "queue", destId: "8850" })).toEqual({
      kind: "queue",
      number: "8850",
    });
    expect(await resolveDestination({ destType: "queue", destId: q1.id })).toEqual({
      kind: "queue",
      number: "8850",
    });
    expect(await resolveDestination({ destType: "queue", destId: "8859" })).toEqual({
      kind: "hangup",
      reason: "unresolved",
    });
  });

  it("resolves ring groups under both type spellings", async () => {
    expect(await resolveDestination({ destType: "ring_group", destId: "8860" })).toEqual({
      kind: "ring_group",
      number: "8860",
    });
    expect(await resolveDestination({ destType: "ringgroup", destId: rg1.id })).toEqual({
      kind: "ring_group",
      number: "8860",
    });
    expect(await resolveDestination({ destType: "ring_group", destId: "8869" })).toEqual({
      kind: "hangup",
      reason: "unresolved",
    });
  });

  it("resolves a voicemail uuid to the extension number the dialplan needs", async () => {
    // Redirect target is *<number>; a uuid produced *<uuid> and the call died.
    expect(await resolveDestination({ destType: "voicemail", destId: e1.id })).toEqual({
      kind: "voicemail",
      extension: "8801",
    });
    expect(await resolveDestination({ destType: "voicemail", destId: "8801" })).toEqual({
      kind: "voicemail",
      extension: "8801",
    });
    expect(await resolveDestination({ destType: "voicemail", destId: "7777" })).toEqual({
      kind: "voicemail",
      extension: "7777",
    });
  });

  it("defaults an empty type to flow and falls back to the main flow", async () => {
    expect(await resolveDestination({ destType: "", destId: f1.id })).toEqual({
      kind: "flow",
      flow: FLOW_JSON("Dest flow-pub"),
    });
    // Unknown type with a flow id still plays that flow.
    expect(await resolveDestination({ destType: "weird", destId: f1.id })).toEqual({
      kind: "flow",
      flow: FLOW_JSON("Dest flow-pub"),
    });
    expect(
      await resolveDestination({ destType: "weird", destId: "00000000-0000-4000-8000-000000000000" }),
    ).toEqual({ kind: "hangup", reason: "unresolved" });
  });

  it("follows a schedule destination by its current status", async () => {
    const s = await schedule({
      overrideMode: "open",
      openDestType: "extension",
      openDestId: "8801",
    });
    expect(await resolveDestination({ destType: "schedule", destId: s.id })).toEqual({
      kind: "extension",
      number: "8801",
    });
  });
});

describe("resolveScheduleDestination", () => {
  it("hangs up for unknown and non-uuid schedules", async () => {
    expect(await resolveScheduleDestination("00000000-0000-4000-8000-000000000000")).toEqual({
      kind: "hangup",
      reason: "no-schedule",
    });
    expect(await resolveScheduleDestination("123")).toEqual({ kind: "hangup", reason: "no-schedule" });
  });

  it("uses the closed destination and its paired lunch/holiday ids", async () => {
    const closed = await schedule({
      overrideMode: "closed",
      closedDestType: "external",
      closedDestId: "02120000000",
    });
    expect(await resolveScheduleDestination(closed.id)).toEqual({
      kind: "external",
      number: "02120000000",
    });
  });

  it("plays the main flow when the chosen destination is another schedule", async () => {
    const s = await schedule({ overrideMode: "open", openDestType: "schedule", openDestId: "x" });
    const main = await loadPublishedFlow();
    expect(await resolveScheduleDestination(s.id)).toEqual({ kind: "flow", flow: main });
  });

  it("reports schedule-empty when there is no main flow either", async () => {
    const s = await schedule({ overrideMode: "open", openDestType: "schedule", openDestId: "x" });
    const saved = await db.select().from(flows);
    await db.delete(flowVersions);
    await db.delete(flows);
    try {
      expect(await resolveScheduleDestination(s.id)).toEqual({
        kind: "hangup",
        reason: "schedule-empty",
      });
    } finally {
      if (saved.length) {
        await db.insert(flows).values(saved.map((f) => ({ ...f, publishedVersionId: null })));
      }
    }
  });
});

describe("resolveInbound", () => {
  beforeAll(async () => {
    await ext("8811");
    await ext("8812");
    await ext("8813");
    await ext("8814");
  });

  it("hangs up a blacklisted caller", async () => {
    await db.insert(blacklist).values({ pattern: "05550000001", direction: "inbound" });
    expect(await resolveInbound("2120000000", "05550000001")).toEqual({
      kind: "hangup",
      reason: "blacklist",
    });
  });

  it("routes an enabled web widget DID, ignoring a disabled one", async () => {
    await db.insert(webWidgets).values([
      { publicKey: "rt-w1", name: "w", number: "990001", destType: "extension", destId: "8811" },
      {
        publicKey: "rt-w2",
        name: "w2",
        number: "990002",
        destType: "extension",
        destId: "8812",
        enabled: false,
      },
    ]);
    await db.insert(inboundRoutes).values({ did: "default", destType: "extension", destId: "8813" });
    expect(await resolveInbound("990001", "web")).toEqual({ kind: "extension", number: "8811" });
    expect(await resolveInbound("990002", "web")).toEqual({ kind: "extension", number: "8813" });
  });

  it("prefers the DID route matching the caller pattern, then the default", async () => {
    await db.insert(inboundRoutes).values([
      { did: "2121111111", callerPattern: "0532*", priority: 10, destType: "extension", destId: "8811" },
      { did: "default", priority: 50, destType: "extension", destId: "8813" },
    ]);
    expect(await resolveInbound("2121111111", "05321234567")).toEqual({
      kind: "extension",
      number: "8811",
    });
    // A caller outside the VIP pattern used to land on the VIP route anyway.
    expect(await resolveInbound("2121111111", "05441234567")).toEqual({
      kind: "extension",
      number: "8813",
    });
  });

  it("uses a DID route with a non-matching pattern when there is nothing else", async () => {
    await db.insert(inboundRoutes).values({
      did: "2122222222",
      callerPattern: "0532*",
      destType: "extension",
      destId: "8812",
    });
    expect(await resolveInbound("2122222222", "05441234567")).toEqual({
      kind: "extension",
      number: "8812",
    });
  });

  it("matches a DID with or without the leading +", async () => {
    await db.insert(inboundRoutes).values([
      { did: "902123333333", priority: 10, destType: "extension", destId: "8811" },
      { did: "+902124444444", priority: 10, destType: "extension", destId: "8812" },
      { did: "default", priority: 90, destType: "extension", destId: "8813" },
    ]);
    expect(await resolveInbound("+902123333333", "1")).toEqual({ kind: "extension", number: "8811" });
    expect(await resolveInbound("902124444444", "1")).toEqual({ kind: "extension", number: "8812" });
  });

  it("treats a _X. route as a catch-all and honours patterns on catch-alls", async () => {
    await db.insert(inboundRoutes).values([
      { did: "_X.", callerPattern: "0212*", priority: 5, destType: "extension", destId: "8812" },
      { did: "_X.", priority: 20, destType: "extension", destId: "8814" },
      { did: "9999999", priority: 1, destType: "extension", destId: "8811" },
    ]);
    expect(await resolveInbound("2125555555", "02125550000")).toEqual({
      kind: "extension",
      number: "8812",
    });
    expect(await resolveInbound("2125555555", "05325550000")).toEqual({
      kind: "extension",
      number: "8814",
    });
  });

  it("falls back to the lowest-priority route, or the main flow with no routes", async () => {
    await db.insert(inboundRoutes).values([
      { did: "111", priority: 30, destType: "extension", destId: "8812" },
      { did: "222", priority: 3, destType: "extension", destId: "8811" },
    ]);
    expect(await resolveInbound("333", "1")).toEqual({ kind: "extension", number: "8811" });
    await db.delete(inboundRoutes);
    const main = await loadPublishedFlow();
    expect(await resolveInbound("333", "1")).toEqual(
      main ? { kind: "flow", flow: main } : { kind: "hangup", reason: "no-route" },
    );
  });

  it("reports no-route when there is neither a route nor any flow", async () => {
    const saved = await db.select().from(flows);
    await db.delete(flowVersions);
    await db.delete(flows);
    try {
      expect(await resolveInbound("333", "1")).toEqual({ kind: "hangup", reason: "no-route" });
    } finally {
      if (saved.length) {
        await db.insert(flows).values(saved.map((f) => ({ ...f, publishedVersionId: null })));
      }
    }
  });

  it("matches plain-substring and wildcard caller patterns", async () => {
    await db.insert(inboundRoutes).values([
      { did: "500", callerPattern: "*", priority: 50, destType: "extension", destId: "8814" },
      { did: "500", callerPattern: "  ", priority: 40, destType: "extension", destId: "8814" },
      { did: "500", callerPattern: "1112", priority: 10, destType: "extension", destId: "8811" },
      { did: "500", callerPattern: "+90 53*", priority: 20, destType: "extension", destId: "8812" },
    ]);
    expect(await resolveInbound("500", "05321112233")).toEqual({ kind: "extension", number: "8811" });
    expect(await resolveInbound("500", "+90 539 000")).toEqual({ kind: "extension", number: "8812" });
    expect(await resolveInbound("500", "0212")).toEqual({ kind: "extension", number: "8814" });
  });
});

describe("resolveExtensionDial / forwardingOnStatus", () => {
  it("dials an unknown number as-is and returns busy for DND", async () => {
    expect(await resolveExtensionDial("8890")).toEqual({ dial: "8890", ringSeconds: 20 });
    await ext("8821", { dnd: true });
    expect(await resolveExtensionDial("8821")).toEqual({ busy: true });
  });

  it("rings a free secretary first and skips one on DND", async () => {
    const boss = await ext("8822");
    await ext("8823", { bossSecretaryOf: boss.id });
    expect(await resolveExtensionDial("8822")).toEqual({
      dial: "8823",
      ringSeconds: 20,
      reason: "boss-secretary",
    });
    const boss2 = await ext("8824");
    await ext("8825", { bossSecretaryOf: boss2.id, dnd: true });
    expect(await resolveExtensionDial("8824")).toEqual({ dial: "8824", ringSeconds: 20 });
  });

  it("applies always-forward to an extension (uuid or number) and to mobile when allowed", async () => {
    const target = await ext("8826");
    const a = await ext("8827");
    await db.insert(extensionForwarding).values({
      extensionId: a.id,
      condition: "always",
      ringSeconds: 15,
      destType: "extension",
      destId: target.id,
    });
    expect(await resolveExtensionDial("8827")).toEqual({ dial: "8826", ringSeconds: 15 });

    const b = await ext("8828", { mobileForwardAllowed: true });
    await db.insert(extensionForwarding).values({
      extensionId: b.id,
      condition: "always",
      ringSeconds: 25,
      destType: "external",
      destId: "05320000000",
    });
    expect(await resolveExtensionDial("8828")).toEqual({
      dial: "05320000000",
      ringSeconds: 25,
      reason: "external-fwd",
    });

    const c = await ext("8829");
    await db.insert(extensionForwarding).values([
      { extensionId: c.id, condition: "always", ringSeconds: 25, destType: "external", destId: "0532" },
      { extensionId: c.id, condition: "noanswer", ringSeconds: 40, destType: "voicemail", destId: null },
    ]);
    // Mobile forward not allowed: rings the extension with the no-answer timer.
    expect(await resolveExtensionDial("8829")).toEqual({ dial: "8829", ringSeconds: 40 });
  });

  it("keeps an always-forward destId that is not a known extension", async () => {
    const d = await ext("8830");
    await db.insert(extensionForwarding).values({
      extensionId: d.id,
      condition: "always",
      ringSeconds: 12,
      destType: "extension",
      destId: "abc",
    });
    expect(await resolveExtensionDial("8830")).toEqual({ dial: "abc", ringSeconds: 12 });
  });

  it("returns the rule for a status, the always fallback, or nothing", async () => {
    expect(await forwardingOnStatus("8891", "busy")).toBeNull();
    const e = await ext("8831");
    expect(await forwardingOnStatus("8831", "busy")).toBeNull();
    await db.insert(extensionForwarding).values([
      { extensionId: e.id, condition: "busy", ringSeconds: 20, destType: "voicemail", destId: null },
      { extensionId: e.id, condition: "always", ringSeconds: 20, destType: "extension", destId: "8801" },
    ]);
    expect(await forwardingOnStatus("8831", "busy")).toEqual({ destType: "voicemail", destId: null });
    expect(await forwardingOnStatus("8831", "noanswer")).toEqual({
      destType: "extension",
      destId: "8801",
    });
  });

  it("never returns an external rule for an extension without mobile forwarding", async () => {
    const e = await ext("8832");
    await db.insert(extensionForwarding).values({
      extensionId: e.id,
      condition: "always",
      ringSeconds: 20,
      destType: "external",
      destId: "05329999999",
    });
    expect(await forwardingOnStatus("8832", "noanswer")).toBeNull();
    const allowed = await ext("8833", { mobileForwardAllowed: true });
    await db.insert(extensionForwarding).values({
      extensionId: allowed.id,
      condition: "noanswer",
      ringSeconds: 20,
      destType: "external",
      destId: "05329999999",
    });
    expect(await forwardingOnStatus("8833", "noanswer")).toEqual({
      destType: "external",
      destId: "05329999999",
    });
  });
});

describe("destForScheduleStatus pairing", () => {
  const base = {
    openDestType: "flow",
    openDestId: "open-id",
    closedDestType: "flow",
    closedDestId: "closed-flow-uuid",
  };

  it("keeps a lunch/holiday type with its own (null) id instead of borrowing closedDestId", () => {
    const s = {
      ...base,
      lunchDestType: "hangup",
      lunchDestId: null,
      holidayDestType: "voicemail",
      holidayDestId: null,
    } as Parameters<typeof destForScheduleStatus>[0];
    expect(destForScheduleStatus(s, "lunch")).toEqual({ destType: "hangup", destId: null });
    expect(destForScheduleStatus(s, "holiday")).toEqual({ destType: "voicemail", destId: null });
  });

  it("does not pair a stale lunch/holiday id with the closed type", () => {
    const s = {
      ...base,
      lunchDestType: null,
      lunchDestId: "stale-queue",
      holidayDestType: null,
      holidayDestId: "stale-ext",
    } as Parameters<typeof destForScheduleStatus>[0];
    expect(destForScheduleStatus(s, "lunch")).toEqual({ destType: "flow", destId: "closed-flow-uuid" });
    expect(destForScheduleStatus(s, "holiday")).toEqual({
      destType: "flow",
      destId: "closed-flow-uuid",
    });
  });
});

describe("blacklist E.164 → national form", () => {
  it("matches a national pattern against an E.164 caller", async () => {
    await db.insert(blacklist).values({ pattern: "0532*", direction: "inbound" });
    expect(await isBlacklisted("+905321112233", "inbound")).toBe(true);
  });
});
