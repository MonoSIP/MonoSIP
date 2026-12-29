import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * True when the module at `metaUrl` is the script node / tsx was started with
 * (`tsx src/db/seed.ts`), false when it is merely imported (tests, other
 * modules). Lets a CLI file export its logic without running it on import.
 */
export function isDirectRun(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

/**
 * Run a CLI entry point. A numeric result becomes the exit code; no result
 * lets the process end on its own. A thrown error is printed, `onError` runs
 * (e.g. to close the DB pool), and the process exits with 1.
 */
export async function runCli(
  main: () => Promise<number | unknown>,
  opts: { onError?: () => Promise<unknown>; exit?: (code: number) => void } = {},
): Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let code: unknown;
  try {
    code = await main();
  } catch (err) {
    console.error(err);
    await opts.onError?.().catch(() => undefined);
    exit(1);
    return;
  }
  if (typeof code === "number") exit(code);
}
