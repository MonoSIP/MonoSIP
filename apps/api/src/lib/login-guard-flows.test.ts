import { afterEach, describe, expect, it, vi } from "vitest";
import { clearLoginFailures, isIpBanned, listMemoryBans, recordLoginFailure } from "./login-guard.js";

const IPS = ["198.51.100.1", "198.51.100.2", "198.51.100.3", "198.51.100.4"];

afterEach(() => {
  for (const ip of IPS) clearLoginFailures(ip);
  vi.useRealTimers();
});

describe("login flood guard", () => {
  it("bans at the threshold and keeps the ban until the window passes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const ip = IPS[0]!;
    for (let i = 1; i < 3; i++) {
      expect(recordLoginFailure(ip, { maxRetry: 3, banMinutes: 1 })).toEqual({ banned: false, count: i });
      expect(isIpBanned(ip, 3)).toBe(false);
    }
    expect(recordLoginFailure(ip, { maxRetry: 3, banMinutes: 1 })).toEqual({ banned: true, count: 3 });
    expect(isIpBanned(ip, 3)).toBe(true);
    vi.setSystemTime(59_000);
    expect(isIpBanned(ip, 3)).toBe(true);
    // Past `until`: the record expires and the counter starts again from zero.
    vi.setSystemTime(60_001);
    expect(isIpBanned(ip, 3)).toBe(false);
    expect(recordLoginFailure(ip, { maxRetry: 3, banMinutes: 1 }).count).toBe(1);
  });

  it("pre-threshold failures survive the per-attempt ban check (counter does not reset)", () => {
    const ip = IPS[1]!;
    for (let i = 0; i < 7; i++) {
      expect(isIpBanned(ip)).toBe(false);
      recordLoginFailure(ip);
    }
    expect(isIpBanned(ip)).toBe(false);
    expect(recordLoginFailure(ip)).toEqual({ banned: true, count: 8 });
    expect(isIpBanned(ip)).toBe(true);
  });

  it("each failure extends the window; banMinutes 0 falls back to 15 min", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const ip = IPS[2]!;
    recordLoginFailure(ip, { maxRetry: 2, banMinutes: 0 });
    vi.setSystemTime(10 * 60_000);
    recordLoginFailure(ip, { maxRetry: 2, banMinutes: 0 });
    vi.setSystemTime(24 * 60_000);
    expect(isIpBanned(ip, 2)).toBe(true);
    vi.setSystemTime(25 * 60_000 + 1);
    expect(isIpBanned(ip, 2)).toBe(false);
  });

  it("a successful login clears the counter", () => {
    const ip = IPS[3]!;
    recordLoginFailure(ip, { maxRetry: 2 });
    clearLoginFailures(ip);
    expect(recordLoginFailure(ip, { maxRetry: 2 })).toEqual({ banned: false, count: 1 });
  });

  it("lists only addresses that are over the threshold and not expired", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    recordLoginFailure(IPS[0]!, { maxRetry: 2, banMinutes: 1 });
    recordLoginFailure(IPS[0]!, { maxRetry: 2, banMinutes: 1 });
    recordLoginFailure(IPS[1]!, { maxRetry: 2, banMinutes: 10 });
    recordLoginFailure(IPS[1]!, { maxRetry: 2, banMinutes: 10 });
    recordLoginFailure(IPS[2]!, { maxRetry: 2, banMinutes: 10 });
    expect(listMemoryBans(2).map((b) => b.ip).sort()).toEqual([IPS[0], IPS[1]]);
    expect(listMemoryBans(2).find((b) => b.ip === IPS[1])).toEqual({
      ip: IPS[1],
      count: 2,
      until: 1_000 + 10 * 60_000,
    });
    vi.setSystemTime(1_000 + 60_001);
    expect(listMemoryBans(2).map((b) => b.ip)).toEqual([IPS[1]]);
    // Default threshold is 8.
    expect(listMemoryBans()).toEqual([]);
  });
});
