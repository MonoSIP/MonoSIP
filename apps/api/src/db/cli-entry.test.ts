import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDirectRun, runCli } from "./cli-entry.js";

describe("isDirectRun", () => {
  it("matches the started script, also through a symlinked path", () => {
    // realpath: on macOS os.tmpdir() is itself a symlink (/var -> /private/var),
    // and Node hands modules their resolved import.meta.url.
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cli-entry-")));
    try {
      const real = path.join(dir, "script.ts");
      writeFileSync(real, "");
      const link = path.join(dir, "link.ts");
      symlinkSync(real, link);
      const url = pathToFileURL(real).href;
      expect(isDirectRun(url, real)).toBe(true);
      expect(isDirectRun(url, link)).toBe(true);
      expect(isDirectRun(url, path.join(dir, "other.ts"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is false for an import (vitest is the started script here) or no argv[1]", () => {
    expect(isDirectRun(import.meta.url)).toBe(false);
    expect(isDirectRun(import.meta.url, undefined)).toBe(false);
    expect(isDirectRun(import.meta.url, "")).toBe(false);
  });
});

describe("runCli", () => {
  it("exits with a numeric result", async () => {
    const exit = vi.fn();
    await runCli(async () => 2, { exit });
    expect(exit).toHaveBeenCalledWith(2);
  });

  it("lets the process end on its own when main returns nothing (or a server)", async () => {
    const exit = vi.fn();
    await runCli(async () => undefined, { exit });
    await runCli(async () => ({ server: true }), { exit });
    expect(exit).not.toHaveBeenCalled();
  });

  it("prints the error, runs cleanup, and exits 1 on failure", async () => {
    const exit = vi.fn();
    const onError = vi.fn(async () => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("db down");
    await runCli(async () => {
      throw boom;
    }, { exit, onError });
    expect(err).toHaveBeenCalledWith(boom);
    expect(onError).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    err.mockRestore();
  });

  it("still exits 1 when the cleanup itself fails", async () => {
    const exit = vi.fn();
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await runCli(async () => {
      throw new Error("x");
    }, { exit, onError: async () => Promise.reject(new Error("pool already ended")) });
    expect(exit).toHaveBeenCalledWith(1);
    err.mockRestore();
  });

  it("defaults to process.exit", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await runCli(async () => 0);
    expect(exit).toHaveBeenCalledWith(0);
    exit.mockRestore();
  });
});
