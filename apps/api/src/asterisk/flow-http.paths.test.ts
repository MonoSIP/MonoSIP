import { describe, expect, it, vi } from "vitest";
import { buildFlowApiRequest } from "./flow-http.js";

describe("buildFlowApiRequest — timeouts, retry and failures", () => {
  it("defaults to a 3s timeout and no retry", async () => {
    const req = await buildFlowApiRequest({ url: "https://a" }, {}, async () => null);
    expect(req).toMatchObject({ method: "GET", timeoutMs: 3000, retries: 0, headers: {}, body: undefined });
  });

  it("falls back to the default for a blank, zero, negative or non-numeric timeout", async () => {
    for (const timeoutMs of ["", 0, -5, "abc", null]) {
      const req = await buildFlowApiRequest({ url: "https://a", timeoutMs }, {}, async () => null);
      expect(req.timeoutMs, `timeoutMs=${String(timeoutMs)}`).toBe(3000);
      // The value must be usable by fetch's abort signal
      expect(() => AbortSignal.timeout(req.timeoutMs)).not.toThrow();
    }
  });

  it("keeps a valid timeout (whole milliseconds)", async () => {
    expect((await buildFlowApiRequest({ url: "https://a", timeoutMs: "1500.7" }, {}, async () => null)).timeoutMs).toBe(1500);
  });

  it("clamps retry to 0..1", async () => {
    const r = async (retry: unknown) => (await buildFlowApiRequest({ url: "u", retry }, {}, async () => null)).retries;
    expect(await r(5)).toBe(1);
    expect(await r(-1)).toBe(0);
    expect(await r("x")).toBe(0);
  });

  it("uses X-Api-Key when a header auth has no header name", async () => {
    const req = await buildFlowApiRequest({ url: "u", authType: "header", secretId: "s" }, {}, async () => "k");
    expect(req.headers).toEqual({ "X-Api-Key": "k" });
  });

  it("ignores an unknown auth type", async () => {
    const req = await buildFlowApiRequest({ url: "u", authType: "digest", secretId: "s" }, {}, async () => "k");
    expect(req.headers).toEqual({});
  });

  it("still builds the request when the secret store throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const req = await buildFlowApiRequest(
      { url: "https://a/$x", authType: "bearer", secretId: "s", method: "PUT", body: "{{x}}" },
      { x: "1" },
      async () => {
        throw new Error("db down");
      },
    );
    expect(req).toMatchObject({ url: "https://a/1", method: "PUT", body: "1", headers: {} });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("drops a body for HEAD and when none is configured", async () => {
    expect((await buildFlowApiRequest({ url: "u", method: "head", body: "x" }, {}, async () => null)).body).toBeUndefined();
    expect((await buildFlowApiRequest({ url: "u", method: "POST" }, {}, async () => null)).body).toBeUndefined();
  });

  it("treats a missing url as empty", async () => {
    expect((await buildFlowApiRequest({}, {}, async () => null)).url).toBe("");
  });
});
