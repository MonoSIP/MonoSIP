import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { and, eq } from "drizzle-orm";
import { scryptVerify } from "../lib/crypto.js";

/**
 * The operator CLIs (migrate, seed, reset-admin-password, rotate-encryption-key)
 * run against a database of their own (`<test db>_cli`), created empty for
 * this file: seed's lab demo only happens on an empty extension table, and
 * reset-admin rewrites *every* admin, so neither may touch the shared test DB.
 *
 * Each case re-imports the module graph with DATABASE_URL pointed at that
 * database (config.ts and db/client.ts read it at import).
 */

const baseUrl = process.env.DATABASE_URL!;
const cliDbName = `${new URL(baseUrl).pathname.slice(1)}_cli`;
const cliUrl = (() => {
  const u = new URL(baseUrl);
  u.pathname = `/${cliDbName}`;
  return u.toString();
})();

let raw: pg.Client;
let work: string;
type Loaded = {
  db: typeof import("./client.js")["db"];
  pool: typeof import("./client.js")["pool"];
  s: typeof import("./schema.js");
};
const pools: Array<Loaded["pool"]> = [];

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: baseUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Fresh module graph bound to the CLI database. */
async function load<M>(spec: string): Promise<Loaded & { mod: M }> {
  vi.stubEnv("DATABASE_URL", cliUrl);
  vi.resetModules();
  const client = await import("./client.js");
  const s = await import("./schema.js");
  const mod = (await import(spec)) as M;
  pools.push(client.pool);
  return { db: client.db, pool: client.pool, s, mod };
}

async function truncateAll() {
  const { rows } = await raw.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  if (rows.length) {
    await raw.query(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  }
}

let logs: string[];
let warns: string[];

beforeAll(async () => {
  await admin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${cliDbName}" WITH (FORCE)`);
    await c.query(`CREATE DATABASE "${cliDbName}"`);
  });
  raw = new pg.Client({ connectionString: cliUrl });
  await raw.connect();
});

afterAll(async () => {
  await raw.end();
  await admin((c) => c.query(`DROP DATABASE IF EXISTS "${cliDbName}" WITH (FORCE)`));
});

