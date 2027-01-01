import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, pickOption, renderPage, ue } from "./admin-flows.test-utils";
import { invokeClick } from "./admin-cov.test-utils";

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiPut = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: (...a: unknown[]) => apiPut(...a),
    delete: (...a: unknown[]) => apiDelete(...a),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en", changeLanguage: vi.fn() } }),
  };
});
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: vi.fn(),
  },
}));

import { ExtensionsPage } from "./ExtensionsPage";

type Ext = Record<string, unknown> & { id: string; number: string; name: string };
let exts: Ext[];
let details: Record<string, unknown>;
let spend: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  exts = [
    { id: "e1", number: "201", name: "Ali", dnd: false, portalEnabled: true, bossSecretaryOf: "e2" },
    { id: "e2", number: "202", name: "Ayse", dnd: true, portalEnabled: false, bossSecretaryOf: null },
    { id: "e3", number: "203", name: "Can", dnd: false, portalEnabled: true, bossSecretaryOf: "gone" },
  ];
  details = {
    e1: {
      forwarding: [{ condition: "busy", destType: "voicemail", destId: "201", ringSeconds: 35 }],
      callPermissions: { international: true, mobile: false },
      mobileForwardAllowed: false,
      recordingListenAllowed: false,
      outboundCli: "02120000000",
    },
    e2: { forwarding: [] },
  };
  spend = { e1: { dailyLimitMinutes: 30, monthlyLimitMinutes: null }, e2: { dailyLimitMinutes: null, monthlyLimitMinutes: 900 } };
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/extensions") return exts;
    const m = /^\/api\/v1\/admin\/extensions\/([^/]+)(\/spend-limit)?$/.exec(path);
    if (m) {
      const src = m[2] ? spend : details;
      const v = src[m[1]!];
      if (v === undefined) throw new Error("boom");
      return v;
    }
    // DestPicker lists.
    return [];
  });
  apiPatch.mockResolvedValue({});
  apiPut.mockResolvedValue({});
});

/** The import input sits inside a label-as-button; dispatch the change directly. jsdom's File has no text(). */
function pickFile(input: HTMLInputElement, file: File) {
  fireEvent.change(input, { target: { files: [file] } });
}

