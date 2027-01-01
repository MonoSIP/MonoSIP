import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { sendApiError } from "./error-handler.js";

/**
 * Locks the public error contract across the zod 3 -> 4 upgrade: validation
 * failures keep `details.issues` as an array (zod 4 would otherwise serialize it
 * as a JSON string under `details.message`), and 500s never leak error text.
 */
async function appWith(handler: () => unknown) {
  const app = Fastify();
  const logged: unknown[] = [];
  app.setErrorHandler((err, _req, reply) => sendApiError(err, reply, (e) => logged.push(e)));
  app.post("/t", async () => handler());
  await app.ready();
  return { app, logged };
}

describe("sendApiError", () => {
  it("returns 400 with details.issues as an array for a real zod error", async () => {
    const { app } = await appWith(() => z.object({ url: z.string().url() }).parse({ url: "nope" }));
    const res = await app.inject({ method: "POST", url: "/t" });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe("Validation failed");
    expect(body.details.name).toBe("ZodError");
    expect(Array.isArray(body.details.issues)).toBe(true);
    expect(body.details.issues[0].path).toEqual(["url"]);
  });

  it("returns a generic 500 and logs the real error", async () => {
    const { app, logged } = await appWith(() => {
      throw new Error("db password=hunter2 at /etc/secret");
    });
    const res = await app.inject({ method: "POST", url: "/t" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Internal error" });
    expect(res.body).not.toContain("hunter2");
    expect(logged).toHaveLength(1);
  });

  it("keeps Fastify's own status for a body it rejects", async () => {
    const { app, logged } = await appWith(() => ({ ok: true }));
    const json = { "content-type": "application/json" };
    const bad = await app.inject({ method: "POST", url: "/t", headers: json, payload: "{not json" });
    expect(bad.statusCode).toBe(400);
    const empty = await app.inject({ method: "POST", url: "/t", headers: json, payload: "" });
    expect(empty.statusCode).toBe(400);
    const type = await app.inject({ method: "POST", url: "/t", headers: { "content-type": "application/x-unknown" }, payload: "x" });
    expect(type.statusCode).toBe(415);
    const big = await app.inject({ method: "POST", url: "/t", headers: json, payload: JSON.stringify({ a: "x".repeat(2 * 1024 * 1024) }) });
    expect(big.statusCode).toBe(413);
    for (const r of [bad, empty, type, big]) expect(typeof r.json().error).toBe("string");
    expect(logged).toHaveLength(0);
  });

  it("falls back to a fixed text when a 4xx error carries no message", async () => {
    const { app } = await appWith(() => {
      throw Object.assign(new Error(""), { statusCode: 422 });
    });
    const res = await app.inject({ method: "POST", url: "/t" });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: "Bad request" });
  });

  it("maps values Postgres cannot use to client errors, wherever the driver error is wrapped", async () => {
    const cases: Array<[unknown, number, string]> = [
      [Object.assign(new Error("invalid input syntax for type uuid"), { code: "22P02" }), 404, "Not found"],
      [Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("bad date"), { code: "22007" }) }), 400, "Invalid date"],
      [Object.assign(new Error("Failed query"), { cause: { cause: { code: "22008" } } }), 400, "Invalid date"],
      [Object.assign(new Error("too long"), { code: "22001" }), 400, "Value too long"],
      [Object.assign(new Error("fk"), { code: "23503" }), 400, "Referenced record does not exist"],
      [Object.assign(new Error("int4"), { code: "22003" }), 400, "Number out of range"],
      [Object.assign(new Error("nul"), { code: "22021" }), 400, "Invalid characters"],
      [Object.assign(new Error("dup"), { code: "23505" }), 409, "Already exists"],
      [new RangeError("Invalid time value"), 400, "Invalid date"],
    ];
    for (const [err, status, text] of cases) {
      const { app, logged } = await appWith(() => {
        throw err;
      });
      const res = await app.inject({ method: "POST", url: "/t" });
      expect([res.statusCode, res.json()]).toEqual([status, { error: text }]);
      expect(logged).toHaveLength(0);
    }
  });

  it("still answers 500 for server-side failures that merely look similar", async () => {
    const cases: unknown[] = [
      Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("syntax error"), { code: "42601" }),
      Object.assign(new Error("boom"), { statusCode: 503 }),
      new RangeError("Maximum call stack size exceeded"),
      Object.assign(new Error("deep"), { cause: { cause: { cause: { cause: { code: "22P02" } } } } }),
    ];
    for (const err of cases) {
      const { app, logged } = await appWith(() => {
        throw err;
      });
      const res = await app.inject({ method: "POST", url: "/t" });
      expect(res.statusCode).toBe(500);
      expect(logged).toHaveLength(1);
    }
  });
});
