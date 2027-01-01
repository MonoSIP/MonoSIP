import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  actions: [] as Array<Record<string, string>>,
  amiError: null as Error | null,
  cli: [] as string[][],
  cliFails: false,
  cliOut: "",
}));

vi.mock("./ami.js", () => ({
  amiAction: async (a: Record<string, string>) => {
    h.actions.push(a);
    if (h.amiError) throw h.amiError;
    return [];
  },
}));
vi.mock("node:child_process", () => ({
  execFile: (cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, out?: unknown) => void) => {
    h.cli.push([cmd, ...args]);
    if (h.cliFails) cb(new Error("asterisk: not found"));
    else cb(null, { stdout: h.cliOut, stderr: "" });
  },
}));

const { seedDndFromDb, syncDndAstDb } = await import("./astdb-dnd.js");

afterEach(() => {
  h.actions = [];
  h.amiError = null;
  h.cli = [];
  h.cliFails = false;
  h.cliOut = "";
  vi.restoreAllMocks();
});

describe("syncDndAstDb", () => {
  it("DND on writes DND/<ext>=1", async () => {
    await syncDndAstDb("100", true);
    expect(h.actions).toEqual([{ Action: "DBPut", Family: "DND", Key: "100", Val: "1" }]);
  });

  it("DND off deletes the key", async () => {
    await syncDndAstDb("100", false);
    expect(h.actions).toEqual([{ Action: "DBDel", Family: "DND", Key: "100" }]);
  });

  it("an already-absent key is fine and not logged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const msg of ["Database entry could not be deleted", "Key not found", "no such entry"]) {
      h.amiError = new Error(msg);
      await syncDndAstDb("100", false);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("other AMI failures are logged, never thrown", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.amiError = new Error("AMI timeout");
    await expect(syncDndAstDb("100", false)).resolves.toBeUndefined();
    await expect(syncDndAstDb("101", true)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[dnd] AstDB sync failed for 100:", "AMI timeout");
    expect(warn).toHaveBeenCalledWith("[dnd] AstDB sync failed for 101:", "AMI timeout");
    const noMsg = new Error();
    noMsg.message = undefined as unknown as string;
    h.amiError = noMsg;
    await syncDndAstDb("102", false);
    expect(warn).toHaveBeenCalledWith("[dnd] AstDB sync failed for 102:", undefined);
  });
});

describe("seedDndFromDb", () => {
  const rows = [
    { number: "100", dnd: true },
    { number: "101", dnd: false },
    { number: "102", dnd: true },
  ];

  const show = (...numbers: string[]) =>
    [...numbers.map((n) => `/DND/${n}${" ".repeat(40)}: 1`), `${numbers.length} results found.`, ""].join("\n");

  it("never removes a key that stays: only missing keys are put and stale ones deleted", async () => {
    // 100 is already on, 101 was switched off, 102 is newly on, 555 no longer exists.
    h.cliOut = show("100", "101", "555");
    await seedDndFromDb(rows);
    expect(h.cli).toEqual([["asterisk", "-rx", "database show DND"]]);
    expect(h.actions).toEqual([
      { Action: "DBPut", Family: "DND", Key: "102", Val: "1" },
      { Action: "DBDel", Family: "DND", Key: "101" },
      { Action: "DBDel", Family: "DND", Key: "555" },
    ]);
  });

  it("an empty tree gets every enabled key and no delete", async () => {
    h.cliOut = show();
    await seedDndFromDb(rows);
    expect(h.actions.map((a) => `${a.Action}:${a.Key}`)).toEqual(["DBPut:100", "DBPut:102"]);
  });

  it("nothing to change writes nothing", async () => {
    h.cliOut = show("100", "102");
    await seedDndFromDb(rows);
    expect(h.actions).toEqual([]);
  });

  it("without a local CLI it sets each key, and never wipes the tree", async () => {
    h.cliFails = true;
    await seedDndFromDb(rows);
    expect(h.actions.map((a) => `${a.Action}:${a.Key}`)).toEqual(["DBPut:100", "DBDel:101", "DBPut:102"]);
  });
});
