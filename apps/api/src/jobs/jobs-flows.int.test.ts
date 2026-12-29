import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { callEvents, cdr, missedCalls, queues, recordings, trunks } from "../db/schema.js";
import {
  captureInterval,
  restoreSettings,
  setSettings,
  settle,
  snapshotSettings,
} from "../test/jobs-harness.js";
import { fetchQueueAvailableAgents, fetchQueueWaiting, fetchTrunkEndpointStatus } from "../lib/ami.js";
import { sendSmtpMail } from "../lib/smtp.js";
import { ari } from "../asterisk/ari.js";
import { runRecordingArchive, sftpPut, startArchiveJob, testSftpUri } from "./archive.js";
import { runNightlyBackup, startNightlyBackupJob } from "./nightly-backup.js";
import { originateQueueCallback, processQueueCallbacks } from "./queue-callback.js";
import { convertRecordingsToMp3 } from "./recording-convert.js";
import { config } from "../config.js";
import { startTrunkMonitorJob } from "./trunk-monitor.js";
import { sendSummaryReport, startSummaryEmailJob, summaryWindow } from "./summary-email.js";

/**
 * Job flows not covered by jobs.int / jobs2.int: SFTP archive (through stub
 * sftp / sshpass / pg_dump binaries on PATH, so the real spawn path runs),
 * trunk-down email, queue-callback originate failures, the nightly backup
 * branches and the summary schedule + report window.
 */

vi.mock("../lib/ami.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/ami.js")>();
  return {
    ...actual,
    fetchQueueWaiting: vi.fn(async () => 0),
    fetchQueueAvailableAgents: vi.fn(async () => 1),
    fetchTrunkEndpointStatus: vi.fn(async () => ({ status: "registered", latencyMs: 5 })),
  };
});
vi.mock("../lib/smtp.js", () => ({ sendSmtpMail: vi.fn(async () => undefined) }));

let snapshot: unknown;
let bin: string;
let work: string;
let log: string;
const origPath = process.env.PATH;
const recIds: string[] = [];
const queueIds: string[] = [];
const missedIds: string[] = [];
const trunkIds: string[] = [];
const cdrIds: string[] = [];
const eventIds: string[] = [];

