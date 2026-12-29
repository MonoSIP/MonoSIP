import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ pkg: null as string | null }));

vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((p: string, enc?: unknown) => {
      if (String(p).endsWith("package.json") && h.pkg !== null) {
        if (h.pkg === "__throw__") throw new Error("ENOENT");
        return h.pkg;
      }
      return actual.readFileSync(p, enc as BufferEncoding);
    }) as typeof actual.readFileSync,
  };
});

import { clearUpdateCheckCache, compareSemver, getUpdateStatus } from "./update-check.js";

const fetchMock = vi.fn();

function ghResponse(body: unknown, ok = true) {
  return { ok, json: async () => body } as Response;
}

beforeEach(() => {
  clearUpdateCheckCache();
  h.pkg = JSON.stringify({ version: "v1.4.2" });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  delete process.env.MONOSIP_UPDATE_PREVIEW;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.MONOSIP_UPDATE_PREVIEW;
  h.pkg = null;
});

describe("compareSemver", () => {
  it("treats missing and non-numeric parts as 0", () => {
    expect(compareSemver("1.2", "1.2.0")).toBe(0);
    expect(compareSemver("1.2.0.1", "1.2")).toBe(1);
    expect(compareSemver("1.x.0", "1.0.0")).toBe(0);
    expect(compareSemver("V1.0.0", "v1.0.1")).toBe(-1);
  });
});

describe("getUpdateStatus", () => {
  it("reports a newer GitHub release with its URL, date and name", async () => {
    fetchMock.mockResolvedValue(
      ghResponse({
        tag_name: "v1.5.0",
        html_url: "https://github.com/MonoSIP/MonoSIP/releases/tag/v1.5.0",
        published_at: "2026-12-01T00:00:00Z",
        name: "Winter",
      }),
    );
    const s = await getUpdateStatus();
    expect(s).toEqual({
      current: "1.4.2",
      latest: "1.5.0",
      updateAvailable: true,
      releaseUrl: "https://github.com/MonoSIP/MonoSIP/releases/tag/v1.5.0",
      publishedAt: "2026-12-01T00:00:00Z",
      name: "Winter",
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/MonoSIP/MonoSIP/releases/latest");
    expect((init.headers as Record<string, string>)["User-Agent"]).toBe("MonoSIP-update-check");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("fills URL / name defaults and reports no update for an equal release", async () => {
    fetchMock.mockResolvedValue(ghResponse({ tag_name: "1.4.2" }));
    const s = await getUpdateStatus();
    expect(s).toEqual({
      current: "1.4.2",
      latest: "1.4.2",
      updateAvailable: false,
      releaseUrl: "https://github.com/MonoSIP/MonoSIP/releases/tag/v1.4.2",
      publishedAt: null,
      name: "v1.4.2",
    });
  });

  const noUpdate = {
    current: "1.4.2",
    latest: "1.4.2",
    updateAvailable: false,
    releaseUrl: "https://github.com/MonoSIP/MonoSIP/releases",
    publishedAt: null,
    name: null,
  };

  it("returns no update for a non-OK response", async () => {
    fetchMock.mockResolvedValue(ghResponse({}, false));
    expect(await getUpdateStatus()).toEqual(noUpdate);
  });

  it("ignores prereleases", async () => {
    fetchMock.mockResolvedValue(ghResponse({ tag_name: "v9.0.0", prerelease: true }));
    expect(await getUpdateStatus()).toEqual(noUpdate);
  });

  it("returns no update when the release has no tag", async () => {
    fetchMock.mockResolvedValue(ghResponse({ name: "x" }));
    expect(await getUpdateStatus()).toEqual(noUpdate);
  });

  it("returns no update (uncached) when the request fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await getUpdateStatus()).toEqual(noUpdate);
    fetchMock.mockResolvedValueOnce(ghResponse({ tag_name: "v1.4.3" }));
    expect((await getUpdateStatus()).updateAvailable).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("caches the GitHub answer for six hours", async () => {
    vi.useFakeTimers({ now: new Date("2026-06-01T00:00:00Z"), toFake: ["Date"] });
    fetchMock.mockResolvedValue(ghResponse({ tag_name: "v1.5.0" }));
    await getUpdateStatus();
    vi.setSystemTime(new Date("2026-06-01T05:59:00Z"));
    expect((await getUpdateStatus()).latest).toBe("1.5.0");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-06-01T06:00:01Z"));
    fetchMock.mockResolvedValue(ghResponse({ tag_name: "v1.6.0" }));
    expect((await getUpdateStatus()).latest).toBe("1.6.0");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("preview mode ('true') bumps the patch of a short version without fetching", async () => {
    process.env.MONOSIP_UPDATE_PREVIEW = "true";
    h.pkg = JSON.stringify({ version: "2.1" });
    const s = await getUpdateStatus();
    expect(s).toMatchObject({ current: "2.1", latest: "2.1.1", updateAvailable: true, name: "v2.1.1" });
    expect(Number.isNaN(Date.parse(s.publishedAt ?? ""))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preview mode treats non-numeric parts as 0", async () => {
    process.env.MONOSIP_UPDATE_PREVIEW = "1";
    h.pkg = JSON.stringify({ version: "1.x.y" });
    expect((await getUpdateStatus()).latest).toBe("1.0.1");
  });

  it("uses 0.0.0 when package.json has no version or cannot be read", async () => {
    process.env.MONOSIP_UPDATE_PREVIEW = "1";
    h.pkg = JSON.stringify({});
    expect((await getUpdateStatus()).current).toBe("0.0.0");
    h.pkg = "__throw__";
    expect((await getUpdateStatus()).current).toBe("0.0.0");
  });

  it("reads the real package.json version by default", async () => {
    h.pkg = null;
    process.env.MONOSIP_UPDATE_PREVIEW = "1";
    const { version } = (await import("../../package.json", { with: { type: "json" } })).default as {
      version: string;
    };
    expect((await getUpdateStatus()).current).toBe(version.replace(/^v/i, ""));
  });
});