function csvFile(content: string) {
  return Object.assign(new File([content], "x.csv", { type: "text/csv" }), { text: async () => content });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Confirms the delete dialog that every delete now goes through. */
async function confirmDelete() {
  const dialog = await screen.findByRole("alertdialog");
  await ue().click(within(dialog).getByRole("button", { name: "Delete" }));
}

const NAMES: Record<string, string> = { "201": "Ali", "202": "Ayse", "203": "Can" };

async function openEdit(number: string) {
  const row = (await screen.findByText(NAMES[number]!)).closest("tr") as HTMLElement;
  await ue().click(within(row).getByRole("button", { name: "Edit" }));
  return screen.findByRole("dialog", { name: `Edit extension ${number}` });
}

describe("ExtensionsPage list", () => {
  it("renders rows with portal flag, DND switch and the secretary's boss number", async () => {
    renderPage(<ExtensionsPage />);
    const r1 = (await screen.findByText("201")).closest("tr") as HTMLElement;
    expect(within(r1).getByText("common.yes")).toBeInTheDocument();
    expect(within(r1).getByText("202")).toBeInTheDocument();
    expect(within(r1).getByRole("switch", { name: "DND 201" })).not.toBeChecked();
    const r2 = screen.getByText("Ayse").closest("tr") as HTMLElement;
    expect(within(r2).getByText("common.no")).toBeInTheDocument();
    expect(within(r2).getByText("—")).toBeInTheDocument();
    expect(within(r2).getByRole("switch", { name: "DND 202" })).toBeChecked();
    // A boss id that is no longer in the list.
    const r3 = screen.getByText("Can").closest("tr") as HTMLElement;
    expect(within(r3).getByText("…")).toBeInTheDocument();
  });

  it("toggles DND with the inverse value, showing the pending state", async () => {
    const d = deferred<unknown>();
    apiPatch.mockReturnValueOnce(d.promise);
    renderPage(<ExtensionsPage />);
    const sw = await screen.findByRole("switch", { name: "DND 201" });
    await ue().click(sw);
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/extensions/e1", { dnd: true });
    await waitFor(() => expect(sw).toBeChecked());
    expect(sw).toBeDisabled();
    d.resolve({});
    await waitFor(() => expect(sw).not.toBeDisabled());
  });

  it("toasts the error when the DND toggle fails", async () => {
    apiPatch.mockRejectedValueOnce(new Error("Asterisk down"));
    renderPage(<ExtensionsPage />);
    await ue().click(await screen.findByRole("switch", { name: "DND 202" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Asterisk down"));
  });

  it("deletes an extension and ignores a repeat click while it is pending", async () => {
    const d = deferred<unknown>();
    apiDelete.mockReturnValueOnce(d.promise);
    renderPage(<ExtensionsPage />);
    const row = (await screen.findByText("Ali")).closest("tr") as HTMLElement;
    const del = within(row).getByRole("button", { name: "common.delete" });
    await ue().click(del);
    // Nothing is deleted until the admin confirms, and the dialog names the extension.
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await screen.findByText("Delete extension 201 — Ali? This cannot be undone.")).toBeInTheDocument();
    await confirmDelete();
    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/extensions/e1");
    await waitFor(() => expect(del).toBeDisabled());
    fireEvent.click(del);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(toastSuccess).not.toHaveBeenCalled();
    d.resolve({});
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Extension deleted"));
    await waitFor(() => expect(apiGet.mock.calls.filter((c) => c[0] === "/api/v1/admin/extensions").length).toBe(2));
  });

  it("toasts the error when a delete fails", async () => {
    apiDelete.mockRejectedValueOnce(new Error("Extension in use by a queue"));
    renderPage(<ExtensionsPage />);
    const row = (await screen.findByText("Ali")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    await confirmDelete();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Extension in use by a queue"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("keeps the extension when the confirmation is cancelled", async () => {
    renderPage(<ExtensionsPage />);
    const row = (await screen.findByText("Ali")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    const dialog = await screen.findByRole("alertdialog");
    await ue().click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("shows a load error with a retry instead of an empty table when the list request fails", async () => {
    apiGet.mockRejectedValueOnce(new Error("Internal error"));
    renderPage(<ExtensionsPage />);
    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("columnheader", { name: "extensions.name" })).not.toBeInTheDocument();
    await ue().click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Ali")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("ExtensionsPage create", () => {
  async function openAdd() {
    renderPage(<ExtensionsPage />);
    await ue().click(await screen.findByRole("button", { name: "Add extension" }));
    return screen.findByRole("dialog", { name: "Add extension" });
  }

  it("creates with a chosen password and does not repeat it back", async () => {
    apiPost.mockResolvedValue({ portalPassword: "Secret-123" });
    const dialog = await openAdd();
    const user = ue();
    await user.type(within(dialog).getByLabelText("extensions.number"), "204");
    await user.type(within(dialog).getByLabelText("extensions.name"), "Deniz");
    await user.type(within(dialog).getByLabelText("Password"), "Secret-123");
    await user.click(within(dialog).getByRole("button", { name: "extensions.add" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/extensions", {
        number: "204",
        name: "Deniz",
        portalPassword: "Secret-123",
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Extension created");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("keeps a generated password on screen until dismissed, with a copy button", async () => {
    apiPost.mockResolvedValue({ portalPassword: "Gen-pass-4567" });
    const dialog = await openAdd();
    const user = ue();
    // user-event installs its own clipboard; spy on that one.
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"));
    await user.type(within(dialog).getByLabelText("extensions.number"), "204");
    await user.type(within(dialog).getByLabelText("extensions.name"), "Deniz");
    await user.click(within(dialog).getByRole("button", { name: "extensions.add" }));
    const shown = await screen.findByRole("dialog", { name: "Password for extension 204" });
    expect(within(shown).getByText("Gen-pass-4567")).toBeInTheDocument();
    // The password is not put in a toast that disappears on its own.
    expect(toastSuccess).toHaveBeenCalledWith("Extension created");
    expect(JSON.stringify(toastSuccess.mock.calls)).not.toContain("Gen-pass-4567");
    await user.click(within(shown).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("Gen-pass-4567");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Copied"));
    await user.click(within(shown).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Copy failed"));
    // Still there after both toasts; only Done removes it.
    expect(within(shown).getByText("Gen-pass-4567")).toBeInTheDocument();
    await user.click(within(shown).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Gen-pass-4567")).not.toBeInTheDocument());
  });

  it("omits the password when empty and reports the creation when none comes back", async () => {
    apiPost.mockResolvedValue({});
    const dialog = await openAdd();
    const user = ue();
    await user.type(within(dialog).getByLabelText("extensions.number"), "204");
    await user.type(within(dialog).getByLabelText("extensions.name"), "Deniz");
    await user.click(within(dialog).getByRole("button", { name: "extensions.add" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/extensions", { number: "204", name: "Deniz" }));
    expect(toastSuccess).toHaveBeenCalledWith("Extension created");
    expect(screen.queryByRole("dialog", { name: /Password for extension/ })).not.toBeInTheDocument();
  });

  it.each([
    ["short1", "At least 8 characters"],
    ["x".repeat(65), "At most 64 characters"],
    ["has space1", "No spaces, quotes, semicolons or backslashes"],
    ["semi;colon1", "No spaces, quotes, semicolons or backslashes"],
  ])("blocks submit for an invalid password %#", async (pw, message) => {
    const dialog = await openAdd();
    const input = within(dialog).getByLabelText("Password");
    fireEvent.change(input, { target: { value: pw } });
    expect(within(dialog).getByText(message)).toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByRole("button", { name: "extensions.add" })).toBeDisabled();
  });

  it("toasts the error and keeps the form when create fails", async () => {
    apiPost.mockRejectedValue(new Error("Number already used"));
    const dialog = await openAdd();
    const user = ue();
    await user.type(within(dialog).getByLabelText("extensions.number"), "201");
    await user.type(within(dialog).getByLabelText("extensions.name"), "Dup");
    await user.click(within(dialog).getByRole("button", { name: "extensions.add" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Number already used"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores a second submit while create is pending", async () => {
    const d = deferred<unknown>();
    apiPost.mockReturnValue(d.promise);
    const dialog = await openAdd();
    const user = ue();
    await user.type(within(dialog).getByLabelText("extensions.number"), "204");
    await user.type(within(dialog).getByLabelText("extensions.name"), "D");
    await user.click(within(dialog).getByRole("button", { name: "extensions.add" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    fireEvent.submit(within(dialog).getByLabelText("extensions.number").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    d.resolve({});
  });
});

describe("ExtensionsPage edit", () => {
  it("loads spend limits and detail into the form", async () => {
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("201");
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Ali");
    await waitFor(() => expect(within(dialog).getByLabelText("Outbound CLI")).toHaveValue("02120000000"));
    expect(within(dialog).getByLabelText("Daily spend limit (min)")).toHaveValue(30);
    expect(within(dialog).getByLabelText("Monthly spend limit (min)")).toHaveValue(null);
    expect(within(dialog).getByRole("checkbox", { name: "International" })).toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "Mobile" })).not.toBeChecked();
    // Permissions, the recording mode and the forwarding condition are named in words, not as stored.
    expect(within(dialog).getByRole("checkbox", { name: "Short numbers (444)" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox", { name: "444" })).toBeNull();
    expect(within(dialog).getByLabelText("Recording")).toHaveTextContent(/^(Off|Always|external only)$/);
    expect(within(dialog).getAllByRole("combobox").some((c) => c.textContent === "Busy")).toBe(true);
    expect(within(dialog).getAllByRole("combobox").some((c) => c.textContent === "busy")).toBe(false);
    expect(within(dialog).getByRole("checkbox", { name: "Listen recordings" })).not.toBeChecked();
    expect(within(dialog).getByTitle("Ring seconds")).toHaveValue(35);
    // The secretary picker never offers the extension itself.
    await ue().click(within(dialog).getByRole("combobox", { name: "Secretary of" }));
    const lb = await screen.findByRole("listbox");
    expect(within(lb).queryByRole("option", { name: "201 — Ali" })).not.toBeInTheDocument();
    expect(within(lb).getByRole("option", { name: "202 — Ayse" })).toBeInTheDocument();
  });

  it("saves forwarding before the profile when mobile forward stays off, keeping stored ring seconds", async () => {
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("201");
    await waitFor(() => expect(within(dialog).getByTitle("Ring seconds")).toHaveValue(35));
    const user = ue();
    await user.clear(within(dialog).getByLabelText("Name"));
    await user.type(within(dialog).getByLabelText("Name"), "Ali Veli");
    await pickOption(within(dialog).getByRole("combobox", { name: "Recording" }), "external only");
    await pickOption(within(dialog).getByRole("combobox", { name: "Secretary of" }), "— none —");
    await user.click(within(dialog).getByRole("checkbox", { name: "Portal enabled" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "Block outbound" }));
    await user.clear(within(dialog).getByLabelText("Outbound CLI"));
    fireEvent.change(within(dialog).getByLabelText("Monthly spend limit (min)"), { target: { value: "500" } });
    fireEvent.change(within(dialog).getByLabelText("Daily spend limit (min)"), { target: { value: "" } });
    await user.click(within(dialog).getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved"));
    expect(apiPut.mock.calls[0]).toEqual([
      "/api/v1/admin/extensions/e1/forwarding",
      // Regression: ring seconds from the server used to be replaced by 20 on load.
      [{ condition: "busy", ringSeconds: 35, destType: "voicemail", destId: "201" }],
    ]);
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/extensions/e1", {
      name: "Ali Veli",
      portalEnabled: false,
      recordingMode: "external",
      bossSecretaryOf: null,
      callPermissions: {
        localFixed: true,
        mobile: false,
        short444: true,
        international: true,
        outboundBlocked: true,
        recording: true,
      },
      mobileForwardAllowed: false,
      recordingListenAllowed: false,
      outboundCli: null,
    });
    expect(apiPut.mock.calls[1]).toEqual([
      "/api/v1/admin/extensions/e1/spend-limit",
      { dailyLimitMinutes: null, monthlyLimitMinutes: 500 },
    ]);
    const putOrder = apiPut.mock.invocationCallOrder[0]!;
    expect(putOrder).toBeLessThan(apiPatch.mock.invocationCallOrder[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("refuses an external forward rule until mobile forward is enabled, then patches first", async () => {
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    await waitFor(() => expect(within(dialog).getByLabelText("Monthly spend limit (min)")).toHaveValue(900));
    const user = ue();
    // Default rule (noanswer → voicemail); switch it to an external number.
    await pickOption(within(dialog).getByRole("combobox", { name: "Type" }), "External number");
    await user.type(within(dialog).getByLabelText("Number"), "+905551112233");
    await user.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Enable Mobile forward OK before saving an external forward rule"),
    );
    expect(apiPut).not.toHaveBeenCalled();
    expect(apiPatch).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("checkbox", { name: "Mobile forward OK" }));
    await user.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved"));
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ mobileForwardAllowed: true, bossSecretaryOf: null });
    expect(apiPut.mock.calls[0]).toEqual([
      "/api/v1/admin/extensions/e2/forwarding",
      [{ condition: "noanswer", ringSeconds: 20, destType: "external", destId: "+905551112233" }],
    ]);
    expect(apiPatch.mock.invocationCallOrder[0]!).toBeLessThan(apiPut.mock.invocationCallOrder[0]!);
    expect(apiPut.mock.calls[1]).toEqual([
      "/api/v1/admin/extensions/e2/spend-limit",
      { dailyLimitMinutes: null, monthlyLimitMinutes: 900 },
    ]);
  });

  it("edits the rule list: add, change condition and ring time, hangup clears the target, remove", async () => {
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    const user = ue();
    await waitFor(() => expect(within(dialog).getAllByTitle("Ring seconds")).toHaveLength(1));
    await user.click(within(dialog).getByRole("button", { name: "Add rule" }));
    expect(within(dialog).getAllByTitle("Ring seconds")).toHaveLength(2);
    const conds = within(dialog).getAllByRole("combobox", { name: "Forwarding rules" });
    // Conditions are offered in words, not as stored codes.
    await ue().click(conds[0]!);
    expect(within(await screen.findByRole("listbox")).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "Always",
      "No answer",
      "Busy",
      "Unavailable",
    ]);
    await ue().keyboard("{Escape}");
    await pickOption(conds[0]!, "Always");
    fireEvent.change(within(dialog).getAllByTitle("Ring seconds")[0]!, { target: { value: "45" } });
    await pickOption(within(dialog).getAllByRole("combobox", { name: "Target" })[0]!, "203 — Can");
    await pickOption(within(dialog).getAllByRole("combobox", { name: "Type" })[1]!, "Hangup");
    // Remove a third rule again.
    await user.click(within(dialog).getByRole("button", { name: "Add rule" }));
    await user.click(within(dialog).getAllByRole("button", { name: "Remove" })[2]!);
    await user.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPut).toHaveBeenCalled());
    expect(apiPut.mock.calls[0]![1]).toEqual([
      { condition: "always", ringSeconds: 45, destType: "voicemail", destId: "203" },
      { condition: "busy", ringSeconds: 20, destType: "hangup", destId: null },
    ]);
  });

  it("does not carry the previous extension's rules into one whose detail fails to load", async () => {
    delete details.e3;
    delete spend.e3;
    renderPage(<ExtensionsPage />);
    let dialog = await openEdit("201");
    await waitFor(() => expect(within(dialog).getByTitle("Ring seconds")).toHaveValue(35));
    await ue().click(within(dialog).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    dialog = await openEdit("203");
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/extensions/e3"));
    // Both loads failed and are ignored: fields fall back to the row and defaults.
    expect(within(dialog).getByLabelText("Daily spend limit (min)")).toHaveValue(null);
    expect(within(dialog).getByRole("checkbox", { name: "International" })).not.toBeChecked();
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPut).toHaveBeenCalled());
    expect(apiPut.mock.calls[0]).toEqual([
      "/api/v1/admin/extensions/e3/forwarding",
      [{ condition: "noanswer", ringSeconds: 20, destType: "voicemail", destId: null }],
    ]);
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ bossSecretaryOf: "gone", recordingMode: "always" });
  });

  it("falls back to defaults for missing rule fields and row permissions", async () => {
    exts.push({
      id: "e4",
      number: "204",
      name: "Ece",
      dnd: false,
      portalEnabled: true,
      callPermissions: { localFixed: false, mobile: false, short444: false, international: true, outboundBlocked: true, recording: false },
    });
    NAMES["204"] = "Ece";
    details.e4 = { forwarding: [{ condition: "always", destType: "hangup", destId: null }], callPermissions: {} };
    spend.e4 = { dailyLimitMinutes: 15, monthlyLimitMinutes: 600 };
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("204");
    await waitFor(() => expect(within(dialog).getByLabelText("Daily spend limit (min)")).toHaveValue(15));
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPut).toHaveBeenCalledTimes(2));
    expect(apiPut.mock.calls[0]![1]).toEqual([{ condition: "always", ringSeconds: 20, destType: "hangup", destId: null }]);
    // Empty detail permissions reset to the defaults.
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({
      callPermissions: { localFixed: true, mobile: true, short444: true, international: false, outboundBlocked: false, recording: true },
    });
    expect(apiPut.mock.calls[1]![1]).toEqual({ dailyLimitMinutes: 15, monthlyLimitMinutes: 600 });
  });

  it("does not clear stored spend limits when they failed to load", async () => {
    delete spend.e2;
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/extensions/e2"));
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved"));
    // Regression: a PUT with two nulls used to wipe the limits the form never saw.
    expect(apiPut.mock.calls.map((c) => c[0])).toEqual(["/api/v1/admin/extensions/e2/forwarding"]);
  });

  it("sends spend limits typed after a failed load", async () => {
    delete spend.e2;
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/extensions/e2"));
    fireEvent.change(within(dialog).getByLabelText("Daily spend limit (min)"), { target: { value: "40" } });
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved"));
    expect(apiPut).toHaveBeenLastCalledWith("/api/v1/admin/extensions/e2/spend-limit", {
      dailyLimitMinutes: 40,
      monthlyLimitMinutes: null,
    });
  });

  it("ignores a late load for an extension that is no longer open", async () => {
    const spendA = deferred<unknown>();
    const detailA = deferred<unknown>();
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((path: string) => {
      if (path === "/api/v1/admin/extensions/e1/spend-limit") return spendA.promise;
      if (path === "/api/v1/admin/extensions/e1") return detailA.promise;
      return base(path);
    });
    renderPage(<ExtensionsPage />);
    await openEdit("201");
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const dialog = await openEdit("202");
    await waitFor(() => expect(within(dialog).getByLabelText("Monthly spend limit (min)")).toHaveValue(900));
    // A's answers arrive after B is open.
    spendA.resolve({ dailyLimitMinutes: 30, monthlyLimitMinutes: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(within(dialog).getByLabelText("Daily spend limit (min)")).toHaveValue(null);
    expect(within(dialog).getByLabelText("Monthly spend limit (min)")).toHaveValue(900);
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved"));
    expect(apiPut).toHaveBeenLastCalledWith("/api/v1/admin/extensions/e2/spend-limit", {
      dailyLimitMinutes: null,
      monthlyLimitMinutes: 900,
    });
  });

  it("ignores a late detail load for an extension that is no longer open", async () => {
    const detailA = deferred<unknown>();
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((path: string) => {
      if (path === "/api/v1/admin/extensions/e1") return detailA.promise;
      return base(path);
    });
    renderPage(<ExtensionsPage />);
    await openEdit("201");
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/extensions/e1"));
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const dialog = await openEdit("202");
    await waitFor(() => expect(within(dialog).getByLabelText("Monthly spend limit (min)")).toHaveValue(900));
    detailA.resolve(details.e1);
    await new Promise((r) => setTimeout(r, 20));
    // Regression: A's forwarding, permissions and CLI used to land in B's form.
    expect(within(dialog).getByTitle("Ring seconds")).toHaveValue(20);
    expect(within(dialog).getByLabelText("Outbound CLI")).toHaveValue("");
    expect(within(dialog).getByRole("checkbox", { name: "International" })).not.toBeChecked();
  });

  it("fills a generated password, validates a typed one and sends it on save", async () => {
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    const user = ue();
    const pw = within(dialog).getByLabelText("New password");
    fireEvent.change(pw, { target: { value: "bad" } });
    expect(within(dialog).getByText("At least 8 characters")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "common.save" })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Generate" }));
    const generated = (pw as HTMLInputElement).value;
    expect(generated).toMatch(/^[A-HJ-NP-Za-km-z2-9]{14}$/);
    await user.click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ portalPassword: generated });
  });

  it("toasts the save error and keeps the dialog open", async () => {
    apiPut.mockRejectedValueOnce(new Error("Mobile/external forward not allowed"));
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    await ue().click(within(dialog).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Mobile/external forward not allowed"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores Save while a save is pending", async () => {
    const d = deferred<unknown>();
    apiPut.mockReturnValueOnce(d.promise);
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    const save = within(dialog).getByRole("button", { name: "common.save" });
    await ue().click(save);
    await waitFor(() => expect(save).toBeDisabled());
    fireEvent.click(save);
    expect(apiPut).toHaveBeenCalledTimes(1);
    d.resolve({});
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved"));
  });

  it("resets the password now and reports failures", async () => {
    apiPost.mockResolvedValueOnce({ portalPassword: "Fresh-pass-9" });
    renderPage(<ExtensionsPage />);
    const dialog = await openEdit("202");
    const btn = within(dialog).getByRole("button", { name: "Generate new password now" });
    await ue().click(btn);
    // The new password stays in the editor until the admin dismisses it; the editor stays open.
    const shown = await within(dialog).findByRole("group", { name: "Password for extension 202" });
    expect(within(shown).getByText("Fresh-pass-9")).toBeInTheDocument();
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/extensions/e2/reset-password");
    await ue().click(within(shown).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("Fresh-pass-9")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Edit extension 202" })).toBeInTheDocument();
    // Closing the editor with the password still showing moves it to its own dialog.
    apiPost.mockResolvedValueOnce({ portalPassword: "Later-pass-3" });
    await ue().click(btn);
    await within(dialog).findByText("Later-pass-3");
    await ue().click(within(dialog).getByRole("button", { name: "common.cancel" }));
    const own = await screen.findByRole("dialog", { name: "Password for extension 202" });
    expect(within(own).getByText("Later-pass-3")).toBeInTheDocument();
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText("Later-pass-3")).not.toBeInTheDocument());
    await openEdit("202");
    apiPost.mockRejectedValueOnce(new Error("nope"));
    await ue().click(await screen.findByRole("button", { name: "Generate new password now" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("nope"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("closes on Escape", async () => {
    renderPage(<ExtensionsPage />);
    await openEdit("202");
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("ExtensionsPage CSV", () => {
  it("downloads the export as a CSV file", async () => {
    const body = new Blob(["\uFEFFnumber,name\n201,Ali"], { type: "text/csv" });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: async () => body });
    vi.stubGlobal("fetch", fetchMock);
    const createObjectURL = vi.fn(() => "blob:csv");
    Object.assign(URL, { createObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderPage(<ExtensionsPage />);
    await ue().click(await screen.findByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/admin/extensions/export", { credentials: "include" });
    const anchor = click.mock.instances[0] as unknown as HTMLAnchorElement;
    expect(anchor.download).toBe("extensions.csv");
    expect(anchor.href).toBe("blob:csv");
    // The server's bytes are saved untouched, byte-order mark included.
    expect(createObjectURL).toHaveBeenCalledWith(body);
    click.mockRestore();
  });

  it("toasts instead of saving an error body when the export request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403, statusText: "Forbidden", text: async () => "{}" }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderPage(<ExtensionsPage />);
    await ue().click(await screen.findByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("403 Forbidden"));
    expect(click).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it("imports a CSV and shows the one-time passwords", async () => {
    apiPost.mockResolvedValue({ created: 2, updated: 1, credentials: [{ number: "301", portalPassword: "pw-301-abc" }] });
    const { container } = renderPage(<ExtensionsPage />);
    await screen.findByText("Ali");
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = csvFile("number,name\n301,Eda");
    pickFile(input, file);
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/extensions/import", { csv: "number,name\n301,Eda" }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Import: +2 / ~1");
    expect(await screen.findByText("Imported extension passwords")).toBeInTheDocument();
    expect(screen.getByText("pw-301-abc")).toBeInTheDocument();
    // The input is cleared so the same file can be picked again.
    expect(input.value).toBe("");
  });

  it("imports without credentials and ignores an empty file pick", async () => {
    apiPost.mockResolvedValue({ created: 0, updated: 3, credentials: [] });
    const { container } = renderPage(<ExtensionsPage />);
    await screen.findByText("Ali");
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [] } });
    expect(apiPost).not.toHaveBeenCalled();
    // A headerless file in export order is still a CSV.
    pickFile(input, csvFile("\uFEFF\n301;Eda\n"));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Import: +0 / ~3"));
    expect(screen.queryByText("Imported extension passwords")).not.toBeInTheDocument();
  });

  it("toasts the import error", async () => {
    apiPost.mockRejectedValue(new Error("bad csv"));
    const { container } = renderPage(<ExtensionsPage />);
    await screen.findByText("Ali");
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    pickFile(input, csvFile("number,name\n301,Eda"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("bad csv"));
  });

  it("refuses a file that is not an extensions CSV without sending it", async () => {
    const { container } = renderPage(<ExtensionsPage />);
    await screen.findByText("Ali");
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    pickFile(input, csvFile("just some notes\nnot a table"));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "This is not an extensions CSV file: the first row must name the columns (number, name, …).",
      ),
    );
    pickFile(input, csvFile(""));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    expect(apiPost).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("reports an import that changed nothing as an error, not as a success", async () => {
    apiPost.mockResolvedValue({ created: 0, updated: 0, credentials: [] });
    const { container } = renderPage(<ExtensionsPage />);
    await screen.findByText("Ali");
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    pickFile(input, csvFile("number,name\nabc,"));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("No extension was imported. Check the numbers and names in the file."),
    );
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe("ExtensionsPage edge paths", () => {
  it("refuses a second delete of the pending row but deletes another row", async () => {
    apiDelete.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValueOnce({});
    renderPage(<ExtensionsPage />);
    const row = (await screen.findByText("Ali")).closest("tr") as HTMLElement;
    const del = within(row).getByRole("button", { name: "common.delete" });
    await ue().click(del);
    await confirmDelete();
    await waitFor(() => expect(del).toBeDisabled());

    invokeClick(del);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    const other = screen.getByText("Can").closest("tr") as HTMLElement;
    await ue().click(within(other).getByRole("button", { name: "common.delete" }));
    await confirmDelete();
    expect(apiDelete).toHaveBeenLastCalledWith("/api/v1/admin/extensions/e3");
  });

  it("offers only 'none' as a boss while the extension list is reloading", async () => {
    const { client } = renderPage(<ExtensionsPage />);
    const dialog = await openEdit("201");
    const reload = deferred<unknown>();
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) =>
      path === "/api/v1/admin/extensions" ? reload.promise : base(path),
    );
    act(() => {
      void client.resetQueries({ queryKey: ["extensions"] });
    });

    await ue().click(within(dialog).getByRole("combobox", { name: "Secretary of" }));
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getAllByRole("option").map((o) => o.textContent)).toEqual(["— none —"]);
    reload.resolve(exts);
  });
});
