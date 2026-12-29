import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";

const post = vi.hoisted(() => vi.fn(async () => ({})));
const get = vi.hoisted(() => vi.fn(async (_path: string): Promise<unknown> => ({})));
vi.mock("./api", () => ({ api: { post, get } }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("datetime", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("keeps the previous zone for an empty or unknown zone", async () => {
    const dt = await import("./datetime");
    dt.setSystemTimezone("Europe/Berlin");
    dt.setSystemTimezone("");
    dt.setSystemTimezone(null);
    dt.setSystemTimezone("Mars/Olympus");
    expect(dt.getSystemTimezone()).toBe("Europe/Berlin");
  });

  it("formats dates in the PBX zone and falls back for missing values", async () => {
    const dt = await import("./datetime");
    dt.setSystemTimezone("UTC");
    document.documentElement.lang = "";
    const at = new Date("2026-11-26T09:05:12Z");
    expect(dt.fmtTime(at, { hour12: false })).toBe("09:05:12");
    expect(dt.fmtDate("2026-11-26T23:30:00Z", { year: "numeric", month: "2-digit", day: "2-digit" })).toBe(
      "11/26/2026",
    );
    expect(dt.fmtDateTime(at.getTime())).toContain("2026");
    expect(dt.fmtDate(null)).toBe("—");
    expect(dt.fmtDate("", {}, "n/a")).toBe("n/a");
    expect(dt.fmtTime("not a date")).toBe("—");
    expect(dt.fmtDateTime(undefined, "-")).toBe("-");
  });

  it("uses en when there is no document", async () => {
    const dt = await import("./datetime");
    dt.setSystemTimezone("UTC");
    vi.stubGlobal("document", undefined);
    expect(dt.fmtTime(new Date("2026-01-01T13:00:00Z"), { hour: "numeric" })).toBe("1 PM");
  });

  it("keys a day in the PBX zone, not the browser's", async () => {
    const dt = await import("./datetime");
    dt.setSystemTimezone("Europe/Istanbul");
    expect(dt.dayKey("2026-11-26T22:30:00Z")).toBe("2026-11-27");
    dt.setSystemTimezone("America/New_York");
    expect(dt.dayKey("2026-11-26T02:30:00Z")).toBe("2026-11-25");
    // An unreadable value means "now".
    expect(dt.dayKey("garbage")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("reads typed filter times in the PBX zone across a DST change", async () => {
    const dt = await import("./datetime");
    dt.setSystemTimezone("Europe/Istanbul");
    expect(dt.pbxLocalToIso("2026-11-26")).toBe("2026-11-25T21:00:00.000Z");
    expect(dt.pbxLocalToIso("2026-11-26", true)).toBe("2026-11-26T20:59:59.999Z");
    expect(dt.pbxLocalToIso("2026-11-26T09:30")).toBe("2026-11-26T06:30:00.000Z");
    expect(dt.pbxLocalToIso("2026-11-26T09:30", true)).toBe("2026-11-26T06:30:00.000Z");
    expect(dt.pbxLocalToIso("26.11.2026")).toBeNull();
    dt.setSystemTimezone("Europe/Berlin");
    // Summer (UTC+2) and winter (UTC+1)
    expect(dt.pbxLocalToIso("2026-07-01T12:00")).toBe("2026-07-01T10:00:00.000Z");
    expect(dt.pbxLocalToIso("2026-03-29T03:30")).toBe("2026-03-29T01:30:00.000Z");
  });
});

describe("useSystemTimezone", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: new QueryClient() }, children);
  }

  it("loads the admin zone from /admin/time", async () => {
    const dt = await import("./datetime");
    get.mockResolvedValueOnce({ timezone: "Asia/Tokyo" });
    const { result } = renderHook(() => dt.useSystemTimezone("admin"), { wrapper });
    expect(result.current).toBe("Europe/Istanbul");
    await waitFor(() => expect(result.current).toBe("Asia/Tokyo"));
    expect(get).toHaveBeenCalledWith("/api/v1/admin/time");
    expect(dt.getSystemTimezone()).toBe("Asia/Tokyo");
  });

  it("keeps the current zone when /me has none", async () => {
    const dt = await import("./datetime");
    get.mockResolvedValueOnce({});
    const { result } = renderHook(() => dt.useSystemTimezone("portal"), { wrapper });
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/me"));
    await waitFor(() => expect(result.current).toBe("Europe/Istanbul"));
  });
});

describe("legacy-storage", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("moves dsip_* keys to the new names without overwriting newer values", async () => {
    localStorage.setItem("dsip_locale", "tr");
    localStorage.setItem("dsip_theme", "light");
    localStorage.setItem("monosip_theme", "dark");
    await import("./legacy-storage");
    expect(localStorage.getItem("monosip_locale")).toBe("tr");
    expect(localStorage.getItem("monosip_theme")).toBe("dark");
    expect(localStorage.getItem("dsip_locale")).toBeNull();
    expect(localStorage.getItem("dsip_theme")).toBeNull();
  });

  it("does nothing when storage is blocked", async () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    await expect(import("./legacy-storage")).resolves.toBeDefined();
  });
});

