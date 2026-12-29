import { and, eq, inArray } from "drizzle-orm";
import { DEFAULT_ADMIN_PASSWORD, config } from "../config.js";
import { writeAudit } from "../lib/audit.js";
import { scryptHash } from "../lib/crypto.js";
import { db, pool } from "./client.js";
import { admins, ipBans, sessions } from "./schema.js";
import { isDirectRun, runCli } from "./cli-entry.js";

/**
 * Lockout recovery: set every admin password to the fixed recovery value
 * (`DEFAULT_ADMIN_PASSWORD` / Admin123!). This is not the random first-run
 * password from a single-image install. Sign-in email and two-factor setup
 * are left as they are. Existing admin sessions are removed. Login-flood
 * rows in ip_bans are cleared; the API process still keeps its own
 * in-memory counter until it restarts or the ban window ends.
 */
export async function resetAdminPassword(): Promise<void> {
  const rows = await db.select().from(admins);

  if (rows.length === 0) {
    const [created] = await db
      .insert(admins)
      .values({
        email: config.adminEmail,
        passwordHash: scryptHash(DEFAULT_ADMIN_PASSWORD),
        totpEnabled: false,
      })
      .returning();
    if (!created) throw new Error("Admin insert returned no row");
    await writeAudit({
      action: "admin.password_reset",
      objectType: "admin",
      objectId: created.id,
      after: { email: created.email, created: true },
    });
    console.log(`No admin account existed. Created ${created.email}.`);
  } else {
    for (const admin of rows) {
      await db
        .update(admins)
        .set({ passwordHash: scryptHash(DEFAULT_ADMIN_PASSWORD) })
        .where(eq(admins.id, admin.id));
      await writeAudit({
        action: "admin.password_reset",
        objectType: "admin",
        objectId: admin.id,
        after: { email: admin.email },
      });
    }
    await db
      .delete(sessions)
      .where(
        and(
          eq(sessions.actorType, "admin"),
          inArray(
            sessions.actorId,
            rows.map((row) => row.id),
          ),
        ),
      );
    console.log("Admin password restored to the recovery value (change it after sign-in).");
    console.log("Sign in as:");
    for (const admin of rows) {
      const totp = admin.totpEnabled ? " — two-factor authentication is still required" : "";
      console.log(`  ${admin.email}${totp}`);
    }
  }

  const cleared = await db
    .update(ipBans)
    .set({ active: false })
    .where(
      and(
        eq(ipBans.active, true),
        eq(ipBans.source, "login"),
        eq(ipBans.reason, "admin login flood"),
      ),
    )
    .returning({ id: ipBans.id });
  if (cleared.length > 0) {
    console.log(`Cleared ${cleared.length} temporary admin login ban(s) stored in the database.`);
  }

  console.log(`Password: ${DEFAULT_ADMIN_PASSWORD}`);
  console.log("Change it after you sign in (Settings → Admin sign-in).");
  console.log(
    "If the panel still says too many failed logins, restart the API so its in-memory ban counter drops.",
  );
}

export async function main(): Promise<number> {
  await resetAdminPassword();
  await pool.end();
  return 0;
}

/* v8 ignore next -- CLI entry: only runs when executed directly */
if (isDirectRun(import.meta.url)) void runCli(main, { onError: () => pool.end() });
