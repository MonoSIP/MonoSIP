import { realpathSync } from "node:fs";
import path from "node:path";

/** The path with symlinks resolved; the plain absolute path when it does not exist. */
function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * True when `filePath` is a file below one of `roots`. Both sides are resolved
 * through symlinks first, so neither `..` nor a link inside a root can name a
 * file that lives elsewhere.
 */
export function isPathInside(filePath: string, roots: string[]): boolean {
  const real = realOrResolved(filePath);
  return roots.some((root) => {
    const rel = path.relative(realOrResolved(root), real);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
}
