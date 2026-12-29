import { afterAll, beforeEach } from "vitest";
import pg from "pg";

/**
 * Integration tests share one `monosip_test` database and run sequentially.
 * Login-flood cases (auth, auth-xff) can persist a DB `ip_bans` row for the
 * inject peer (127.0.0.1); nothing removed it, so a later suite that injects from
 * 127.0.0.1 hit `enforceAdminIpAccess` and got 403 instead of its expected 401 —
 * an order/timing-dependent flake. Clearing the ban table before every test makes
 * the suite deterministic. The ban-asserting tests create their rows inside the
 * test body (after this hook), so they are unaffected.
 *
 * Uses its own pool bound to the shared test DB (db-setup.ts has set
 * DATABASE_URL by now) instead of importing db/client.js: a suite that calls
 * vi.resetModules() and rebinds client.js elsewhere (cli-scripts) would hand
 * this hook a pool it already ended, or point it at the wrong database.
 */
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });

beforeEach(async () => {
  await pool.query('DELETE FROM "ip_bans"');
});

afterAll(async () => {
  await pool.end();
});
