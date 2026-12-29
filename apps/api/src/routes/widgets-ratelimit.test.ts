import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: {} }));

const { rateOk, sweepIpHits } = await import("./widgets.js");

afterEach(() => {
  vi.useRealTimers();
});

describe("widget per-IP rate limit", () => {
  it("counts hits per key within the hour and blocks past the limit", () => {
    expect(rateOk("rl:a", 2)).toBe(true);
    expect(rateOk("rl:a", 2)).toBe(true);
    expect(rateOk("rl:a", 2)).toBe(false);
    expect(rateOk("rl:b", 2)).toBe(true);
  });

  it("opens a new window once the old one has expired", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(rateOk("rl:c", 1)).toBe(true);
    expect(rateOk("rl:c", 1)).toBe(false);
    vi.setSystemTime(new Date("2026-01-01T01:00:01Z"));
    expect(rateOk("rl:c", 1)).toBe(true);
  });

  it("sweeps expired windows so many source IPs cannot grow the map forever", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-02-01T00:00:00Z"));
    for (let i = 0; i < 5000; i++) rateOk(`flood:${i}`, 10);
    expect(sweepIpHits()).toBeGreaterThanOrEqual(5000);
    vi.setSystemTime(new Date("2030-02-01T02:00:00Z"));
    // The next hit triggers the sweep: every flood window has expired.
    rateOk("rl:fresh", 10);
    expect(sweepIpHits()).toBe(1);
  });
});
