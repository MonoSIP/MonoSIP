import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync as realExists } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** /data/recordings and /var/spool/asterisk/recording are remapped onto a temp dir. */
const fsMap = vi.hoisted(() => ({ root: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const map = (p: unknown) => {
    if (typeof p !== "string" || !fsMap.root) return p as string;
    if (p.startsWith("/data/recordings/")) return path.join(fsMap.root, "data", p.slice(17));
    if (p.startsWith("/var/spool/asterisk/recording/")) return path.join(fsMap.root, "spool", p.slice(30));
    return p;
  };
  const wrapped = {
    ...actual,
    existsSync: ((p: string) => actual.existsSync(map(p))) as typeof actual.existsSync,
    statSync: ((p: string, o?: unknown) => actual.statSync(map(p), o as never)) as typeof actual.statSync,
    unlinkSync: ((p: string) => actual.unlinkSync(map(p))) as typeof actual.unlinkSync,
    openSync: ((p: string, f?: unknown) => actual.openSync(map(p), f as never)) as typeof actual.openSync,
  };
  return { ...wrapped, default: wrapped };
});

import { db } from "../db/client.js";
import { cdr, recordings } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { discardEmptyRecordingsForCall, purgeZeroSecondRecordings } from "./recording-files.js";

function pcm(seconds: number): Buffer {
  const bytes = seconds * 16000;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(bytes, 40);
  return buf;
}

let root = "";
const real = (p: string) =>
  p.startsWith("/data/recordings/") ? path.join(root, "data", p.slice(17)) : path.join(root, "spool", p.slice(30));
const put = (p: string, buf: Buffer) => writeFileSync(real(p), buf);

const cdrIds: string[] = [];
const callIds: string[] = [];
const uniq = () => `cov-rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function rec(callId: string, filePath: string, duration: number | null, sizeBytes: number | null = 0) {
  const [r] = await db.insert(recordings).values({ callId, filePath, duration, sizeBytes }).returning();
  return r!;
}

async function call(callId: string, recordingId: string) {
  callIds.push(callId);
  const [c] = await db
    .insert(cdr)
    .values({ callId, startedAt: new Date(), direction: "inbound", disposition: "ANSWERED", duration: 1, billsec: 1, recordingId })
    .returning();
  cdrIds.push(c!.id);
}

const byId = async (id: string) => (await db.select().from(recordings).where(eq(recordings.id, id)))[0];
const cdrRec = async (callId: string) => (await db.select().from(cdr).where(eq(cdr.callId, callId)))[0]!.recordingId;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "rec-int-"));
  fsMap.root = root;
  mkdirSync(path.join(root, "data"));
  mkdirSync(path.join(root, "spool"));
});

afterEach(async () => {
  if (callIds.length) await db.delete(recordings).where(inArray(recordings.callId, callIds));
  if (cdrIds.length) await db.delete(cdr).where(inArray(cdr.id, cdrIds.splice(0)));
  callIds.length = 0;
  rmSync(root, { recursive: true, force: true });
});

afterAll(async () => {
  fsMap.root = "";
  await closeDb();
});

describe("discardEmptyRecordingsForCall", () => {
  it("keeps a real clip (re-measured, stored under /data/recordings) and drops the empty one", async () => {
    const id = uniq();
    const keep = await rec(id, "/data/recordings/keep.wav", 0, 0);
    put("/var/spool/asterisk/recording/keep.wav", pcm(3)); // only the spool copy exists
    const empty = await rec(id, "/data/recordings/empty.wav", 0, 0);
    put("/data/recordings/empty.wav", pcm(1));
    const gone = await rec(id, "/data/recordings/missing.wav", null, null);
    await call(id, empty.id);

    expect(await discardEmptyRecordingsForCall(id)).toBe(2);
    expect(await byId(keep.id)).toMatchObject({ duration: 3, sizeBytes: 48044, filePath: "/data/recordings/keep.wav" });
    expect(await byId(empty.id)).toBeUndefined();
    expect(await byId(gone.id)).toBeUndefined();
    expect(realExists(real("/data/recordings/empty.wav"))).toBe(false);
    expect(await cdrRec(id)).toBeNull();
  });

  it("keeps a row whose stored duration/size are already enough even without a file", async () => {
    const id = uniq();
    const r = await rec(id, "/elsewhere/x.wav", 10, 80_000);
    await call(id, r.id);
    expect(await discardEmptyRecordingsForCall(id)).toBe(0);
    expect(await byId(r.id)).toMatchObject({ duration: 10, sizeBytes: 80_000, filePath: "/elsewhere/x.wav" });
    expect(await cdrRec(id)).toBe(r.id);
  });
});

describe("purgeZeroSecondRecordings", () => {
  it("re-measures short rows, keeps real clips and purges empty ones (clearing the CDR link)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const a = uniq();
    const b = uniq();
    const keep = await rec(a, "/var/spool/asterisk/recording/k.wav", null, 0);
    put("/var/spool/asterisk/recording/k.wav", pcm(4));
    const drop = await rec(b, "/data/recordings/d.wav", 1, 100);
    put("/data/recordings/d.wav", pcm(1));
    await call(a, keep.id);
    await call(b, drop.id);

    expect(await purgeZeroSecondRecordings()).toBeGreaterThanOrEqual(1);
    expect(await byId(keep.id)).toMatchObject({ duration: 4, filePath: "/data/recordings/k.wav" });
    expect(await byId(drop.id)).toBeUndefined();
    expect(realExists(real("/data/recordings/d.wav"))).toBe(false);
    expect(await cdrRec(a)).toBe(keep.id);
    expect(await cdrRec(b)).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[recording\] purged \d+ empty\/short recording/));

    // Nothing left to purge: no log line.
    log.mockClear();
    expect(await purgeZeroSecondRecordings()).toBe(0);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