beforeEach(() => {
  work = mkdtempSync(path.join(os.tmpdir(), "cli-"));
  logs = [];
  warns = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warns.push(a.map(String).join(" ")));
  // seed.ts sets this for its own config write; keep it scoped to the test.
  vi.stubEnv("MONOSIP_ASTERISK_CLI_RELOAD", "0");
  // Point the Asterisk config write at a path that cannot be created (fast,
  // offline). One seed case below opts into a real directory.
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

// ---------------------------------------------------------------- migrate

describe("migrate", () => {
  it("creates the schema on an empty database", async () => {
    const { mod } = await load<typeof import("./migrate.js")>("./migrate.js");
    await mod.main();
    const { rows } = await raw.query("SELECT to_regclass('public.admins') AS t, to_regclass('public.settings') AS s");
    expect(rows[0]).toEqual({ t: "admins", s: "settings" });
    expect(logs[0]).toMatch(/^Running migrations from .*drizzle$/);
    expect(logs).toContain("Migrations complete");
  });

  it("is a no-op when everything is applied", async () => {
    const { mod } = await load<typeof import("./migrate.js")>("./migrate.js");
    await expect(mod.main()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------- seed

describe("seed", () => {
  type SeedMod = typeof import("./seed.js");
  beforeEach(truncateAll);

  it("fresh install: admin, default settings and the one-time lab demo", async () => {
    vi.stubEnv("ADMIN_EMAIL", "first@test.local");
    vi.stubEnv("ADMIN_PASSWORD", "first-pass-1");
    vi.stubEnv("MONOSIP_LAB_SEED", "");
    const asteriskDir = path.join(work, "asterisk");
    vi.stubEnv("ASTERISK_CONFIG_DIR", asteriskDir);
    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();

    const [a] = await db.select().from(s.admins);
    expect(a?.email).toBe("first@test.local");
    expect(scryptVerify("first-pass-1", a!.passwordHash)).toBe(true);
    expect(logs).toContain("Admin: first@test.local / first-pass-1");

    const [settingsRow] = await db.select().from(s.settings);
    expect(settingsRow?.data).toMatchObject({
      companyName: "MonoSIP",
      securityLoginMaxRetry: 8,
      labDemoSeeded: true,
    });

    const exts = await db.select().from(s.extensions);
    expect(exts.map((e) => e.number).sort()).toEqual(["100", "101", "102", "103"]);
    expect(exts.every((e) => e.portalEnabled && e.sipSecretEnc.split(":").length === 3)).toBe(true);
    const ext101 = exts.find((e) => e.number === "101")!;
    expect(scryptVerify("portal101", ext101.portalPasswordHash!)).toBe(true);

    const [rg] = await db.select().from(s.ringGroups);
    expect(rg).toMatchObject({ number: "200", strategy: "ringall" });
    expect(await db.select().from(s.ringGroupMembers)).toHaveLength(2);
    const [q] = await db.select().from(s.queues);
    expect(q).toMatchObject({ number: "300", strategy: "rrmemory" });
    expect(await db.select().from(s.queueMembers)).toHaveLength(3);
    const [sched] = await db.select().from(s.schedules);
    // Open hours go to the demo queue itself, not to a queue destination with no queue.
    expect(sched).toMatchObject({ openDestType: "queue", openDestId: q!.id });
    expect(await db.select().from(s.scheduleRanges)).toHaveLength(15);

    const [flow] = await db.select().from(s.flows);
    expect(flow).toMatchObject({ name: "Main IVR", extensionNumber: "900" });
    const [ver] = await db.select().from(s.flowVersions);
    expect(flow?.publishedVersionId).toBe(ver?.id);
    expect(ver?.version).toBe(1);

    const [route] = await db.select().from(s.inboundRoutes);
    expect(route).toMatchObject({ did: "default", destType: "schedule", destId: sched!.id });

    expect(await db.select().from(s.trunks)).toEqual([]);
    expect(logs.some((l) => l.startsWith("No SIP trunks yet"))).toBe(true);
    expect(logs).toContain("Seed complete");
  }, 60_000);

  it("a second run changes nothing and never re-adds deleted demo users", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "");
    let m = await load<SeedMod>("./seed.js");
    await m.mod.seed();
    await m.db.delete(m.s.extensions).where(eq(m.s.extensions.number, "103"));
    logs.length = 0;

    m = await load<SeedMod>("./seed.js");
    await m.mod.seed();
    expect(logs.some((l) => l.startsWith("Admin:"))).toBe(false);
    expect(logs).toContain("Lab demo already applied (labDemoSeeded) — not re-adding deleted sample users");
    expect((await m.db.select().from(m.s.extensions)).map((e) => e.number).sort()).toEqual(["100", "101", "102"]);
    expect(await m.db.select().from(m.s.admins)).toHaveLength(1);
    expect(warns.some((w) => w.startsWith("Asterisk config write skipped:"))).toBe(true);
  }, 60_000);

  it("MONOSIP_LAB_SEED=0 skips the demo users entirely", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "0");
    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();
    expect(logs).toContain("Skipping lab demo users (MONOSIP_LAB_SEED=0)");
    expect(await db.select().from(s.extensions)).toEqual([]);
    const [row] = await db.select().from(s.settings);
    expect((row?.data as Record<string, unknown>).labDemoSeeded).toBeUndefined();
  }, 60_000);

  it("MONOSIP_LAB_SEED=false is the same opt-out", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "false");
    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();
    expect(await db.select().from(s.extensions)).toEqual([]);
  }, 60_000);

  it("MONOSIP_LAB_SEED=1 also inserts the disabled example trunk, once", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "1");
    let m = await load<SeedMod>("./seed.js");
    await m.mod.seed();
    const trunks = await m.db.select().from(m.s.trunks);
    expect(trunks).toHaveLength(1);
    expect(trunks[0]).toMatchObject({ host: "sip.example.com", enabled: false, status: "disabled" });
    expect(logs).toContain("Lab seed: example SIP trunk inserted (MONOSIP_LAB_SEED=1)");

    vi.stubEnv("MONOSIP_LAB_SEED", "true");
    m = await load<SeedMod>("./seed.js");
    await m.mod.seed();
    expect(await m.db.select().from(m.s.trunks)).toHaveLength(1);
  }, 60_000);

  it("an upgraded install with extensions only gets the marker", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "");
    await raw.query(
      "INSERT INTO extensions (number, name, sip_secret_enc) VALUES ('555', 'Existing', 'x:y:z')",
    );
    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();
    expect(logs).toContain("Lab demo marker set (extensions already present; not re-adding samples)");
    expect((await db.select().from(s.extensions)).map((e) => e.number)).toEqual(["555"]);
    const [row] = await db.select().from(s.settings);
    expect((row?.data as Record<string, unknown>).labDemoSeeded).toBe(true);
  }, 60_000);

  it("turns the KVKK announcement off when no prompt is set", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "0");
    await raw.query(`INSERT INTO settings (id, data) VALUES (1, $1)`, [
      JSON.stringify({ kvkkAnnouncementEnabled: true, companyName: "Kept" }),
    ]);
    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();
    const [row] = await db.select().from(s.settings);
    expect(row?.data).toMatchObject({ kvkkAnnouncementEnabled: false, companyName: "Kept" });
  }, 60_000);

  it("keeps the KVKK announcement when a prompt is configured", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "0");
    await raw.query(`INSERT INTO settings (id, data) VALUES (1, $1)`, [
      JSON.stringify({ kvkkAnnouncementEnabled: true, kvkkPromptId: "p1" }),
    ]);
    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();
    const [row] = await db.select().from(s.settings);
    expect(row?.data).toMatchObject({ kvkkAnnouncementEnabled: true });
  }, 60_000);

  it("reuses existing demo objects and republishes an outdated Main IVR", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "");
    const { rows: [sched] } = await raw.query(
      "INSERT INTO schedules (name, timezone) VALUES ('Existing hours', 'UTC') RETURNING id",
    );
    await raw.query("INSERT INTO ring_groups (name, number) VALUES ('RG', '250')");
    await raw.query("INSERT INTO queues (name, number) VALUES ('Q', '350')");
    const draft = {
      nodes: [
        { id: "xfer1", type: "transfer", data: { destId: "101" } },
        { id: "xfer2", type: "transfer", data: { destId: "102" } },
        { id: "menu1", type: "menu", data: { prompt: "Press 1 for sales" } },
        { id: "other", type: "hangup" },
      ],
      edges: [],
    };
    const { rows: [flow] } = await raw.query(
      "INSERT INTO flows (name, draft_json) VALUES ('Main IVR', $1) RETURNING id",
      [JSON.stringify(draft)],
    );
    await raw.query("INSERT INTO flow_versions (flow_id, version, json) VALUES ($1, 1, $2)", [
      flow.id,
      JSON.stringify(draft),
    ]);

    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();

    expect(await db.select().from(s.ringGroups)).toHaveLength(1);
    expect(await db.select().from(s.queues)).toHaveLength(1);
    expect(await db.select().from(s.schedules)).toHaveLength(1);
    const [f] = await db.select().from(s.flows);
    expect(f?.extensionNumber).toBe("900");
    const nodes = (f!.draftJson as typeof draft).nodes;
    expect(nodes.find((n) => n.id === "xfer1")?.data).toMatchObject({ destId: "102", label: "Sales 102" });
    expect(nodes.find((n) => n.id === "xfer2")?.data).toMatchObject({ destId: "103", label: "Support 103" });
    expect(nodes.find((n) => n.id === "menu1")?.data?.prompt).toBe(
      "Press 1 for Bob on 102, press 2 for Carol on 103",
    );
    const versions = await db.select().from(s.flowVersions).where(eq(s.flowVersions.flowId, flow.id));
    expect(versions.map((v) => v.version).sort()).toEqual([1, 2]);
    expect(f?.publishedVersionId).toBe(versions.find((v) => v.version === 2)?.id);
    expect(logs).toContain("Main IVR destinations updated → 102/103 (v2)");
    const [route] = await db.select().from(s.inboundRoutes);
    expect(route).toMatchObject({ destType: "schedule", destId: sched.id });
  }, 60_000);

  it("leaves an up-to-date Main IVR, an unrelated flow and an existing inbound route alone", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "");
    const { rows: [flow] } = await raw.query(
      "INSERT INTO flows (name, extension_number, draft_json) VALUES ('Main IVR', '901', $1) RETURNING id",
      [JSON.stringify({ nodes: [{ id: "xfer1", type: "transfer", data: { destId: "102" } }] })],
    );
    await raw.query("INSERT INTO inbound_routes (did, dest_type, dest_id) VALUES ('555', 'flow', $1)", [
      flow.id,
    ]);
    const { db, s, mod } = await load<SeedMod>("./seed.js");
    await mod.seed();
    const [f] = await db.select().from(s.flows);
    expect(f?.extensionNumber).toBe("901");
    expect(await db.select().from(s.flowVersions)).toEqual([]);
    expect(await db.select().from(s.inboundRoutes)).toHaveLength(1);
  }, 60_000);

  it("tolerates a Main IVR draft without a node list, and a flow under another name", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "");
    await raw.query("INSERT INTO flows (name, extension_number, draft_json) VALUES ('Main IVR', '900', '{}')");
    let m = await load<SeedMod>("./seed.js");
    await expect(m.mod.seed()).resolves.toBeUndefined();

    await truncateAll();
    await raw.query("INSERT INTO flows (name, draft_json) VALUES ('Custom', '{}')");
    m = await load<SeedMod>("./seed.js");
    await m.mod.seed();
    const [route] = await m.db.select().from(m.s.inboundRoutes);
    expect(route?.destType).toBe("schedule");
  }, 60_000);

  it("main() seeds, closes the pool and reports exit code 0", async () => {
    vi.stubEnv("MONOSIP_LAB_SEED", "0");
    const { pool, mod } = await load<SeedMod>("./seed.js");
    expect(await mod.main()).toBe(0);
    expect(pool.ending).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------- reset-admin

describe("reset-admin-password", () => {
  type ResetMod = typeof import("./reset-admin-password.js");
  beforeEach(truncateAll);

  it("creates the recovery admin when none exists", async () => {
    vi.stubEnv("ADMIN_EMAIL", "recover@test.local");
    vi.stubEnv("ADMIN_PASSWORD", "ignored-by-reset");
    const { db, s, mod } = await load<ResetMod>("./reset-admin-password.js");
    const { DEFAULT_ADMIN_PASSWORD } = await import("../config.js");
    await mod.resetAdminPassword();
    const [a] = await db.select().from(s.admins);
    expect(a?.email).toBe("recover@test.local");
    expect(scryptVerify(DEFAULT_ADMIN_PASSWORD, a!.passwordHash)).toBe(true);
    expect(a?.totpEnabled).toBe(false);
    const [audit] = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "admin.password_reset"));
    expect(audit).toMatchObject({ objectId: a!.id, after: { email: "recover@test.local", created: true } });
    expect(logs).toContain("No admin account existed. Created recover@test.local.");
    expect(logs).toContain(`Password: ${DEFAULT_ADMIN_PASSWORD}`);
  });

  it("resets every admin, ends only admin sessions, and lifts only admin login-flood bans", async () => {
    const { db, s, mod } = await load<ResetMod>("./reset-admin-password.js");
    const { DEFAULT_ADMIN_PASSWORD } = await import("../config.js");
    const [a1, a2] = await db
      .insert(s.admins)
      .values([
        { email: "one@test.local", passwordHash: "old-hash-1" },
        { email: "two@test.local", passwordHash: "old-hash-2", totpEnabled: true, totpSecret: "S" },
      ])
      .returning();
    const [ext] = await db
      .insert(s.extensions)
      .values({ number: "700", name: "E", sipSecretEnc: "x" })
      .returning();
    const exp = new Date(Date.now() + 3600_000);
    await db.insert(s.sessions).values([
      { token: "adm-1", actorType: "admin", actorId: a1!.id, expiresAt: exp },
      { token: "adm-2", actorType: "admin", actorId: a2!.id, expiresAt: exp },
      { token: "ext-1", actorType: "extension", actorId: ext!.id, expiresAt: exp },
    ]);
    await db.insert(s.ipBans).values([
      { ip: "198.51.100.1", source: "login", reason: "admin login flood", active: true },
      { ip: "198.51.100.2", source: "login", reason: "portal login flood", active: true },
      { ip: "198.51.100.3", source: "manual", reason: "admin login flood", active: true },
    ]);

    await mod.resetAdminPassword();

    const admins = await db.select().from(s.admins);
    expect(admins).toHaveLength(2);
    for (const a of admins) expect(scryptVerify(DEFAULT_ADMIN_PASSWORD, a.passwordHash)).toBe(true);
    // Email and two-factor setup are kept.
    expect(admins.find((a) => a.id === a2!.id)).toMatchObject({ email: "two@test.local", totpEnabled: true, totpSecret: "S" });
    expect((await db.select().from(s.sessions)).map((r) => r.token)).toEqual(["ext-1"]);
    const bans = await db.select().from(s.ipBans);
    const active = Object.fromEntries(bans.map((b) => [b.ip, b.active]));
    expect(active).toEqual({ "198.51.100.1": false, "198.51.100.2": true, "198.51.100.3": true });
    expect(
      await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "admin.password_reset"))),
    ).toHaveLength(2);
    expect(logs).toContain("  one@test.local");
    expect(logs).toContain("  two@test.local — two-factor authentication is still required");
    expect(logs).toContain("Cleared 1 temporary admin login ban(s) stored in the database.");
  });

  it("says nothing about bans when there were none", async () => {
    const { mod } = await load<ResetMod>("./reset-admin-password.js");
    await mod.resetAdminPassword();
    expect(logs.some((l) => l.startsWith("Cleared"))).toBe(false);
  });

  it("main() closes the pool and reports exit code 0", async () => {
    const { pool, mod } = await load<ResetMod>("./reset-admin-password.js");
    expect(await mod.main()).toBe(0);
    expect(pool.ending).toBe(true);
  });
});

