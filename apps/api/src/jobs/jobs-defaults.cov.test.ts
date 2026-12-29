import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Background jobs on an install with no settings row (row?.data ?? {} → schema
 * defaults), and the queue-callback ordering of rows without a saved place.
 * The DB is a table-keyed fake; AMI, SMTP and pg_dump are doubles.
 */

const state = vi.hoisted(() => ({
  tables: new Map<unknown, unknown[]>(),
  deleteResult: undefined as unknown,
  updates: [] as unknown[],
}));

vi.mock("../db/client.js", () => {
  const select = () => {
    let rows: unknown[] = [];
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        rows = state.tables.get(t) ?? [];
        return chain;
      },
      where: () => chain,
      limit: () => chain,
      then: (res: (v: unknown[]) => void) => Promise.resolve(rows).then(res),
    };
    return chain;
  };
  const update = () => ({
    set: (v: unknown) => {
      state.updates.push(v);
      return { where: async () => undefined };
    },
  });
  const del = () => ({ where: async () => state.deleteResult });
  return { db: { select, update, delete: del }, pool: {} };
});

const ami = vi.hoisted(() => ({
  waiting: vi.fn(async (_q: string) => 0),
  available: vi.fn(async (_q: string) => 0),
}));
vi.mock("../lib/ami.js", () => ({
  fetchQueueWaiting: ami.waiting,
  fetchQueueAvailableAgents: ami.available,
}));

const smtp = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../lib/smtp.js", () => ({ sendSmtpMail: smtp }));

vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  // pg_dump binary missing
  spawn: vi.fn(() => {
    const p = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    setImmediate(() => p.emit("error", Object.assign(new Error("spawn pg_dump ENOENT"), { code: "ENOENT" })));
    return p;
  }),
}));

import { missedCalls, queues } from "../db/schema.js";
import { processQueueCallbacks } from "./queue-callback.js";
import { pruneExpiredSessions, runRecordingRetention } from "./retention.js";
import { runRecordingArchive } from "./archive.js";
import { sendSummaryReport } from "./summary-email.js";
import { runNightlyBackup } from "./nightly-backup.js";

let logs: string[];

beforeEach(() => {
  state.tables = new Map();
  state.deleteResult = undefined;
  state.updates = [];
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ami.waiting.mockClear();
  ami.available.mockClear();
  smtp.mockClear();
});

describe("processQueueCallbacks ordering", () => {
  it("keeps only pending qcb rows; saved places first, then rows without a place by time", async () => {
    const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 10, m));
    state.tables.set(missedCalls, [
      { id: "late", status: "pending", target: "qcb:601", callbackCallId: null, at: at(3), number: "1" },
      { id: "early", status: "pending", target: "qcb:602", callbackCallId: "junk", at: at(1), number: "2" },
      { id: "placed", status: "pending", target: "qcb:603", callbackCallId: "place:2", at: at(5), number: "3" },
      { id: "plain", status: "pending", target: null, callbackCallId: null, at: at(0), number: "4" },
      { id: "done", status: "returned", target: "qcb:604", callbackCallId: null, at: at(0), number: "5" },
    ]);
    state.tables.set(queues, [{ number: "60x", callbackEnabled: true }]);
    await expect(processQueueCallbacks()).resolves.toBe(0);
    expect(ami.waiting.mock.calls.map((c) => c[0])).toEqual(["603", "602", "601"]);
    // no agent free: nothing was claimed
    expect(state.updates).toEqual([]);
  });
});

describe("retention", () => {
  it.each([[undefined], [{ rowCount: null }]])("session prune result %j counts as 0", async (res) => {
    state.deleteResult = res;
    await expect(pruneExpiredSessions()).resolves.toBe(0);
    expect(logs).toEqual([]);
  });

  it("no settings row: 12-month default, nothing to delete", async () => {
    await expect(runRecordingRetention()).resolves.toBe(0);
  });
});

describe("archive without a settings row or env", () => {
  it("does nothing", async () => {
    vi.stubEnv("RECORDING_ARCHIVE_PATH", "");
    vi.stubEnv("RECORDING_ARCHIVE_SFTP", "");
    await expect(runRecordingArchive()).resolves.toBe(0);
  });
});

describe("summary report without a settings row", () => {
  it("logs the summary instead of mailing it", async () => {
    await sendSummaryReport("daily");
    expect(smtp).not.toHaveBeenCalled();
    expect(logs.some((l) => l.startsWith("[report] daily summary (log-only, no SMTP)"))).toBe(true);
  });
});

describe("nightly backup without a settings row", () => {
  it("writes the settings JSON to BACKUP_ARCHIVE_PATH and skips a missing pg_dump", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nb-cov-"));
    try {
      vi.stubEnv("BACKUP_ARCHIVE_PATH", dir);
      await runNightlyBackup();
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^monosip-settings-\d{4}-\d{2}-\d{2}\.json$/);
      const json = JSON.parse(readFileSync(path.join(dir, files[0]!), "utf8"));
      expect(json).toMatchObject({ settings: [], trunks: [], extensions: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
