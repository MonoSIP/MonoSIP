import { describe, expect, it } from "vitest";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as s from "./schema.js";

/**
 * Every foreign key in the Drizzle schema resolves to the intended parent
 * table/column with the intended ON DELETE rule. The migrations are plain SQL,
 * so nothing else ever evaluates these `references(() => …)` callbacks.
 */

const fk = (table: PgTable) =>
  getTableConfig(table).foreignKeys.map((f) => {
    const r = f.reference();
    return {
      columns: r.columns.map((c) => c.name),
      parent: getTableConfig(r.foreignTable).name,
      parentColumns: r.foreignColumns.map((c) => c.name),
      onDelete: f.onDelete,
    };
  });

const one = (column: string, parent: string, onDelete = "cascade") => [
  { columns: [column], parent, parentColumns: ["id"], onDelete },
];

describe("schema foreign keys", () => {
  it.each([
    ["extension_forwarding", s.extensionForwarding, one("extension_id", "extensions")],
    ["devices", s.devices, one("extension_id", "extensions")],
    ["queue_members", s.queueMembers, [...one("queue_id", "queues"), ...one("extension_id", "extensions")]],
    ["schedule_ranges", s.scheduleRanges, one("schedule_id", "schedules")],
    ["flow_versions", s.flowVersions, one("flow_id", "flows")],
    ["recording_access_log", s.recordingAccessLog, one("recording_id", "recordings")],
    ["voicemails", s.voicemails, one("extension_id", "extensions")],
    ["announce_calls", s.announceCalls, one("api_key_id", "api_keys")],
    ["widget_sessions", s.widgetSessions, one("widget_id", "web_widgets")],
    ["widget_daily_stats", s.widgetDailyStats, one("widget_id", "web_widgets")],
  ] as const)("%s", (_name, table, expected) => {
    expect(fk(table as PgTable)).toEqual(expect.arrayContaining(expected as unknown[]));
    expect(fk(table as PgTable)).toHaveLength(expected.length);
  });

  it("ring_group_members references both its group and the extension", () => {
    expect(fk(s.ringGroupMembers)).toEqual(
      expect.arrayContaining([...one("ring_group_id", "ring_groups"), ...one("extension_id", "extensions")]),
    );
  });

  it("holidays keep an optional schedule link", () => {
    const [h] = fk(s.holidays);
    expect(h).toMatchObject({ columns: ["schedule_id"], parent: "schedules", parentColumns: ["id"] });
    expect(getTableConfig(s.holidays).columns.find((c) => c.name === "schedule_id")?.notNull).toBe(false);
  });
});