function script(name: string, body: string) {
  const p = path.join(bin, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
}

beforeAll(async () => {
  snapshot = await snapshotSettings();
  bin = mkdtempSync(path.join(os.tmpdir(), "jobs-bin-"));
  // sftp: log argv and the batch file, exit with $FAKE_SFTP_EXIT.
  script(
    "sftp",
    [
      'echo "SFTP $*" >> "$FAKE_LOG"',
      'while [ $# -gt 0 ]; do if [ "$1" = "-b" ]; then cat "$2" >> "$FAKE_LOG"; fi; shift; done',
      'if [ "${FAKE_SFTP_EXIT:-0}" != 0 ]; then echo "Permission denied" >&2; fi',
      'exit "${FAKE_SFTP_EXIT:-0}"',
    ].join("\n"),
  );
  // sshpass -e <cmd...>: log the password it was handed, then run the command.
  script("sshpass", ['echo "SSHPASS=$SSHPASS" >> "$FAKE_LOG"', "shift", 'exec "$@"'].join("\n"));
  // ffmpeg ... <out>: write the output, then (on request) lock the directory
  // so the job cannot delete the source.
  script(
    "ffmpeg",
    [
      'for last; do :; done',
      'echo "mp3" > "$last"',
      'if [ -n "$FAKE_FFMPEG_LOCK" ]; then chmod 555 "$(dirname "$last")"; fi',
    ].join("\n"),
  );
  // pg_dump <url> -f <file>
  script(
    "pg_dump",
    [
      'if [ "${FAKE_PGDUMP_EXIT:-0}" != 0 ]; then echo "connection refused" >&2; exit 1; fi',
      'echo "-- dump" > "$3"',
    ].join("\n"),
  );
});

afterAll(async () => {
  process.env.PATH = origPath;
  rmSync(bin, { recursive: true, force: true });
  await restoreSettings(snapshot);
  await db.$client.end();
});

beforeEach(async () => {
  work = mkdtempSync(path.join(os.tmpdir(), "jobs-work-"));
  log = path.join(work, "calls.log");
  writeFileSync(log, "");
  process.env.FAKE_LOG = log;
  process.env.PATH = `${bin}${path.delimiter}${origPath}`;
  delete process.env.FAKE_SFTP_EXIT;
  delete process.env.FAKE_PGDUMP_EXIT;
  await setSettings({});
  vi.mocked(sendSmtpMail).mockReset().mockResolvedValue(undefined as never);
  vi.mocked(fetchTrunkEndpointStatus).mockReset().mockResolvedValue({ status: "registered", latencyMs: 5 });
  vi.mocked(fetchQueueWaiting).mockReset().mockResolvedValue(0);
  vi.mocked(fetchQueueAvailableAgents).mockReset().mockResolvedValue(1);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.env.PATH = origPath;
  if (recIds.length) await db.delete(recordings).where(inArray(recordings.id, recIds.splice(0)));
  if (missedIds.length) await db.delete(missedCalls).where(inArray(missedCalls.id, missedIds.splice(0)));
  if (queueIds.length) await db.delete(queues).where(inArray(queues.id, queueIds.splice(0)));
  if (trunkIds.length) await db.delete(trunks).where(inArray(trunks.id, trunkIds.splice(0)));
  if (cdrIds.length) await db.delete(cdr).where(inArray(cdr.id, cdrIds.splice(0)));
  if (eventIds.length) await db.delete(callEvents).where(inArray(callEvents.id, eventIds.splice(0)));
  rmSync(work, { recursive: true, force: true });
});

const calls = () => readFileSync(log, "utf8");

async function seedRecording(name: string) {
  const file = path.join(work, name);
  writeFileSync(file, "RIFF-audio");
  const [row] = await db
    .insert(recordings)
    .values({ callId: `arch-${name}-${Date.now()}`, filePath: file, archived: false })
    .returning();
  recIds.push(row.id);
  return row;
}

async function isArchived(id: string) {
  const [row] = await db.select().from(recordings).where(eq(recordings.id, id));
  return row?.archived;
}

// ------------------------------------------------------------------ archive

describe("sftpPut", () => {
  it("uses key-based sftp with a quoted batch put into the decoded remote dir", async () => {
    const file = path.join(work, "a b.wav");
    writeFileSync(file, "x");
    await sftpPut(file, "sftp://backup@nas.local:2222/My%20Backups/");
    const out = calls();
    expect(out).toMatch(/SFTP -P 2222 -oBatchMode=no -b \S+ backup@nas\.local/);
    expect(out).toContain(`put "${file}" "/My Backups/a b.wav"`);
    expect(out).toContain("bye");
    expect(out).not.toContain("SSHPASS");
    // The batch file is removed afterwards.
    const batch = /-b (\S+)/.exec(out)![1]!;
    expect(await settle(async () => !existsSync(batch))).toBe(true);
  });

  it("defaults to root@host:22 and the remote root", async () => {
    const file = path.join(work, "r.wav");
    writeFileSync(file, "x");
    await sftpPut(file, "sftp://nas.local");
    expect(calls()).toMatch(/SFTP -P 22 .* root@nas\.local/);
    expect(calls()).toContain(`put "${file}" "/r.wav"`);
  });

  it("hands a URI password to sshpass through the environment, never argv", async () => {
    const file = path.join(work, "p.wav");
    writeFileSync(file, "x");
    await sftpPut(file, "sftp://u:p%40ss@nas.local/dir");
    const out = calls();
    expect(out).toContain("SSHPASS=p@ss");
    expect(out).not.toMatch(/SFTP .*p@ss/);
  });

  it("rejects with sftp's stderr when the upload fails", async () => {
    process.env.FAKE_SFTP_EXIT = "3";
    const file = path.join(work, "f.wav");
    writeFileSync(file, "x");
    await expect(sftpPut(file, "sftp://nas.local/x")).rejects.toThrow("Permission denied");
  });

  it("explains a missing sshpass binary", async () => {
    process.env.PATH = "/nonexistent-bin";
    await expect(sftpPut("/tmp/x.wav", "sftp://u:pw@nas.local/x")).rejects.toThrow(/sshpass not installed/);
  });

  it("passes through a spawn error for plain sftp", async () => {
    process.env.PATH = "/nonexistent-bin";
    await expect(sftpPut("/tmp/x.wav", "sftp://nas.local/x")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    "https://nas.local/x",
    "not a uri",
    "sftp://nas.local/%ZZ",
    "sftp://nas.local/x%0A!rm%20-rf%20~",
    'sftp://nas.local/x%22y',
  ])("refuses %s", async (uri) => {
    await expect(sftpPut("/tmp/x.wav", uri)).rejects.toThrow("Invalid SFTP URI");
    expect(calls()).toBe("");
  });

  it("refuses a local path that would break the quoted batch line", async () => {
    await expect(sftpPut('/tmp/evil".wav', "sftp://nas.local/x")).rejects.toThrow(/Unsupported/);
  });
});

describe("testSftpUri", () => {
  it("reports ok after a successful probe upload", async () => {
    expect(await testSftpUri("sftp://nas.local/probe")).toEqual({ ok: true });
    expect(calls()).toMatch(/put ".*monosip-sftp-probe-.*\.txt" "\/probe\/monosip-sftp-probe-/);
  });

  it("reports the error when the probe fails", async () => {
    process.env.FAKE_SFTP_EXIT = "1";
    expect(await testSftpUri("sftp://nas.local/probe")).toEqual({ ok: false, error: expect.stringContaining("Permission denied") });
  });

  it("rejects an invalid URI without spawning", async () => {
    expect(await testSftpUri("ftp://nas.local")).toEqual({ ok: false, error: "Invalid SFTP URI" });
    expect(calls()).toBe("");
  });
});

describe("runRecordingArchive with SFTP", () => {
  it("copies to the archive path and uploads each recording, then marks it archived", async () => {
    const rec = await seedRecording("call-1.wav");
    const dest = path.join(work, "nas");
    await setSettings({ recordingArchivePath: dest, recordingArchiveSftp: "sftp://nas.local/rec" });
    const n = await runRecordingArchive();
    expect(n).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(dest, "call-1.wav"))).toBe(true);
    expect(calls()).toContain(`put "${rec.filePath}" "/rec/call-1.wav"`);
    expect(await isArchived(rec.id)).toBe(true);
  });

  it("SFTP-only: a failed upload leaves the recording pending for the next run", async () => {
    const rec = await seedRecording("call-2.wav");
    await setSettings({ recordingArchiveSftp: "sftp://nas.local/rec" });
    process.env.FAKE_SFTP_EXIT = "1";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await runRecordingArchive();
    expect(await isArchived(rec.id)).toBe(false);
    expect(warn).toHaveBeenCalledWith("[archive] failed", rec.id, expect.stringContaining("Permission denied"));
  });

  it("startArchiveJob runs at once and on its interval, swallowing failures", async () => {
    const rec = await seedRecording("call-3.wav");
    await setSettings({ recordingArchiveSftp: "sftp://nas.local/rec" });
    const cap = captureInterval();
    startArchiveJob(1234);
    cap.restore();
    expect(cap.period()).toBe(1234);
    expect(await settle(async () => (await isArchived(rec.id)) === true)).toBe(true);

    // A run that throws (settings unreadable) only warns.
    await setSettings({ securityLoginMaxRetry: 9999 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cap.tick()();
    expect(await settle(async () => warn.mock.calls.some((c) => c[0] === "[archive]"))).toBe(true);
  });
});

// ---------------------------------------------------------- nightly backup

describe("runNightlyBackup branches", () => {
  const stamp = () => new Date().toISOString().slice(0, 10);

  it("uses BACKUP_ARCHIVE_PATH when no archive path is configured, and writes a pg_dump", async () => {
    const dir = path.join(work, "env-backups");
    vi.stubEnv("BACKUP_ARCHIVE_PATH", dir);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runNightlyBackup();
    expect(existsSync(path.join(dir, `monosip-settings-${stamp()}.json`))).toBe(true);
    expect(readFileSync(path.join(dir, `monosip-db-${stamp()}.sql`), "utf8")).toContain("-- dump");
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes("monosip-db-"))).toBe(true);
    const json = JSON.parse(readFileSync(path.join(dir, `monosip-settings-${stamp()}.json`), "utf8"));
    for (const e of json.extensions as Array<Record<string, unknown>>) {
      expect(e.sipSecretEnc).toBeUndefined();
      expect(e.portalPasswordHash).toBeUndefined();
    }
  });

  it("falls back to <uploads>/backups when neither setting nor env names a path", async () => {
    vi.stubEnv("BACKUP_ARCHIVE_PATH", "");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runNightlyBackup();
    const file = path.join(config.uploadsDir, "backups", `monosip-settings-${stamp()}.json`);
    expect(existsSync(file)).toBe(true);
    rmSync(file, { force: true });
    rmSync(path.join(config.uploadsDir, "backups", `monosip-db-${stamp()}.sql`), { force: true });
  });

  it("warns with pg_dump's stderr when the dump fails, but still keeps the JSON", async () => {
    const dir = path.join(work, "fail-backups");
    await setSettings({ recordingArchivePath: dir });
    process.env.FAKE_PGDUMP_EXIT = "1";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await runNightlyBackup();
    expect(warn).toHaveBeenCalledWith("[backup] pg_dump skipped/failed:", expect.stringContaining("connection refused"));
    expect(existsSync(path.join(dir, `monosip-settings-${stamp()}.json`))).toBe(true);
  });

  it("uploads the settings JSON over SFTP when configured", async () => {
    const dir = path.join(work, "sftp-backups");
    await setSettings({ recordingArchivePath: dir, recordingArchiveSftp: "sftp://nas.local/bk" });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runNightlyBackup();
    expect(calls()).toContain(`"/bk/monosip-settings-${stamp()}.json"`);
  });

  it("keeps going when the SFTP upload fails", async () => {
    const dir = path.join(work, "sftp-fail");
    await setSettings({ recordingArchivePath: dir, recordingArchiveSftp: "sftp://nas.local/bk" });
    process.env.FAKE_SFTP_EXIT = "1";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(runNightlyBackup()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[backup] SFTP upload failed:", expect.stringContaining("Permission denied"));
  });

  it("the scheduled run fires at 02:05 and then daily, swallowing failures", async () => {
    // An unusable archive path makes each run reject; only a warning may result.
    const blocker = path.join(work, "blocker");
    writeFileSync(blocker, "file, not dir");
    await setSettings({ recordingArchivePath: path.join(blocker, "sub") });
    vi.useFakeTimers({ now: new Date(2026, 5, 15, 1, 0, 0), toFake: ["Date", "setTimeout", "setInterval"] });
    try {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      startNightlyBackupJob();
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(65 * 60_000); // 01:00 → 02:05
      expect(vi.getTimerCount()).toBe(1); // the daily interval replaced the timeout
      vi.useRealTimers();
      expect(await settle(async () => warn.mock.calls.some((c) => c[0] === "[backup]"))).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------- recording convert

describe("convertRecordingsToMp3 when the source cannot be deleted", () => {
  it("keeps the WAV but still points the row at the new MP3", async () => {
    if (process.getuid?.() === 0) return; // root ignores directory modes
    const dir = path.join(work, "locked");
    const { mkdirSync, utimesSync } = await import("node:fs");
    mkdirSync(dir);
    const wav = path.join(dir, "call.wav");
    writeFileSync(wav, "RIFF");
    const old = new Date(Date.now() - 3600_000);
    utimesSync(wav, old, old);
    const [row] = await db
      .insert(recordings)
      .values({ callId: `conv-${Date.now()}`, filePath: wav, archived: false })
      .returning();
    recIds.push(row.id);
    process.env.FAKE_FFMPEG_LOCK = "1";
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await convertRecordingsToMp3();
    } finally {
      delete process.env.FAKE_FFMPEG_LOCK;
      chmodSync(dir, 0o755);
    }
    expect(existsSync(wav)).toBe(true);
    const [after] = await db.select().from(recordings).where(eq(recordings.id, row.id));
    expect(after?.filePath).toBe(path.join(dir, "call.mp3"));
    expect(after?.sizeBytes).toBe(4);
  });
});

// ---------------------------------------------------------- trunk monitor

describe("startTrunkMonitorJob alerts", () => {
  async function seedTrunk(name: string) {
    const [row] = await db
      .insert(trunks)
      .values({ name, host: "h.test", port: 5060, enabled: true })
      .returning();
    trunkIds.push(row.id);
    return row;
  }

  function statusFor(trunkId: string, seq: string[]) {
    let i = 0;
    vi.mocked(fetchTrunkEndpointStatus).mockImplementation(async (endpoint: string) =>
      endpoint === `trunk_${trunkId.slice(0, 8)}`
        ? { status: seq[Math.min(i++, seq.length - 1)]!, latencyMs: null }
        : { status: "registered", latencyMs: 1 },
    );
  }

  it("emails once when a trunk that was up goes down, and raises a live alert", async () => {
    const t = await seedTrunk(`Carrier-${Date.now()}`);
    await setSettings({ smtpHost: "smtp.test", smtpTo: "noc@test.local" });
    statusFor(t.id, ["registered", "unreachable", "unreachable"]);
    const alerts: unknown[] = [];
    const onAlert = (a: unknown) => alerts.push(a);
    ari.on("alert", onAlert);
    try {
      const cap = captureInterval();
      startTrunkMonitorJob(60_000);
      cap.restore();
      const row = async () => (await db.select().from(trunks).where(eq(trunks.id, t.id)))[0];
      expect(await settle(async () => (await row())?.status === "up")).toBe(true);

      cap.tick()();
      expect(await settle(async () => (await row())?.status === "down")).toBe(true);
      expect(await settle(async () => vi.mocked(sendSmtpMail).mock.calls.length === 1)).toBe(true);
      const [cfg, subject, body] = vi.mocked(sendSmtpMail).mock.calls[0]!;
      expect(cfg).toMatchObject({ host: "smtp.test", to: "noc@test.local" });
      expect(subject).toBe(`MonoSIP trunk down: ${t.name}`);
      expect(body).toContain("AMI: unreachable");
      expect(alerts).toContainEqual({ kind: "trunk.down", trunkId: t.id, name: t.name });

      // Still down: no second email, no second alert.
      cap.tick()();
      await new Promise((r) => setTimeout(r, 300));
      expect(vi.mocked(sendSmtpMail)).toHaveBeenCalledTimes(1);
      expect(alerts.filter((a) => (a as { trunkId: string }).trunkId === t.id)).toHaveLength(1);
    } finally {
      ari.off("alert", onAlert);
    }
  });

  it("only warns when the email cannot be sent", async () => {
    const t = await seedTrunk(`Flaky-${Date.now()}`);
    await setSettings({ smtpHost: "smtp.test", smtpTo: "noc@test.local" });
    statusFor(t.id, ["registered", "unavailable"]);
    vi.mocked(sendSmtpMail).mockRejectedValue(new Error("relay refused"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cap = captureInterval();
    startTrunkMonitorJob(60_000);
    cap.restore();
    expect(
      await settle(async () => (await db.select().from(trunks).where(eq(trunks.id, t.id)))[0]?.status === "up"),
    ).toBe(true);
    cap.tick()();
    expect(
      await settle(async () => warn.mock.calls.some((c) => c[0] === "[trunk-monitor] email failed" && c[1] === "relay refused")),
    ).toBe(true);
  });

  it("logs and survives an AMI failure for the whole run", async () => {
    await seedTrunk(`Broken-${Date.now()}`);
    vi.mocked(fetchTrunkEndpointStatus).mockRejectedValue(new Error("ami socket closed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cap = captureInterval();
    startTrunkMonitorJob(60_000);
    cap.restore();
    expect(
      await settle(async () => warn.mock.calls.some((c) => c[0] === "[trunk-monitor]" && c[1] === "ami socket closed")),
    ).toBe(true);
  });
});

// ---------------------------------------------------------- queue callback

describe("queue callback originate", () => {
  let num: string;
  beforeEach(() => {
    num = `98${String(Date.now()).slice(-4)}`;
  });

  async function seedQueue(callbackEnabled = true) {
    const [row] = await db.insert(queues).values({ name: `qcb${num}`, number: num, callbackEnabled }).returning();
    queueIds.push(row.id);
  }

  async function seedMissed(number: string, place: number | null, at: Date) {
    const [row] = await db
      .insert(missedCalls)
      .values({
        number,
        target: `qcb:${num}`,
        status: "pending",
        at,
        callbackCallId: place == null ? null : `place:${place}`,
      })
      .returning();
    missedIds.push(row.id);
    return row;
  }

  async function missed(id: string) {
    return (await db.select().from(missedCalls).where(eq(missedCalls.id, id)))[0]!;
  }

  it("dials the oldest of equal places first, and routes an external number through Local/", async () => {
    await seedQueue();
    const older = await seedMissed("05551234567", 2, new Date(Date.now() - 60_000));
    const newer = await seedMissed("05557654321", 2, new Date());
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "ch-1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(await processQueueCallbacks()).toBeGreaterThanOrEqual(1);
    const mine = fetchMock.mock.calls.map((c) => String((c as unknown[])[0])).filter((u) => u.includes(`extension=${num}`));
    expect(mine).toHaveLength(1);
    const url = new URL(mine[0]!);
    expect(url.searchParams.get("endpoint")).toBe("Local/05551234567@from-internal");
    expect(url.searchParams.get("callerId")).toBe(`Callback <${num}>`);
    expect((await missed(older.id)).status).toBe("returned");
    expect((await missed(older.id)).callbackCallId).toBe("ch-1");
    expect((await missed(newer.id)).status).toBe("pending");
  });

  it("dials an internal extension directly over PJSIP", async () => {
    await seedQueue();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    // No id in the reply still counts as originated.
    expect(await originateQueueCallback(num, "1203")).toBe("ok");
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
    expect(url.searchParams.get("endpoint")).toBe("PJSIP/1203");
    const init = (fetchMock.mock.calls[0] as unknown[])[1] as { headers: Record<string, string> };
    expect(init.headers.Authorization).toMatch(/^Basic /);
  });

  it("warns (but still dials) when called directly for a queue with callbacks off", async () => {
    await seedQueue(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "ch-9" }), { status: 200 })));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await originateQueueCallback(num, "1203")).toBe("ch-9");
    expect(warn).toHaveBeenCalledWith(`[qcb] queue ${num} callback disabled`);
  });

  it("an ARI error reply keeps the row pending with its place", async () => {
    await seedQueue();
    const row = await seedMissed("1204", 1, new Date());
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Allocation failed", { status: 500 })));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await processQueueCallbacks();
    expect(warn).toHaveBeenCalledWith("[qcb] originate failed", "Allocation failed");
    const after = await missed(row.id);
    expect(after.status).toBe("pending");
    expect(after.callbackCallId).toBe("place:1");
  });

  it("a network failure during originate puts the row back to pending instead of stranding it as calling", async () => {
    await seedQueue();
    const row = await seedMissed("1205", 3, new Date());
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed");
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(processQueueCallbacks()).resolves.toBeTypeOf("number");
    const after = await missed(row.id);
    expect(after.status).toBe("pending");
    expect(after.callbackCallId).toBe("place:3");
    expect(warn).toHaveBeenCalledWith("[qcb] originate error", "fetch failed");
  });

  it("a row without a saved place stays placeless after a failed originate", async () => {
    await seedQueue();
    const row = await seedMissed("1206", null, new Date());
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 503 })));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await processQueueCallbacks();
    const after = await missed(row.id);
    expect(after.status).toBe("pending");
    expect(after.callbackCallId).toBeNull();
  });
});

// ---------------------------------------------------------- summary email

describe("summaryWindow", () => {
  const now = new Date(2026, 6, 1, 6, 5, 0); // 1 July 06:05 local

  it("current daily window starts at local midnight with no end", () => {
    expect(summaryWindow("daily", false, now)).toEqual({ since: new Date(2026, 6, 1), until: null });
  });

  it("previous daily window is all of yesterday", () => {
    expect(summaryWindow("daily", true, now)).toEqual({
      since: new Date(2026, 5, 30),
      until: new Date(2026, 6, 1),
    });
  });

  it("current monthly window starts on the 1st", () => {
    expect(summaryWindow("monthly", false, new Date(2026, 6, 20, 9))).toEqual({
      since: new Date(2026, 6, 1),
      until: null,
    });
  });

  it("previous monthly window is the whole of last month, across a year boundary too", () => {
    expect(summaryWindow("monthly", true, now)).toEqual({
      since: new Date(2026, 5, 1),
      until: new Date(2026, 6, 1),
    });
    expect(summaryWindow("monthly", true, new Date(2027, 0, 1, 6, 5))).toEqual({
      since: new Date(2026, 11, 1),
      until: new Date(2027, 0, 1),
    });
  });
});

describe("sendSummaryReport for the previous period", () => {
  async function seedCdr(callId: string, startedAt: Date, disposition = "ANSWERED") {
    const [row] = await db
      .insert(cdr)
      .values({ callId, startedAt, direction: "inbound", disposition, duration: 1, billsec: 1 })
      .returning();
    cdrIds.push(row.id);
  }

  it("counts yesterday's calls and DTMF events only, and says where the period ends", async () => {
    await setSettings({ smtpHost: "smtp.test", smtpTo: "ops@test.local" });
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterdayNoon = new Date(today.getTime() - 12 * 3600_000);
    const tag = `prev-${Date.now()}`;
    await seedCdr(`${tag}-a`, yesterdayNoon);
    await seedCdr(`${tag}-b`, yesterdayNoon, "NO ANSWER");
    await seedCdr(`${tag}-today`, new Date(today.getTime() + 60_000));
    await seedCdr(`${tag}-old`, new Date(today.getTime() - 3 * 86400_000));
    const evs = await db
      .insert(callEvents)
      .values([
        { callId: `${tag}-a`, type: "ivr.dtmf", at: yesterdayNoon },
        { callId: `${tag}-a`, type: "ivr.enter", at: yesterdayNoon },
        { callId: `${tag}-today`, type: "ivr.dtmf", at: new Date(today.getTime() + 60_000) },
      ])
      .returning();
    eventIds.push(...evs.map((e) => e.id));

    await sendSummaryReport("daily", { previous: true });
    const [, , body, attachments] = vi.mocked(sendSmtpMail).mock.calls[0]!;
    // Other suites may leave CDRs behind; assert on the CSV rows we own.
    const csv = (attachments as Array<{ filename: string; buffer: Buffer }>)
      .find((a) => a.filename.endsWith(".csv"))!
      .buffer.toString("utf8");
    expect(csv).toContain(`${tag}-a,`);
    expect(csv).toContain(`${tag}-b,`);
    expect(csv).not.toContain(`${tag}-today`);
    expect(csv).not.toContain(`${tag}-old`);
    expect(body).toContain(`Period end: ${today.toISOString()}`);
    expect(body).toMatch(/IVR DTMF events: [1-9]/);
    const ymd = new Date(today.getTime() - 86400_000).toISOString().slice(0, 10);
    expect((attachments as Array<{ filename: string }>).map((a) => a.filename)).toContain(`monosip-daily-${ymd}.csv`);
  });

  it("logs the report when SMTP is not configured", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sendSummaryReport("monthly", { previous: true });
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes("monthly summary (log-only"))).toBe(true);
  });
});

