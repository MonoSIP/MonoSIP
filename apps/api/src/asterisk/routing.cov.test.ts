import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fallback branches of routing.ts: non-digit extension numbers, empty numbers in
 * blacklist matching, schedule destinations with no closed type, flows with no
 * draft, unknown extension uuids and a weekday Intl did not report.
 * Each awaited select hands back the next queued result set.
 */

const q = vi.hoisted(() => ({ results: [] as unknown[][] }));

vi.mock("../db/client.js", () => {
  const select = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      limit: () => chain,
      then: (res: (v: unknown[]) => void) => Promise.resolve(q.results.shift() ?? []).then(res),
    };
    return chain;
  };
  return { db: { select }, pool: {} };
});

vi.mock("../lib/system-time.js", () => ({ systemTimezone: () => "UTC" }));

import {
  blacklistNumberCandidates,
  destForScheduleStatus,
  evaluateScheduleStatus,
  loadPublishedFlow,
  matchBlacklistPattern,
  resolveDestination,
  resolveExtensionNumber,
} from "./routing.js";

const SCHED_ID = "0b6f3a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const EXT_UUID = "11111111-2222-4333-8444-555555555555";

beforeEach(() => {
  q.results = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveExtensionNumber", () => {
  it("matches a non-digit number by number, else null", () => {
    const exts = [{ id: "id-a", number: "sales" }];
    expect(resolveExtensionNumber("sales", exts)).toBe("sales");
    expect(resolveExtensionNumber("nobody", exts)).toBeNull();
  });
});

describe("blacklist with no digits in the number", () => {
  it("has no candidates and never matches", () => {
    expect(blacklistNumberCandidates("anonymous")).toEqual([]);
    expect(blacklistNumberCandidates("00")).toEqual([]);
    expect(matchBlacklistPattern("anonymous", "123")).toBe(false);
  });
});

describe("destForScheduleStatus without a closed type", () => {
  const sched = {
    openDestType: "extension",
    openDestId: "101",
    lunchDestType: null,
    lunchDestId: null,
    holidayDestType: null,
    holidayDestId: null,
    closedDestType: null,
    closedDestId: "flow-1",
  } as never;

  it.each(["lunch", "holiday"] as const)("%s falls back to the closed flow", (status) => {
    expect(destForScheduleStatus(sched, status)).toEqual({ destType: "flow", destId: "flow-1" });
  });
});

describe("loadPublishedFlow", () => {
  it("an unpublished flow without a draft is null", async () => {
    q.results = [[{ id: SCHED_ID, name: "X", publishedVersionId: null, draftJson: null }]];
    await expect(loadPublishedFlow(SCHED_ID)).resolves.toBeNull();
  });
});

describe("resolveDestination to an unknown extension uuid", () => {
  it("does not resolve to an extension", async () => {
    // by number: none; by id: none
    q.results = [[], []];
    const r = await resolveDestination({ destType: "extension", destId: EXT_UUID });
    expect(r.kind).not.toBe("extension");
    expect(q.results).toEqual([]);
  });
});

describe("evaluateScheduleStatus weekday fallback", () => {
  const sched = [{ id: SCHED_ID, overrideMode: null, overrideUntil: null }];
  const mondayAllDay = [{ dayOfWeek: 1, startTime: "00:00", endTime: "23:59", status: "open" }];
  // Sunday 2026-12-27 10:00 UTC: a real weekday would be 0, so only the fallback hits Monday
  const at = new Date("2026-12-27T10:00:00Z");

  function partsWithout(weekday: string | null) {
    const orig = Intl.DateTimeFormat.prototype.formatToParts;
    vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockImplementation(function (
      this: Intl.DateTimeFormat,
      d?: Date | number,
    ) {
      const parts = orig.call(this, d).filter((p) => p.type !== "weekday");
      return weekday === null ? parts : [...parts, { type: "weekday", value: weekday }];
    });
  }

  it("a missing weekday counts as Monday", async () => {
    partsWithout(null);
    q.results = [sched, [], mondayAllDay];
    await expect(evaluateScheduleStatus(SCHED_ID, at)).resolves.toBe("open");
  });

  it("an unknown weekday name counts as Monday", async () => {
    partsWithout("Xyz");
    q.results = [sched, [], mondayAllDay];
    await expect(evaluateScheduleStatus(SCHED_ID, at)).resolves.toBe("open");
  });

  it("the real weekday (Sunday) is closed for a Monday-only schedule", async () => {
    q.results = [sched, [], mondayAllDay];
    await expect(evaluateScheduleStatus(SCHED_ID, at)).resolves.toBe("closed");
  });
});
