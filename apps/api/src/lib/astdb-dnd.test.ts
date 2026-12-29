import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  actions: [] as Array<Record<string, string>>,
  amiError: null as Error | null,
  cli: [] as string[][],
  cliFails: false,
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
    else cb(null, { stdout: "", stderr: "" });
  },
}));

const { seedDndFromDb, syncDndAstDb } = await import("./astdb-dnd.js");

afterEach(() => {
  h.actions = [];
  h.amiError = null;
  h.cli = [];
  h.cliFails = false;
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

  it("wipes the DND tree with the CLI, then only puts enabled keys", async () => {
    await seedDndFromDb(rows);
    expect(h.cli).toEqual([["asterisk", "-rx", "database deltree DND"]]);
    expect(h.actions).toEqual([
      { Action: "DBPut", Family: "DND", Key: "100", Val: "1" },
      { Action: "DBPut", Family: "DND", Key: "102", Val: "1" },
    ]);
  });

  it("without a local CLI it deletes the disabled keys one by one", async () => {
    h.cliFails = true;
    await seedDndFromDb(rows);
    expect(h.actions.map((a) => `${a.Action}:${a.Key}`)).toEqual(["DBPut:100", "DBDel:101", "DBPut:102"]);
  });
});
