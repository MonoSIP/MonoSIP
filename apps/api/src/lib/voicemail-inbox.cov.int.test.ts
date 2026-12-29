import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Where the legacy `/var/lib/asterisk/monosip/voicemail` path resolves to in a test ("" = not mounted). */
const legacy = vi.hoisted(() => ({ target: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const realpath = (async (p: string) => {
    if (p === "/var/lib/asterisk/monosip/voicemail") {
      if (!legacy.target) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return actual.realpath(legacy.target);
    }
    return actual.realpath(p);
  }) as typeof actual.realpath;
  return { ...actual, realpath, default: { ...actual, realpath } };
});

import { config } from "../config.js";
import { db } from "../db/client.js";
import { cdr, extensions, voicemails } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { encrypt } from "./crypto.js";
import {
  callIdFromMailbox,
  existingVoicemail,
  importMailboxFiles,
  resolveVoicemailCaller,
  voicemailDir,
  voicemailGreetingMediaId,
} from "./voicemail-inbox.js";

const origConfigDir = config.asterisk.configDir;
let root = "";
let vmDir = "";
let extId = "";
const NUM = "7731";
const cdrIds: string[] = [];

const wav = (name: string, bytes = 256, dir = vmDir) => {
  const p = path.join(dir, name);
  writeFileSync(p, Buffer.alloc(bytes, 1));
  return p;
};

async function addCdr(callId: string, caller: string | null) {
  const [row] = await db
    .insert(cdr)
    .values({ callId, startedAt: new Date(), direction: "inbound", caller, callee: NUM, disposition: "ANSWERED", duration: 1, billsec: 1 })
    .returning();
  cdrIds.push(row!.id);
}

const rows = () => db.select().from(voicemails).where(eq(voicemails.extensionId, extId));

beforeEach(async () => {
  // realpath: macOS tmpdir is a symlink, and the importer stores resolved paths.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "vm-cov-")));
  config.asterisk.configDir = root;
  vmDir = path.join(root, "voicemail");
  mkdirSync(vmDir);
  legacy.target = "";
  const [e] = await db.insert(extensions).values({ number: NUM, name: "vm cov", sipSecretEnc: encrypt("x") }).returning();
  extId = e!.id;
});

afterEach(async () => {
  await db.delete(extensions).where(eq(extensions.id, extId));
  if (cdrIds.length) await db.delete(cdr).where(inArray(cdr.id, cdrIds.splice(0)));
  rmSync(root, { recursive: true, force: true });
});

afterAll(async () => {
  config.asterisk.configDir = origConfigDir;
  await closeDb();
});

describe("small helpers", () => {
  it("greeting id falls back to 'ext' for a number without digits", () => {
    expect(voicemailGreetingMediaId("1-0-1")).toBe("vmgreet-101");
    expect(voicemailGreetingMediaId("abc")).toBe("vmgreet-ext");
  });

  it("call id is null when nothing follows the dash", () => {
    expect(callIdFromMailbox("100-.wav")).toBeNull();
    expect(callIdFromMailbox("-123.wav")).toBeNull();
  });

  it("voicemailDir lives under the Asterisk config dir", () => {
    expect(voicemailDir()).toBe(path.join(root, "voicemail"));
  });
});

describe("resolveVoicemailCaller", () => {
  it("prefers the posted caller, else the first usable CDR caller", async () => {
    expect(await resolveVoicemailCaller("/x/100-9.1.wav", "905551112233")).toBe("905551112233");
    await addCdr("cov-vm-1.1", "905559998877");
    expect(await resolveVoicemailCaller("/x/100-cov-vm-1.1.wav", "")).toBe("905559998877");
    await addCdr("cov-vm-1.2", "anonymous");
    expect(await resolveVoicemailCaller("/x/100-cov-vm-1.2.wav", null)).toBeNull();
    expect(await resolveVoicemailCaller("/x/beep.wav", undefined)).toBeNull();
  });
});

describe("existingVoicemail", () => {
  it("matches by basename regardless of directory and case", async () => {
    await db.insert(voicemails).values({ extensionId: extId, filePath: "/data/asterisk/voicemail/7731-1.1.wav" });
    expect((await existingVoicemail(extId, "/var/lib/asterisk/monosip/voicemail/7731-1.1.WAV"))?.filePath).toBe(
      "/data/asterisk/voicemail/7731-1.1.wav",
    );
    expect(await existingVoicemail(extId, "/x/7731-2.2.wav")).toBeNull();
  });
});

describe("importMailboxFiles", () => {
  it("imports this extension's real recordings and skips everything else", async () => {
    await addCdr("cov-vm-2.1", "905550001111");
    const good = wav("7731-cov-vm-2.1.wav");
    utimesSync(good, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z"));
    wav("7731-nocdr.wav");
    wav("7731-tiny.wav", 10); // too small to be a recording
    wav("7732-other.wav"); // another extension
    wav("beep.wav");
    mkdirSync(path.join(vmDir, "7731-dir.wav")); // not a file
    symlinkSync(path.join(vmDir, "missing.wav"), path.join(vmDir, "7731-dangling.wav")); // stat fails
    await db.insert(voicemails).values({ extensionId: extId, filePath: "/elsewhere/7731-known.wav" });
    wav("7731-known.wav"); // already in the inbox under another path

    await importMailboxFiles(extId, NUM);
    const got = await rows();
    expect(Object.fromEntries(got.map((r) => [path.basename(r.filePath), r.caller]))).toEqual({
      "7731-known.wav": null,
      "7731-cov-vm-2.1.wav": "905550001111",
      "7731-nocdr.wav": null,
    });
    expect(got.every((r) => !r.read)).toBe(true);
    expect(got.find((r) => r.filePath === good)?.at.toISOString()).toBe("2026-01-02T03:04:05.000Z");

    // A second run finds nothing new.
    await importMailboxFiles(extId, NUM);
    expect(await rows()).toHaveLength(3);
  });

  it("shares one in-flight import per extension", async () => {
    wav("7731-a.wav");
    const p1 = importMailboxFiles(extId, NUM);
    const p2 = importMailboxFiles(extId, NUM);
    expect(p2).toBe(p1);
    await p1;
    expect(await rows()).toHaveLength(1);
    // Finished jobs are forgotten, so a later call starts a new one.
    const p3 = importMailboxFiles(extId, NUM);
    expect(p3).not.toBe(p1);
    await p3;
  });

  it("reads the legacy directory once when it is a symlink to the same volume", async () => {
    legacy.target = vmDir;
    wav("7731-same.wav");
    await importMailboxFiles(extId, NUM);
    expect((await rows()).map((r) => r.filePath)).toEqual([path.join(vmDir, "7731-same.wav")]);
  });

  it("also imports from a separate legacy directory, and skips a directory it cannot list", async () => {
    const other = realpathSync(mkdtempSync(path.join(tmpdir(), "vm-legacy-")));
    try {
      legacy.target = other;
      wav("7731-legacy.wav", 256, other);
      // Mailbox path exists but is a file: realpath works, readdir fails.
      rmSync(vmDir, { recursive: true });
      writeFileSync(vmDir, "not a dir");
      await importMailboxFiles(extId, NUM);
      expect((await rows()).map((r) => path.basename(r.filePath))).toEqual(["7731-legacy.wav"]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("collapses duplicate rows, keeping the one with a caller (then the oldest) and filling the caller from CDR", async () => {
    await addCdr("cov-vm-3.1", "905553334444");
    await db.insert(voicemails).values([
      // Group 1: the row with a caller wins even though it is newer.
      { extensionId: extId, filePath: "/a/7731-dup.wav", caller: null, at: new Date("2026-01-01T00:00:00Z") },
      { extensionId: extId, filePath: "/b/7731-DUP.wav", caller: "905551230000", at: new Date("2026-01-02T00:00:00Z") },
      // Group 2: no caller on either → oldest wins, caller filled from CDR.
      { extensionId: extId, filePath: "/b/7731-cov-vm-3.1.wav", caller: "-", at: new Date("2026-01-04T00:00:00Z") },
      { extensionId: extId, filePath: "/a/7731-cov-vm-3.1.wav", caller: null, at: new Date("2026-01-03T00:00:00Z") },
      // Group 3: no caller and none in CDR → left as is.
      { extensionId: extId, filePath: "/a/7731-lonely.wav", caller: null, at: new Date("2026-01-05T00:00:00Z") },
      // Group 4: already has its caller → not rewritten.
      { extensionId: extId, filePath: "/a/7731-cov-vm-3.1x.wav", caller: "905557770000", at: new Date("2026-01-06T00:00:00Z") },
    ]);
    await importMailboxFiles(extId, NUM);
    const got = (await rows()).map((r) => [r.filePath, r.caller]).sort();
    expect(got).toEqual(
      [
        ["/b/7731-DUP.wav", "905551230000"],
        ["/a/7731-cov-vm-3.1.wav", "905553334444"],
        ["/a/7731-lonely.wav", null],
        ["/a/7731-cov-vm-3.1x.wav", "905557770000"],
      ].sort(),
    );
  });
});