// ------------------------------------------------------- rotate-encryption-key

describe("rotate-encryption-key", () => {
  type RotateMod = typeof import("./rotate-encryption-key.js");
  const OLD = "11".repeat(32);
  const NEW = "22".repeat(32);

  function seal(plain: string, hex: string) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", Buffer.from(hex, "hex"), iv);
    const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return `${iv.toString("hex")}:${c.getAuthTag().toString("hex")}:${enc.toString("hex")}`;
  }

  function open(payload: string, hex: string) {
    const [iv, tag, data] = payload.split(":");
    const d = createDecipheriv("aes-256-gcm", Buffer.from(hex, "hex"), Buffer.from(iv!, "hex"));
    d.setAuthTag(Buffer.from(tag!, "hex"));
    return Buffer.concat([d.update(Buffer.from(data!, "hex")), d.final()]).toString("utf8");
  }

  async function seedSecrets(key = OLD) {
    const { rows: [ext] } = await raw.query(
      "INSERT INTO extensions (number, name, sip_secret_enc) VALUES ('100', 'A', $1) RETURNING id",
      [seal("sip-pass", key)],
    );
    await raw.query("INSERT INTO trunks (name, host, secret_enc) VALUES ('T', 'h', $1), ('T2', 'h2', NULL)", [
      seal("trunk-pass", key),
    ]);
    await raw.query("INSERT INTO secrets (name, value_enc) VALUES ('api', $1)", [seal("api-token", key)]);
    await raw.query("INSERT INTO devices (extension_id, provision_secret_enc) VALUES ($1, $2)", [
      ext.id,
      seal("prov", key),
    ]);
    const { rows: [w] } = await raw.query(
      "INSERT INTO web_widgets (public_key, name, number, dest_type) VALUES ('pk', 'W', '1', 'extension') RETURNING id",
    );
    await raw.query(
      "INSERT INTO widget_sessions (widget_id, sip_user, sip_pass_enc, expires_at) VALUES ($1, 'wu', $2, now() + interval '1 hour')",
      [w.id, seal("widget-pass", key)],
    );
  }

  async function values(): Promise<string[]> {
    const q = async (sql: string) => (await raw.query(sql)).rows.map((r) => r.v as string);
    return [
      ...(await q("SELECT sip_secret_enc AS v FROM extensions")),
      ...(await q("SELECT secret_enc AS v FROM trunks WHERE secret_enc IS NOT NULL")),
      ...(await q("SELECT value_enc AS v FROM secrets")),
      ...(await q("SELECT provision_secret_enc AS v FROM devices")),
      ...(await q("SELECT sip_pass_enc AS v FROM widget_sessions")),
    ];
  }

  const env = (extra: Record<string, string | undefined> = {}) => ({
    DATABASE_URL: cliUrl,
    OLD_ENCRYPTION_KEY: OLD,
    NEW_ENCRYPTION_KEY: NEW,
    ...extra,
  });

  beforeEach(truncateAll);

  it.each([
    [{ DATABASE_URL: undefined }, "DATABASE_URL is required"],
    [{ OLD_ENCRYPTION_KEY: undefined }, "OLD_ENCRYPTION_KEY and NEW_ENCRYPTION_KEY are required"],
    [{ NEW_ENCRYPTION_KEY: "" }, "OLD_ENCRYPTION_KEY and NEW_ENCRYPTION_KEY are required"],
    [{ NEW_ENCRYPTION_KEY: OLD }, "identical"],
    [{ NEW_ENCRYPTION_KEY: "abcd" }, "key must be 64 hex chars"],
    [{ OLD_ENCRYPTION_KEY: "zz".repeat(32) }, "key must be 64 hex chars"],
  ])("refuses bad input %j", async (extra, message) => {
    const { mod } = await load<RotateMod>("./rotate-encryption-key.js");
    await expect(mod.main(["node", "x"], env(extra))).rejects.toThrow(message);
  });

  it("treats keys that differ only in case or trailing characters as identical", async () => {
    const { mod } = await load<RotateMod>("./rotate-encryption-key.js");
    await expect(
      mod.main(["node", "x"], env({ OLD_ENCRYPTION_KEY: "ab".repeat(32), NEW_ENCRYPTION_KEY: `${"AB".repeat(32)}ff` })),
    ).rejects.toThrow("identical");
  });

  it("dry run reports what it would do and writes nothing", async () => {
    await seedSecrets();
    const before = await values();
    const { mod } = await load<RotateMod>("./rotate-encryption-key.js");
    expect(await mod.main(["node", "x"], env())).toBe(0);
    expect(await values()).toEqual(before);
    expect(logs[0]).toContain("DRY RUN");
    expect(logs).toContain("  extensions.sip_secret_enc: 1 rows — 1 to rotate, 0 already new, 0 failed");
    expect(logs).toContain("  trunks.secret_enc: 1 rows — 1 to rotate, 0 already new, 0 failed");
    expect(logs).toContain("\nWould rotate 5 value(s); 0 failed.");
    expect(logs.some((l) => l.includes("Now set ENCRYPTION_KEY"))).toBe(false);
  });

  it("--apply re-encrypts every secret under the new key, and a re-run is a no-op", async () => {
    await seedSecrets();
    const { mod } = await load<RotateMod>("./rotate-encryption-key.js");
    expect(await mod.main(["node", "x", "--apply"], env())).toBe(0);
    const after = await values();
    expect(after.map((v) => open(v, NEW)).sort()).toEqual(
      ["api-token", "prov", "sip-pass", "trunk-pass", "widget-pass"].sort(),
    );
    expect(() => open(after[0]!, OLD)).toThrow();
    expect(logs).toContain("\nRotated 5 value(s); 0 failed.");
    expect(logs).toContain("Now set ENCRYPTION_KEY to the new value in the environment and redeploy.");

    logs.length = 0;
    expect(await mod.main(["node", "x", "--apply"], env())).toBe(0);
    expect(await values()).toEqual(after);
    expect(logs).toContain("  secrets.value_enc: 1 rows — 0 rotated, 1 already new, 0 failed");
    expect(logs).toContain("\nRotated 0 value(s); 0 failed.");
  });

  it("leaves values sealed with neither key untouched and exits 2", async () => {
    await seedSecrets();
    await raw.query("INSERT INTO secrets (name, value_enc) VALUES ('foreign', $1), ('junk', 'not-ciphertext')", [
      seal("x", "33".repeat(32)),
    ]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { mod } = await load<RotateMod>("./rotate-encryption-key.js");
    expect(await mod.main(["node", "x", "--apply"], env())).toBe(2);
    const { rows } = await raw.query("SELECT name, value_enc FROM secrets WHERE name IN ('foreign', 'junk')");
    expect(rows.find((r) => r.name === "junk")?.value_enc).toBe("not-ciphertext");
    expect(warns.filter((w) => w.includes("decrypts with neither key"))).toHaveLength(2);
    expect(logs).toContain("  secrets.value_enc: 3 rows — 1 rotated, 0 already new, 2 failed");
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("check OLD_ENCRYPTION_KEY"));
  });

  it("closes its pool even when a query fails", async () => {
    await raw.query("ALTER TABLE devices RENAME COLUMN provision_secret_enc TO provision_secret_tmp");
    try {
      const { mod } = await load<RotateMod>("./rotate-encryption-key.js");
      await expect(mod.main(["node", "x"], env())).rejects.toThrow(/provision_secret_enc/);
    } finally {
      await raw.query("ALTER TABLE devices RENAME COLUMN provision_secret_tmp TO provision_secret_enc");
    }
  });
});
