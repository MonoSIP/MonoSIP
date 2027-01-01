import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * AstDB keys of the registrations bound to the given address-of-record names,
 * from `database show registrar/contact` output. A key is
 * `/registrar/contact/<aor>;@<hash>`; the name must match whole, so 71 never
 * selects the contacts of 7100.
 */
export function contactKeysFor(output: string, aors: string[]): string[] {
  const keys: string[] = [];
  for (const line of output.split("\n")) {
    const m = /^\/registrar\/contact\/(([^;\s]+);@\S+)\s*:/.exec(line.trim());
    if (m && aors.includes(m[2])) keys.push(m[1]);
  }
  return keys;
}

/**
 * Forget the phones registered to the endpoints of a removed extension (the
 * caller names both the desk endpoint and its WebRTC sibling). Asterisk keeps a registration until it expires even after
 * the endpoint is gone, so an extension created again with the same number
 * would ring the previous owner's phone. Returns how many were removed.
 * Best effort: without a local Asterisk CLI the contacts simply expire.
 */
export async function dropSipContacts(aors: string[]): Promise<number> {
  // Endpoint names are a number with an optional letter; nothing else may reach the CLI line.
  const names = aors.filter((a) => /^\w+$/.test(a));
  if (!names.length) return 0;
  let removed = 0;
  try {
    const { stdout } = await execFileAsync("asterisk", ["-rx", "database show registrar/contact"], {
      timeout: 5000,
    });
    for (const key of contactKeysFor(String(stdout), names)) {
      await execFileAsync("asterisk", ["-rx", `database del registrar/contact ${key}`], {
        timeout: 5000,
      });
      removed++;
    }
  } catch (e) {
    console.warn(`[contacts] could not drop registrations of ${names.join(", ")}:`, (e as Error).message);
  }
  return removed;
}
