import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import type { FastifyReply } from "fastify";

/** First and last byte to send, both inclusive. */
export type ByteRange = { start: number; end: number };

/**
 * Read a `Range` request header against a body of `size` bytes.
 *
 * - `null`: send the whole body (no header, another unit, a malformed value,
 *   or several ranges, which a server may answer in full).
 * - `"unsatisfiable"`: the range starts past the end, or asks for zero bytes.
 * - otherwise the one range to send, clipped to the body.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | null | "unsatisfiable" {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    // "-N": the last N bytes.
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (m[2] !== "" && Number(m[2]) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end };
}

/**
 * Send a body that can be read from any offset, honouring a single `Range`:
 * 200 with everything, 206 + Content-Range with the part asked for, or 416.
 * The caller sets content-type and any other header first.
 */
function sendRange(
  reply: FastifyReply,
  rangeHeader: string | undefined,
  size: number,
  open: (range?: ByteRange) => Readable | Buffer,
): FastifyReply {
  reply.header("accept-ranges", "bytes");
  const range = parseByteRange(rangeHeader, size);
  if (range === "unsatisfiable") {
    // The caller's audio content-type does not describe this error body.
    return reply
      .code(416)
      .header("content-range", `bytes */${size}`)
      .type("application/json; charset=utf-8")
      .send({ error: "Requested range not satisfiable" });
  }
  if (!range) {
    return reply.header("content-length", String(size)).send(open());
  }
  return reply
    .code(206)
    .header("content-range", `bytes ${range.start}-${range.end}/${size}`)
    .header("content-length", String(range.end - range.start + 1))
    .send(open(range));
}

/** Stream a file of known size, whole or the requested byte range. */
export function sendFileWithRange(
  reply: FastifyReply,
  rangeHeader: string | undefined,
  filePath: string,
  size: number,
): FastifyReply {
  return sendRange(reply, rangeHeader, size, (range) => createReadStream(filePath, range));
}

/** Send bytes already in memory, whole or the requested byte range. */
export function sendBufferWithRange(
  reply: FastifyReply,
  rangeHeader: string | undefined,
  body: Buffer,
): FastifyReply {
  return sendRange(reply, rangeHeader, body.length, (range) =>
    range ? body.subarray(range.start, range.end + 1) : body,
  );
}
