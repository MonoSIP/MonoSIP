import { migrate } from "drizzle-orm/node-postgres/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { config } from "../config.js";
import { isDirectRun, runCli } from "./cli-entry.js";

/** Apply pending Drizzle migrations to DATABASE_URL. */
export async function main(): Promise<void> {
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const db = drizzle(pool);
  const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");
  console.log("Running migrations from", migrationsFolder);
  await migrate(db, { migrationsFolder });
  console.log("Migrations complete");
  await pool.end();
}

/* v8 ignore next -- CLI entry: only runs when executed directly */
if (isDirectRun(import.meta.url)) void runCli(main);
