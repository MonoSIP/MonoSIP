import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isPathInside } from "./path-inside.js";

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "path-inside-")));
const root = path.join(base, "root");
const outside = path.join(base, "outside");
mkdirSync(path.join(root, "sub"), { recursive: true });
mkdirSync(outside);
writeFileSync(path.join(root, "a.wav"), "a");
writeFileSync(path.join(root, "sub", "b.wav"), "b");
writeFileSync(path.join(outside, "secret.txt"), "s");
symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.wav"));
symlinkSync(root, path.join(base, "alias"));

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("isPathInside", () => {
  it("accepts files below a root, at any depth", () => {
    expect(isPathInside(path.join(root, "a.wav"), [root])).toBe(true);
    expect(isPathInside(path.join(root, "sub", "b.wav"), [outside, root])).toBe(true);
  });

  it("accepts a file reached through a link to the root", () => {
    expect(isPathInside(path.join(base, "alias", "a.wav"), [root])).toBe(true);
    expect(isPathInside(path.join(root, "a.wav"), [path.join(base, "alias")])).toBe(true);
  });

  it("refuses the root itself, files elsewhere and paths that climb out", () => {
    expect(isPathInside(root, [root])).toBe(false);
    expect(isPathInside(path.join(outside, "secret.txt"), [root])).toBe(false);
    expect(isPathInside(path.join(root, "..", "outside", "secret.txt"), [root])).toBe(false);
    expect(isPathInside(path.join(root, "a.wav"), [])).toBe(false);
  });

  it("refuses a link inside the root that points outside", () => {
    expect(isPathInside(path.join(root, "link.wav"), [root])).toBe(false);
  });

  it("judges a missing file by its path and a missing root as holding nothing real", () => {
    expect(isPathInside(path.join(root, "not-there.wav"), [root])).toBe(true);
    expect(isPathInside(path.join(root, "a.wav"), [path.join(base, "no-such-root")])).toBe(false);
  });

  it("refuses a file on another drive or an unrelated absolute path", () => {
    expect(isPathInside("/etc/hosts", [root])).toBe(false);
  });
});
