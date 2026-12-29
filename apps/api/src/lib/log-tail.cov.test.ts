import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Capture the watchFile listener so a test drives the poll ticks itself. */
const h = vi.hoisted(() => ({ tick: null as null | (() => void), unwatched: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    watchFile: (_f: string, _o: unknown, cb: () => void) => {
      h.tick = cb;
    },
    unwatchFile: () => {
      h.unwatched++;
    },
  };
});

const { consumeLines, followAppends } = await import("./log-tail.js");

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "monosip-logtail-cov-"));
  h.tick = null;
  h.unwatched = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("followAppends poll ticks", () => {
  it("an unchanged size delivers nothing; a tick after stop() delivers nothing", async () => {
    const file = path.join(dir, "full");
    await writeFile(file, "old\n");
    const chunks: string[] = [];
    const stop = followAppends(file, 4, (t) => chunks.push(t));
    h.tick!();
    expect(chunks).toEqual([]);
    await appendFile(file, "new\n");
    h.tick!();
    expect(chunks).toEqual(["new\n"]);
    h.tick!();
    expect(chunks).toEqual(["new\n"]);
    stop();
    expect(h.unwatched).toBe(1);
    await appendFile(file, "late\n");
    h.tick!();
    expect(chunks).toEqual(["new\n"]);
  });
});

describe("consumeLines", () => {
  it("an empty buffer has no lines and no pending tail", () => {
    expect(consumeLines("", "")).toEqual({ pending: "", lines: [] });
    expect(consumeLines("ab", "c\r\nd\r")).toEqual({ pending: "d", lines: ["abc"] });
  });
});