describe("acknowledgeMissed", () => {
  beforeEach(() => {
    vi.resetModules();
    post.mockClear();
  });

  it("marks pending rows seen at once and keeps them seen across refetches", async () => {
    const { acknowledgeMissed } = await import("./acknowledge-missed");
    const qc = new QueryClient();
    qc.setQueryData(["my-missed"], [
      { id: "a", status: "pending", seen: false },
      { id: "b", status: "returned", seen: false },
      { status: "pending", seen: false },
    ]);
    acknowledgeMissed(qc);
    expect(qc.getQueryData(["my-missed"])).toEqual([
      { id: "a", status: "pending", seen: true },
      { id: "b", status: "returned", seen: false },
      { status: "pending", seen: false },
    ]);
    expect(post).toHaveBeenCalledWith("/api/v1/me/missed-calls/seen");

    // A refetch that raced the POST still says seen:false: the cache keeps it seen.
    qc.setQueryData(["my-missed"], [{ id: "a", status: "pending", seen: false }]);
    expect(qc.getQueryData(["my-missed"])).toEqual([{ id: "a", status: "pending", seen: true }]);

    // Nothing new to acknowledge: no second POST.
    acknowledgeMissed(qc);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("ignores other queries, non-array data and an empty cache", async () => {
    const { acknowledgeMissed } = await import("./acknowledge-missed");
    const qc = new QueryClient();
    acknowledgeMissed(qc);
    expect(post).not.toHaveBeenCalled();
    qc.setQueryData(["my-calls"], [{ id: "a", status: "pending", seen: false }]);
    qc.setQueryData(["my-missed"], { rows: [] });
    expect(qc.getQueryData(["my-missed"])).toEqual({ rows: [] });
    qc.setQueryData(["my-missed"], [{ id: "x", status: "pending", seen: false }]);
    expect(qc.getQueryData(["my-missed"])).toEqual([{ id: "x", status: "pending", seen: false }]);
  });

  it("re-marks a refetched row through the cache hook, tolerating an emptied cache", async () => {
    const { acknowledgeMissed } = await import("./acknowledge-missed");
    const qc = new QueryClient();
    qc.setQueryData(["my-missed"], [{ id: "a", status: "pending" }]);
    acknowledgeMissed(qc);
    const set = vi.spyOn(qc, "setQueryData");
    qc.setQueryData(["my-missed"], [{ id: "a", status: "pending", seen: false }]);
    const hookUpdater = set.mock.calls[1]![1] as (prev: unknown) => unknown;
    expect(hookUpdater(undefined)).toEqual([]);
  });

  it("survives a failing POST and a cache replaced by non-array data", async () => {
    post.mockRejectedValueOnce(new Error("offline"));
    const { acknowledgeMissed } = await import("./acknowledge-missed");
    const qc = new QueryClient();
    qc.setQueryData(["my-missed"], [{ id: "a", status: "pending" }]);
    const set = vi.spyOn(qc, "setQueryData");
    acknowledgeMissed(qc);
    const updater = set.mock.calls[0]![1] as (prev: unknown) => unknown;
    expect(updater(undefined)).toEqual([]);
    await Promise.resolve();
  });
});

describe("callPeer", () => {
  it("picks the other party", async () => {
    const { callPeer } = await import("./call-peer");
    expect(callPeer({ caller: "101", callee: "102" }, "101")).toBe("102");
    expect(callPeer({ caller: "103", callee: "101" }, " 101 ")).toBe("103");
    expect(callPeer({ direction: "outbound", caller: "101", callee: "" })).toBe("101");
    expect(callPeer({ direction: "outbound", caller: "101", callee: "555" })).toBe("555");
    expect(callPeer({ direction: "inbound", caller: "", callee: "101" })).toBe("101");
    expect(callPeer({ direction: "inbound", caller: "555", callee: "101" })).toBe("555");
    expect(callPeer({ direction: "internal", caller: "101", callee: null })).toBe("101");
    expect(callPeer({ caller: null, callee: null }, null)).toBe("");
  });
});

describe("i18n", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("starts in the saved Turkish locale and toggles back to English", async () => {
    localStorage.setItem("monosip_locale", "tr");
    const mod = await import("../i18n");
    expect(mod.default.language).toBe("tr");
    expect(document.documentElement.lang).toBe("tr");
    mod.toggleAppLocale();
    await vi.waitFor(() => expect(mod.default.language).toBe("en"));
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("monosip_locale")).toBe("en");
    mod.toggleAppLocale();
    await vi.waitFor(() => expect(mod.default.language).toBe("tr"));
  });

  it("falls back to English when storage is blocked, and still switches", async () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const mod = await import("../i18n");
    expect(mod.default.language).toBe("en");
    mod.setAppLocale("tr");
    await vi.waitFor(() => expect(mod.default.language).toBe("tr"));
    mod.default.language = "";
    mod.toggleAppLocale();
    await vi.waitFor(() => expect(mod.default.language).toBe("tr"));
  });

  it("uses the saved locale for <html lang> when i18next has no language yet", async () => {
    localStorage.setItem("monosip_locale", "tr");
    const i18next = (await import("i18next")).default;
    vi.spyOn(i18next, "init").mockReturnValue(Promise.resolve((() => "") as never) as never);
    const before = Object.getOwnPropertyDescriptor(i18next, "language");
    Object.defineProperty(i18next, "language", { value: undefined, configurable: true, writable: true });
    await import("../i18n");
    expect(document.documentElement.lang).toBe("tr");
    if (before) Object.defineProperty(i18next, "language", before);
  });

  it("translates UI copy by its English text and leaves template syntax alone", async () => {
    const mod = await import("../i18n");
    expect(mod.tr("Literal {{var}}")).toBe("Literal {{var}}");
    expect(mod.tr("Hello {{name}}", { name: "Ali" })).toBe("Hello Ali");
  });
});
