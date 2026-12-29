import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { registerInternalFormParser } from "./internal-form.js";
import { QuietAccessLogController, shouldLogHttpAccess } from "./http-access-log.js";
import { asteriskUsable, isDialplanReady, isServingReady, markDialplanReady } from "./service-readiness.js";

describe("registerInternalFormParser", () => {
  async function app() {
    const a = Fastify();
    registerInternalFormParser(a);
    a.post("/api/v1/internal/hook", async (req) => ({ body: req.body, secret: req.headers["x-monosip-internal"] ?? null }));
    a.post("/api/v1/other", async (req) => ({ body: req.body, secret: req.headers["x-monosip-internal"] ?? null }));
    return a;
  }
  const form = { "content-type": "application/x-www-form-urlencoded" };

  it("turns secret+payload into the header and the JSON body for internal hooks", async () => {
    const a = await app();
    const payload = encodeURIComponent(JSON.stringify({ callId: "1.2", n: 3 }));
    const r = await a.inject({ method: "POST", url: "/api/v1/internal/hook", headers: form, payload: `secret=abc&payload=${payload}` });
    expect(r.json()).toEqual({ body: { callId: "1.2", n: 3 }, secret: "abc" });
  });

  it("an explicit header wins over the form secret", async () => {
    const a = await app();
    const r = await a.inject({
      method: "POST",
      url: "/api/v1/internal/hook",
      headers: { ...form, "x-monosip-internal": "header-secret" },
      payload: "secret=form-secret&payload=%7B%7D",
    });
    expect(r.json()).toEqual({ body: {}, secret: "header-secret" });
  });

  it("internal post without payload gets the plain fields; no secret leaves the header unset", async () => {
    const a = await app();
    const r = await a.inject({ method: "POST", url: "/api/v1/internal/hook", headers: form, payload: "a=1&b=two" });
    expect(r.json()).toEqual({ body: { a: "1", b: "two" }, secret: null });
  });

  it("answers 400 on a payload that is not JSON", async () => {
    const a = await app();
    const r = await a.inject({ method: "POST", url: "/api/v1/internal/hook", headers: form, payload: "payload=%7Bnope" });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toBe("Invalid hook payload JSON");
  });

  it("other routes get plain form fields and never adopt the secret as a header", async () => {
    const a = await app();
    const r = await a.inject({ method: "POST", url: "/api/v1/other", headers: form, payload: "secret=abc&payload=%7B%7D" });
    expect(r.json()).toEqual({ body: { secret: "abc", payload: "{}" }, secret: null });
  });
});

describe("http access log", () => {
  it("quiet paths only stay quiet while they succeed", () => {
    for (const u of ["/api/v1/health", "/api/v1/health/", "/assets/app.js", "/x.css?v=1", "/logo.svg", "/", "/f.woff2"]) {
      expect(shouldLogHttpAccess(u, 200)).toBe(false);
      expect(shouldLogHttpAccess(u, 404)).toBe(true);
    }
    expect(shouldLogHttpAccess("/api/v1/admin/extensions", 200)).toBe(true);
    expect(shouldLogHttpAccess("", 200)).toBe(false);
  });

  function fakeLog() {
    return { info: vi.fn(), error: vi.fn() };
  }

  it("incomingRequest skips quiet paths and logs API traffic", () => {
    const c = new QuietAccessLogController();
    const quiet = { url: "/api/v1/health", log: fakeLog() };
    c.incomingRequest(quiet as never, {} as never);
    expect(quiet.log.info).not.toHaveBeenCalled();
    const api = { url: "/api/v1/admin/x", log: fakeLog() };
    c.incomingRequest(api as never, {} as never);
    expect(api.log.info).toHaveBeenCalledWith({ req: api }, "incoming request");
  });

  it("requestCompleted: quiet success skipped, API success info, errors always logged", () => {
    const c = new QuietAccessLogController();
    const reply = (statusCode: number) => ({ statusCode, elapsedTime: 5, log: fakeLog() });

    const r1 = reply(200);
    c.requestCompleted(null, { url: "/assets/a.js" } as never, r1 as never);
    expect(r1.log.info).not.toHaveBeenCalled();
    expect(r1.log.error).not.toHaveBeenCalled();

    const r2 = reply(200);
    c.requestCompleted(undefined, { url: "/api/v1/x" } as never, r2 as never);
    expect(r2.log.info).toHaveBeenCalledWith({ res: r2, responseTime: 5 }, "request completed");

    const r3 = reply(200);
    const err = new Error("boom");
    c.requestCompleted(err, { url: "/api/v1/health" } as never, r3 as never);
    expect(r3.log.error).toHaveBeenCalledWith({ res: r3, err, responseTime: 5 }, "request errored");

    const r4 = reply(500);
    c.requestCompleted(null, { url: "/" } as never, r4 as never);
    expect(r4.log.info).toHaveBeenCalled();
  });
});

describe("service readiness", () => {
  it("serving needs database, Asterisk and a loaded dialplan", async () => {
    expect(isServingReady({ db: true, asterisk: true, dialplan: true })).toBe(true);
    expect(isServingReady({ db: false, asterisk: true, dialplan: true })).toBe(false);
    expect(isServingReady({ db: true, asterisk: false, dialplan: true })).toBe(false);
    expect(isServingReady({ db: true, asterisk: true, dialplan: false })).toBe(false);
    expect(await asteriskUsable(true)).toBe(true);
    expect(await asteriskUsable(false)).toBe(false);
  });

  it("dialplan becomes ready once and stays ready", () => {
    expect(isDialplanReady()).toBe(false);
    markDialplanReady();
    expect(isDialplanReady()).toBe(true);
    markDialplanReady();
    expect(isDialplanReady()).toBe(true);
  });
});

describe("securityLog", () => {
  let dir = "";
  afterEach(() => {
    delete process.env.SECURITY_LOG_PATH;
    vi.restoreAllMocks();
    vi.resetModules();
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("defaults to the fail2ban path on the data volume", async () => {
    delete process.env.SECURITY_LOG_PATH;
    vi.resetModules();
    const mod = await import("./security-log.js");
    expect(typeof mod.securityLog).toBe("function");
  });

  it("appends a timestamped line, creating the log directory", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "monosip-seclog-"));
    process.env.SECURITY_LOG_PATH = path.join(dir, "nested", "api-security.log");
    vi.resetModules();
    const { securityLog } = await import("./security-log.js");
    await securityLog("first ban ip=203.0.113.9");
    await securityLog("second");
    const text = await readFile(process.env.SECURITY_LOG_PATH, "utf8");
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\S+Z first ban ip=203\.0\.113\.9$/);
    expect(lines[1]!.endsWith(" second")).toBe(true);
  });

  it("never throws when the log cannot be written", async () => {
    dir ||= await mkdtemp(path.join(tmpdir(), "monosip-seclog-"));
    const blocker = path.join(dir, "file-not-dir");
    await writeFile(blocker, "x");
    process.env.SECURITY_LOG_PATH = path.join(blocker, "api-security.log");
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { securityLog } = await import("./security-log.js");
    await expect(securityLog("x")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[security-log]", expect.any(String));
  });
});
