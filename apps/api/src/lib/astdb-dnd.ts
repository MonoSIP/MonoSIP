import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { amiAction } from "./ami.js";

const execFileAsync = promisify(execFile);

/** Sync panel/portal DND flag into Asterisk AstDB so dialplan GotoIf(DB(DND/n)) works. */
export async function syncDndAstDb(extensionNumber: string, dnd: boolean): Promise<void> {
  try {
    if (dnd) {
      await amiAction({
        Action: "DBPut",
        Family: "DND",
        Key: extensionNumber,
        Val: "1",
      });
      return;
    }
    try {
      await amiAction({
        Action: "DBDel",
        Family: "DND",
        Key: extensionNumber,
      });
    } catch (e) {
      // Key already absent — fine (AMI error). Asterisk also logs WARNING on
      // missing DBDel; callers that bulk-seed should use seedDndFromDb instead.
      const msg = (e as Error).message ?? "";
      if (!/could not be deleted|not found|no such/i.test(msg)) throw e;
    }
  } catch (e) {
    console.warn(`[dnd] AstDB sync failed for ${extensionNumber}:`, (e as Error).message);
  }
}

/** Extension numbers that currently have a DND key, or null when the CLI is unavailable. */
async function currentDndKeys(): Promise<Set<string> | null> {
  try {
    const { stdout } = await execFileAsync("asterisk", ["-rx", "database show DND"], {
      timeout: 5000,
    });
    const keys = new Set<string>();
    // One "/DND/<number>   : 1" line per key, then an "N results found." footer.
    for (const line of String(stdout).split("\n")) {
      const m = /^\/DND\/(\S+)\s*:/.exec(line.trim());
      if (m) keys.add(m[1]);
    }
    return keys;
  } catch {
    return null;
  }
}

/**
 * Bring AstDB DND keys in line with Postgres after config write / reload.
 *
 * Only the difference is written: a key that should stay is never removed.
 * Wiping the family and re-adding every key left DND off for the seconds the
 * re-add took, and a call arriving then rang a do-not-disturb extension.
 */
export async function seedDndFromDb(
  rows: Array<{ number: string; dnd: boolean }>,
): Promise<void> {
  const present = await currentDndKeys();
  if (!present) {
    // Remote Asterisk / no CLI: the current keys are unknown, so set each one.
    for (const r of rows) await syncDndAstDb(r.number, r.dnd);
    return;
  }

  const wanted = new Set(rows.filter((r) => r.dnd).map((r) => r.number));
  for (const number of wanted) {
    if (!present.has(number)) await syncDndAstDb(number, true);
  }
  // Stale: DND switched off, or the extension no longer exists.
  for (const number of present) {
    if (!wanted.has(number)) await syncDndAstDb(number, false);
  }
}
