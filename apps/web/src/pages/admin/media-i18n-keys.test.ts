import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import en from "../../i18n/en.json";
import tr from "../../i18n/tr.json";

/**
 * A `t("ns.key")` whose key is in neither language file renders its English
 * default in Turkish too, or the raw key when the call has no default. These are
 * the pages where that happened ("Menu", `prompts.name`, the TOTP prompt).
 */
const SRC = path.resolve(__dirname, "../..");
const FILES = [
  ...["PromptsPage", "MohPage", "SettingsPage", "CdrPage", "ReportsPage", "DashboardPage", "RecordingsPage", "MissedPage", "FlowDesignerPage"].map(
    (n) => `pages/admin/${n}.tsx`,
  ),
  ...readdirSync(path.join(SRC, "pages/admin/flow"))
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f))
    .map((f) => `pages/admin/flow/${f}`),
  "layouts/AdminLayout.tsx",
  "pages/LoginPage.tsx",
];

function has(dict: unknown, key: string): boolean {
  let node = dict;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null || !(part in node)) return false;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === "string";
}

describe("translation keys of the admin media, report and sign-in pages", () => {
  it("exist in both language files", () => {
    const missing: string[] = [];
    let seen = 0;
    for (const file of FILES) {
      const src = readFileSync(path.join(SRC, file), "utf8");
      // The `auth.` keys in LoginPage's table of known errors count as well.
      for (const m of src.matchAll(/(?:\bt\(\s*"([a-z][A-Za-z]*\.[A-Za-z0-9.]+)"|"(auth\.[A-Za-z]+)")/g)) {
        const key = (m[1] ?? m[2])!;
        seen++;
        if (!has(en, key)) missing.push(`${file}: ${key} (en)`);
        if (!has(tr, key)) missing.push(`${file}: ${key} (tr)`);
      }
    }
    expect(seen).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });
});
