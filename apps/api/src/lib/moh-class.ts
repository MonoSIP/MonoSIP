import { createHash } from "node:crypto";

/** Names that are already a plain directory name keep it, so installed classes stay put. */
const PLAIN = /^[\w.-]+$/;
/** "." and ".." would name the class root or the config directory. */
const DOTS_ONLY = /^\.+$/;

/** Directory name used before every class got its own directory. */
export function legacyMohDirName(className: string): string {
  return className.replace(/[^\w.-]/g, "_") || "default";
}

/**
 * Directory (under <config>/moh) holding one hold-music class.
 * Replacing unsafe characters alone sent "a b" and "a_b" to the same directory,
 * where each class listed and deleted the other's files. Any other name gets a
 * digest of the exact name after a `~`, which a plain name can never contain.
 */
export function mohDirName(className: string): string {
  if (!className) return "default";
  if (PLAIN.test(className) && !DOTS_ONLY.test(className)) return className;
  const digest = createHash("sha256").update(className).digest("hex").slice(0, 16);
  // No leading dot: not hidden, and never mistaken for a path that climbs out.
  const readable = legacyMohDirName(className).replace(/^\.+/, "").slice(0, 48);
  return `${readable}~${digest}`;
}

/**
 * musiconhold.conf section for a class, also used as musicclass=, moh_suggest=
 * and the StartMusicOnHold() argument. A name that could end the section header,
 * split an argument list or be evaluated by the dialplan is replaced by the
 * directory name, which has none of those characters.
 */
export function mohSectionName(className: string): string {
  const name = className.trim();
  return name && !/[\x00-\x1f\x7f;[\](),${}"\\]/.test(name) ? name : mohDirName(className);
}