describe("startSummaryEmailJob schedule", () => {
  it("sends yesterday's daily at 06:05, and last month's report on the 1st, once per day", async () => {
    // 1 July 05:00 local: the first tick (06:05) is a month boundary.
    await setSettings({ smtpHost: "smtp.test", smtpTo: "ops@test.local" });
    vi.useFakeTimers({ now: new Date(2026, 6, 1, 5, 0, 0), toFake: ["Date", "setTimeout", "setInterval"] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      startSummaryEmailJob();
      expect(logSpy).toHaveBeenCalledWith("[report] next summary in 65 min (local 06:05)");
      vi.advanceTimersByTime(65 * 60_000);
      vi.useRealTimers();
      expect(await settle(async () => vi.mocked(sendSmtpMail).mock.calls.length === 2)).toBe(true);
      const subjects = vi.mocked(sendSmtpMail).mock.calls.map((c) => c[1]).sort();
      expect(subjects).toEqual(["MonoSIP daily summary", "MonoSIP monthly summary"]);
      const bodies = vi.mocked(sendSmtpMail).mock.calls.map((c) => String(c[2]));
      expect(bodies.every((b) => b.includes("Period end:"))).toBe(true);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("the daily tick on a normal day skips the monthly report", async () => {
    await setSettings({ smtpHost: "smtp.test", smtpTo: "ops@test.local" });
    vi.useFakeTimers({ now: new Date(2026, 6, 14, 7, 0, 0), toFake: ["Date", "setTimeout", "setInterval"] });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      startSummaryEmailJob();
      vi.advanceTimersByTime(23 * 3600_000 + 5 * 60_000); // next day 06:05
      vi.useRealTimers();
      expect(await settle(async () => vi.mocked(sendSmtpMail).mock.calls.length === 1)).toBe(true);
      expect(vi.mocked(sendSmtpMail).mock.calls[0]![1]).toBe("MonoSIP daily summary");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("a failing report run only warns", async () => {
    await setSettings({ securityLoginMaxRetry: 9999 }); // SettingsSchema rejects → the run throws
    vi.useFakeTimers({ now: new Date(2026, 6, 1, 6, 0, 0), toFake: ["Date", "setTimeout", "setInterval"] });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      startSummaryEmailJob();
      vi.advanceTimersByTime(5 * 60_000);
      vi.useRealTimers();
      expect(await settle(async () => warn.mock.calls.filter((c) => c[0] === "[report]").length === 2)).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

