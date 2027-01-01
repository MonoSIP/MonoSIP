import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseByteRange, sendBufferWithRange, sendFileWithRange } from "./range-stream.js";

describe("parseByteRange", () => {
  it("no usable single range means the whole body", () => {
    expect(parseByteRange(undefined, 100)).toBeNull();
    expect(parseByteRange("", 100)).toBeNull();
    expect(parseByteRange("items=0-9", 100)).toBeNull();
    expect(parseByteRange("bytes=-", 100)).toBeNull();
    expect(parseByteRange("bytes=abc", 100)).toBeNull();
    expect(parseByteRange("bytes=0-9,20-29", 100)).toBeNull();
    expect(parseByteRange("bytes=50-10", 100)).toBeNull();
  });

  it("first-last, open-ended and suffix forms", () => {
    expect(parseByteRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange(" bytes=10-10 ", 1000)).toEqual({ start: 10, end: 10 });
    expect(parseByteRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
  });

  it("clips to the body", () => {
    expect(parseByteRange("bytes=990-5000", 1000)).toEqual({ start: 990, end: 999 });
    expect(parseByteRange("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
  });

  it("a range outside the body cannot be satisfied", () => {
    expect(parseByteRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=2000-3000", 1000)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=-0", 1000)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=-10", 0)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=0-", 0)).toBe("unsatisfiable");
  });
});

describe("range responses", () => {
  let app: FastifyInstance;
  let dir: string;
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "range-"));
    const file = path.join(dir, "a.bin");
    writeFileSync(file, bytes);
    app = Fastify({ logger: false });
    app.get("/file", (req, reply) => {
      reply.header("content-type", "audio/wav");
      return sendFileWithRange(reply, req.headers.range, file, bytes.length);
    });
    app.get("/buffer", (req, reply) => {
      reply.header("content-type", "audio/wav");
      return sendBufferWithRange(reply, req.headers.range, bytes);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["/file", "/buffer"])("%s: the whole body with 200 when no range is asked", async (url) => {
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-length"]).toBe("1000");
    expect(res.headers["content-range"]).toBeUndefined();
    expect(res.headers["content-type"]).toBe("audio/wav");
    expect(res.rawPayload.equals(bytes)).toBe(true);
  });

  it.each(["/file", "/buffer"])("%s: 206 with exactly the bytes asked for", async (url) => {
    const res = await app.inject({ method: "GET", url, headers: { range: "bytes=100-199" } });
    expect(res.statusCode).toBe(206);
    expect(res.headers["content-range"]).toBe("bytes 100-199/1000");
    expect(res.headers["content-length"]).toBe("100");
    expect(res.headers["content-type"]).toBe("audio/wav");
    expect(res.rawPayload.equals(bytes.subarray(100, 200))).toBe(true);

    const tail = await app.inject({ method: "GET", url, headers: { range: "bytes=-10" } });
    expect(tail.statusCode).toBe(206);
    expect(tail.headers["content-range"]).toBe("bytes 990-999/1000");
    expect(tail.rawPayload.equals(bytes.subarray(990))).toBe(true);
  });

  it.each(["/file", "/buffer"])("%s: 416 with the body size for a range past the end", async (url) => {
    const res = await app.inject({ method: "GET", url, headers: { range: "bytes=5000-" } });
    expect(res.statusCode).toBe(416);
    expect(res.headers["content-range"]).toBe("bytes */1000");
    expect(res.json()).toEqual({ error: "Requested range not satisfiable" });
  });
});
