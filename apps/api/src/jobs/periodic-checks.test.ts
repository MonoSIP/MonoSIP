import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ssl-renew and clock-check are thin schedulers: a delayed first run, a fixed
 * period afterwards, and a rejection must only warn (never an unhandled
 * rejection, which would kill the API).
 */

const checkAndRenewIfNeeded = vi.fn<() => Promise<unknown>>();
const checkClock = vi.fn<() => Promise<unknown>>();

vi.mock("../lib/ssl-certs.js", () => ({ checkAndRenewIfNeeded: () => checkAndRenewIfNeeded() }));
vi.mock("../lib/system-time.js", () => ({ checkClock: () => checkClock() }));

import { startSslRenewJob } from "./ssl-renew.js";
import { startClockCheckJob } from "./clock-check.js";

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  checkAndRenewIfNeeded.mockReset().mockResolvedValue(undefined);
  checkClock.mockReset().mockResolvedValue(undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  warn.mockRestore();
});

describe("startSslRenewJob", () => {
  it("waits a minute for nginx before the first check, then checks every 12 hours", async () => {
    startSslRenewJob();
    expect(checkAndRenewIfNeeded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(checkAndRenewIfNeeded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(checkAndRenewIfNeeded).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12 * 3600_000 - 60_000);
    expect(checkAndRenewIfNeeded).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(12 * 3600_000);
    expect(checkAndRenewIfNeeded).toHaveBeenCalledTimes(3);
  });

  it("only warns when a renew check fails", async () => {
    checkAndRenewIfNeeded.mockRejectedValue(new Error("acme down"));
    startSslRenewJob();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warn).toHaveBeenCalledWith("[ssl] renew check", "acme down");
  });
});

describe("startClockCheckJob", () => {
  it("first checks after 30 s, then every 15 minutes", async () => {
    startClockCheckJob();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(checkClock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(checkClock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 30_000);
    expect(checkClock).toHaveBeenCalledTimes(2);
  });

  it("only warns when NTP is unreachable", async () => {
    checkClock.mockRejectedValue(new Error("ntp timeout"));
    startClockCheckJob();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warn).toHaveBeenCalledWith("[time] clock check", "ntp timeout");
  });
});
