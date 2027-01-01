import { beforeEach, describe, expect, it, vi } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile }));

const { contactKeysFor, dropSipContacts } = await import("./sip-contacts.js");

const LISTING = [
  "/registrar/contact/7198;@0a1b2c3d4e                 : {\"via_addr\":\"10.0.0.5\",\"expiration_time\":\"1\"}",
  "/registrar/contact/7198w;@aaaa1111                  : {\"via_addr\":\"10.0.0.6\"}",
  "/registrar/contact/7198w;@bbbb2222                  : {\"via_addr\":\"10.0.0.7\"}",
  "/registrar/contact/71980;@cccc3333                  : {\"via_addr\":\"10.0.0.8\"}",
  "/registrar/contact/719;@dddd4444                    : {\"via_addr\":\"10.0.0.9\"}",
  "4 results found.",
  "",
].join("\n");

type Callback = (err: Error | null, out?: { stdout: string; stderr: string }) => void;
/** Answers each `asterisk -rx <command>` through `reply`. */
function cli(reply: (command: string) => string | Error) {
  execFile.mockImplementation((_bin: string, args: string[], _opts: unknown, cb: Callback) => {
    const out = reply(args[1]);
    if (out instanceof Error) cb(out);
    else cb(null, { stdout: out, stderr: "" });
  });
}
const commands = () => execFile.mock.calls.map((c) => [c[0], ...(c[1] as string[])].join(" "));

beforeEach(() => {
  execFile.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("contactKeysFor", () => {
  it("selects only the keys of the named address-of-records", () => {
    expect(contactKeysFor(LISTING, ["7198", "7198w"])).toEqual([
      "7198;@0a1b2c3d4e",
      "7198w;@aaaa1111",
      "7198w;@bbbb2222",
    ]);
    expect(contactKeysFor(LISTING, ["71"])).toEqual([]);
    expect(contactKeysFor("", ["7198"])).toEqual([]);
  });
});

describe("dropSipContacts", () => {
  it("deletes the desk and WebRTC registrations of the extension and no other", async () => {
    cli((command) => (command.startsWith("database show") ? LISTING : "Database entry removed."));
    expect(await dropSipContacts(["7198", "7198w"])).toBe(3);
    expect(commands()).toEqual([
      "asterisk -rx database show registrar/contact",
      "asterisk -rx database del registrar/contact 7198;@0a1b2c3d4e",
      "asterisk -rx database del registrar/contact 7198w;@aaaa1111",
      "asterisk -rx database del registrar/contact 7198w;@bbbb2222",
    ]);
  });

  it("does nothing when the extension has no registration", async () => {
    cli(() => "0 results found.\n");
    expect(await dropSipContacts(["7198", "7198w"])).toBe(0);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it("is best effort: an unreachable CLI is logged, not thrown", async () => {
    cli(() => new Error("spawn asterisk ENOENT"));
    expect(await dropSipContacts(["7198", "7198w"])).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(
      "[contacts] could not drop registrations of 7198, 7198w:",
      "spawn asterisk ENOENT",
    );
  });

  it("never passes anything but an endpoint name to the CLI", async () => {
    expect(await dropSipContacts(["7198 ; core stop now", ""])).toBe(0);
    expect(await dropSipContacts([])).toBe(0);
    expect(execFile).not.toHaveBeenCalled();
  });
});
