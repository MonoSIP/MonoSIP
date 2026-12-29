import { appendFile, mkdtemp, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ failOpen: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    openSync: (...args: Parameters<typeof real.openSync>) => {
      if (h.failOpen) throw new Error("EMFILE");
      return real.openSync(...args);
    },
  };
});

const { followAppends, readTail } = await import("./log-tail.js");

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "monosip-logtail-"));
});
afterEach(async () => {
  h.failOpen = false;
  await rm(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("readTail windowing", () => {
  it("keeps a whole first line when the byte window starts exactly on a line", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "aaaa\nbbbb\ncccc\n");
    // Window = last 10 bytes = "bbbb\ncccc\n": "bbbb" is complete and must stay.
    expect(await readTail(file, 10, 10)).toEqual({ lines: ["bbbb", "cccc"], size: 15 });
  });

  it("drops the partial first line when the window starts mid-line", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "aaaa\nbbbb\ncccc\n");
    expect((await readTail(file, 10, 8))?.lines).toEqual(["cccc"]);
  });

  it("a window inside one long line yields nothing; an empty file yields no lines", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "x".repeat(100));
    expect(await readTail(file, 10, 20)).toEqual({ lines: [], size: 100 });
    await writeFile(file, "");
    expect(await readTail(file, 10, 20)).toEqual({ lines: [], size: 0 });
  });

  it("strips ANSI colours, CR and CLI connect noise, and caps the line count", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "\x1b[32mone\x1b[0m\r\n  == Remote UNIX connection\ntwo\nthree\n");
    expect((await readTail(file, 2, 1000))?.lines).toEqual(["two", "three"]);
    expect((await readTail(file, 5, 1000))?.lines).toEqual(["one", "two", "three"]);
  });
});

describe("followAppends", () => {
  it("re-reads from the start after a rotation (file shrank)", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "old line that is long\n");
    const seen: string[] = [];
    const stop = followAppends(file, 22, (c) => seen.push(c));
    await truncate(file, 0);
    await appendFile(file, "new\n");
    await sleep(900);
    stop();
    expect(seen.join("")).toBe("new\n");
  });

  it("only hands over the last 512 KB of a huge jump", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "");
    const seen: string[] = [];
    const stop = followAppends(file, 0, (c) => seen.push(c));
    await appendFile(file, "y".repeat(600_000));
    await sleep(900);
    stop();
    expect(seen.join("").length).toBe(512_000);
  });

  it("survives the file disappearing and an open failure, then continues", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "a\n");
    const seen: string[] = [];
    const stop = followAppends(file, 2, (c) => seen.push(c));
    await unlink(file);
    await sleep(900);
    h.failOpen = true;
    await writeFile(file, "bb\n");
    await sleep(900);
    expect(seen).toEqual([]);
    h.failOpen = false;
    await appendFile(file, "c\n");
    await sleep(900);
    stop();
    expect(seen.join("")).toContain("c\n");
  });

  it("stop() halts delivery", async () => {
    const file = path.join(dir, "log");
    await writeFile(file, "");
    const seen: string[] = [];
    const stop = followAppends(file, 0, (c) => seen.push(c));
    stop();
    await appendFile(file, "late\n");
    await sleep(900);
    expect(seen).toEqual([]);
  });
});
