import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";

/**
 * seed() edge cases on a database of its own (`<test db>_seedcov`): a settings
 * row whose JSON is not an object, and a Main IVR menu node without a prompt.
 * Same isolation as cli-scripts.int.test.ts (seed touches every table).
 */

const baseUrl = process.env.DATABASE_URL!;
const dbName = `${new URL(baseUrl).pathname.slice(1)}_seedcov`;
const url = (() => {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
})();

let raw: pg.Client;
let work: string;
let logs: string[];
const pools: Array<{ end: () => Promise<void> }> = [];

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: baseUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function load() {
  vi.stubEnv("DATABASE_URL", url);
  vi.resetModules();
  const client = await import("./client.js");
  pools.push(client.pool);
  const s = await import("./schema.js");
  const mod = await import("./seed.js");
  return { db: client.db, s, mod };
}

beforeAll(async () => {
  await admin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await c.query(`CREATE DATABASE "${dbName}"`);
  });
  raw = new pg.Client({ connectionString: url });
  await raw.connect();
  vi.stubEnv("DATABASE_URL", url);
  vi.resetModules();
  const migrate = await import("./migrate.js");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await migrate.main();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
}, 60_000);

afterAll(async () => {
  await raw.end();
  await admin((c) => c.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`));
});

beforeEach(async () => {
  const { rows } = await raw.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE '%migrations%'",
  );
  await raw.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  work = mkdtempSync(path.join(os.tmpdir(), "seedcov-"));
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv("MONOSIP_ASTERISK_CLI_RELOAD", "0");
  vi.stubEnv("MONOSIP_LAB_SEED", "");
  // Unwritable config dir: the Asterisk write fails fast and offline
  const blocker = path.join(work, "blocker");
  writeFileSync(blocker, "");
  vi.stubEnv("ASTERISK_CONFIG_DIR", path.join(blocker, "asterisk"));
});

afterEach(async () => {
  for (const p of pools.splice(0)) await p.end().catch(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(work, { recursive: true, force: true });
});

describe("seed edge cases", () => {
  it("a settings row that is not a JSON object is left alone (no patch, no crash)", async () => {
    await raw.query(`INSERT INTO settings (id, data) VALUES (1, '"legacy"'::jsonb)`);
    await raw.query("INSERT INTO extensions (number, name, sip_secret_enc) VALUES ('555', 'E', 'x:y:z')");
    const { mod } = await load();
    await mod.seed();
    const { rows } = await raw.query("SELECT data FROM settings WHERE id = 1");
    expect(rows[0].data).toBe("legacy");
    expect(logs).toContain("Lab demo marker set (extensions already present; not re-adding samples)");
    expect(logs).toContain("Seed complete");
  }, 60_000);

  it("a Main IVR menu without a prompt is not rewritten", async () => {
    const draft = { nodes: [{ id: "menu1", type: "menu", data: {} }], edges: [] };
    await raw.query("INSERT INTO flows (name, extension_number, draft_json) VALUES ('Main IVR', '900', $1)", [
      JSON.stringify(draft),
    ]);
    const { db, s, mod } = await load();
    await mod.seed();
    const [f] = await db.select().from(s.flows);
    expect(f?.draftJson).toEqual(draft);
    expect(await db.select().from(s.flowVersions)).toEqual([]);
    // the lab demo created a schedule; the default route goes through it
    const [route] = await db.select().from(s.inboundRoutes);
    const [sched] = await db.select().from(s.schedules);
    expect(route).toMatchObject({ did: "default", destType: "schedule", destId: sched!.id });
  }, 60_000);
});
