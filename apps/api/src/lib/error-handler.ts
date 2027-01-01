import type { FastifyReply } from "fastify";

/**
 * Shared Fastify error handler (prod server and test harness use the same one,
 * so the integration suite exercises the real response contract).
 *
 * Validation errors: 400 `{ error: "Validation failed", details: { issues, name } }`.
 * The `details` structure is built explicitly so it stays the same across zod
 * versions — zod 3 serialized a ZodError as `{ issues, name }`, zod 4 as
 * `{ name, message: "<issues JSON string>" }`, which would have silently dropped
 * `details.issues` for API clients.
 *
 * Client mistakes keep their own status instead of a 500:
 *   - what Fastify itself rejects (malformed or empty JSON 400, unsupported
 *     content type 415, body too large 413),
 *   - values Postgres cannot even compare: an id that is not a uuid is 404 (no
 *     such record can exist), an unparsable date 400, a value too long for its
 *     column or a number out of its range 400, a NUL character 400, a reference
 *     to a missing record 400, a duplicate 409.
 *
 * Everything else: 500 with a generic message; the detail goes to the log only.
 */

/** SQLSTATE → the response for a statement the client's input made impossible. */
const PG_CLIENT_ERRORS: Record<string, [number, string]> = {
  "22P02": [404, "Not found"],
  "22007": [400, "Invalid date"],
  "22008": [400, "Invalid date"],
  "22001": [400, "Value too long"],
  "22003": [400, "Number out of range"],
  "22021": [400, "Invalid characters"],
  "23503": [400, "Referenced record does not exist"],
  "23505": [409, "Already exists"],
};

/** Drizzle wraps the driver error, so the SQLSTATE may sit on `cause`. */
function pgCode(err: unknown): string | undefined {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined, i = 0; e && i < 3; e = e.cause as typeof e, i++) {
    if (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
  }
  return undefined;
}

export function sendApiError(
  err: unknown,
  reply: FastifyReply,
  log: (e: unknown) => void,
): FastifyReply {
  const error = err as Error & { name?: string; issues?: unknown[] };
  if (error?.name === "ZodError") {
    return reply
      .code(400)
      .send({ error: "Validation failed", details: { issues: error.issues ?? [], name: "ZodError" } });
  }
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === "number" && status >= 400 && status < 500) {
    return reply.code(status).send({ error: error.message || "Bad request" });
  }
  // `new Date("garbage")` bound to a query: the driver cannot serialise it.
  if (error instanceof RangeError && /invalid time value/i.test(error.message)) {
    return reply.code(400).send({ error: "Invalid date" });
  }
  const pg = PG_CLIENT_ERRORS[pgCode(err) ?? ""];
  if (pg) return reply.code(pg[0]).send({ error: pg[1] });
  log(err);
  return reply.code(500).send({ error: "Internal error" });
}
