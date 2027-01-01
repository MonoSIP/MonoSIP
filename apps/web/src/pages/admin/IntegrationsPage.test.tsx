import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickOption, renderPage, ue } from "./admin-flows.test-utils";
import { invokeClick } from "./admin-cov.test-utils";

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastMessage = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: vi.fn(),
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
    message: (...a: unknown[]) => toastMessage(...a),
  },
}));

import { IntegrationsPage, isIpOrCidr } from "./IntegrationsPage";
import i18n, { tr } from "../../i18n";

let hooks: Array<{ id: string; url: string; active: boolean }>;
let keys: Array<Record<string, unknown>>;
let widgets: Array<Record<string, unknown>>;
const writeText = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  hooks = [{ id: "w1", url: "https://crm.test/hook", active: true }];
  keys = [];
  widgets = [];
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/webhooks") return hooks;
    if (path === "/api/v1/admin/api-keys") return keys;
    if (path === "/api/v1/admin/widgets") return widgets;
    if (path === "/api/v1/admin/queues") return [{ id: "q1", number: "800", name: "Sales" }];
    return [];
  });
  writeText.mockResolvedValue(undefined);
});

/** userEvent.setup() installs its own clipboard; put ours back right before a copy. */
function stubClipboard() {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

afterEach(async () => {
  await i18n.changeLanguage("en");
});

vi.setConfig({ testTimeout: 20_000 });

/** userEvent.type is slow under load; these fields only need their final value. */
function set(el: HTMLElement, value: string) {
  fireEvent.change(el, { target: { value } });
}

/** Answers the delete confirmation and returns the text it asked. */
async function confirmDelete() {
  const ask = await screen.findByRole("alertdialog");
  const text = ask.textContent ?? "";
  await ue().click(within(ask).getByRole("button", { name: "Delete" }));
  return text;
}

function refetches(path: string) {
  return apiGet.mock.calls.filter((c) => c[0] === path).length;
}

describe("IntegrationsPage webhooks", () => {
  it("creates a webhook with the typed URL and refetches", async () => {
    apiPost.mockResolvedValue({ id: "w2" });
    renderPage(<IntegrationsPage />);
    await screen.findByText("https://crm.test/hook");
    const user = ue();
    await user.click(screen.getByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Webhooks" });
    const input = within(dialog).getByLabelText("Webhook URL");
    // The example address is a placeholder: a pre-filled field would be saved as typed.
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("placeholder", "https://example.com/webhook");
    set(input, " https://erp.test/in ");
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/webhooks", {
        url: "https://erp.test/in",
        events: ["call.ended", "call.missed"],
        active: true,
      }),
    );
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Webhook created"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(refetches("/api/v1/admin/webhooks")).toBe(2));
  });

  it.each(["", "   ", "crm.test/hook", "ftp://crm.test/hook"])(
    "refuses to create a webhook whose URL is %j",
    async (value) => {
      renderPage(<IntegrationsPage />);
      const user = ue();
      await user.click(await screen.findByRole("button", { name: "common.create" }));
      const dialog = await screen.findByRole("dialog", { name: "Webhooks" });
      set(within(dialog).getByLabelText("Webhook URL"), value);
      await user.click(within(dialog).getByRole("button", { name: "common.create" }));
      expect(toastError).toHaveBeenCalledWith(
        "Webhook URL: enter an address that starts with http:// or https://",
      );
      expect(apiPost).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    },
  );

  it("forgets an abandoned URL when the dialog is closed", async () => {
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    set(within(await screen.findByRole("dialog")).getByLabelText("Webhook URL"), "https://draft.test");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "common.create" }));
    expect(within(await screen.findByRole("dialog")).getByLabelText("Webhook URL")).toHaveValue("");
  });

  it("shows a retry notice instead of an empty table when the webhooks fail to load", async () => {
    let fail = true;
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/webhooks" && fail) throw new Error("boom");
      return base(path);
    });
    renderPage(<IntegrationsPage />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this list");
    // Only the failed list is replaced.
    expect(screen.getAllByRole("table")).toHaveLength(2);
    fail = false;
    await ue().click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("https://crm.test/hook")).toBeInTheDocument();
  });

  it("toasts the error and keeps the form open when webhook create fails", async () => {
    apiPost.mockRejectedValue(new Error("Invalid url"));
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Webhooks" });
    set(within(dialog).getByLabelText("Webhook URL"), "https://erp.test/in");
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    // Regression: the mutation had no error handler, so a failure was silent.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Invalid url"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores a repeat submit while the webhook is being created", async () => {
    let resolve!: (v: unknown) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Webhooks" });
    set(within(dialog).getByLabelText("Webhook URL"), "https://erp.test/in");
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    fireEvent.submit(within(dialog).getByLabelText("Webhook URL").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    resolve({});
  });

  it.each([
    [{ ok: true, status: 204 }, "success", "Test OK (204)"],
    [{ ok: true }, "success", "Test OK ()"],
    [{ ok: false, error: "ECONNREFUSED" }, "error", "ECONNREFUSED"],
    [{ ok: false }, "error", "Test failed"],
  ])("reports a webhook test result %#", async (result, kind, text) => {
    apiPost.mockResolvedValue(result);
    renderPage(<IntegrationsPage />);
    await ue().click(await screen.findByRole("button", { name: "Test" }));
    const spy = kind === "success" ? toastSuccess : toastError;
    await waitFor(() => expect(spy).toHaveBeenCalledWith(text));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/webhooks/w1/test");
  });

  it("toasts when the webhook test request itself fails", async () => {
    apiPost.mockRejectedValue(new Error("timeout"));
    renderPage(<IntegrationsPage />);
    await ue().click(await screen.findByRole("button", { name: "Test" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("timeout"));
  });

  it("deletes a webhook and toasts the result, or the error", async () => {
    apiDelete.mockResolvedValueOnce({});
    renderPage(<IntegrationsPage />);
    const row = (await screen.findByText("https://crm.test/hook")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    // Nothing is deleted until the question naming the webhook is answered.
    await screen.findByRole("alertdialog");
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await confirmDelete()).toContain("webhook https://crm.test/hook");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Webhook deleted"));
    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/webhooks/w1");
    await waitFor(() => expect(refetches("/api/v1/admin/webhooks")).toBe(2));
    apiDelete.mockRejectedValueOnce(new Error("gone"));
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    await confirmDelete();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("gone"));
    // Reloaded after the refusal too: the row may already be gone on the server.
    await waitFor(() => expect(refetches("/api/v1/admin/webhooks")).toBe(3));
  });

  it("keeps the webhook when the confirmation is cancelled", async () => {
    renderPage(<IntegrationsPage />);
    const row = (await screen.findByText("https://crm.test/hook")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    const ask = await screen.findByRole("alertdialog");
    await ue().click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiDelete).not.toHaveBeenCalled();
  });
});

describe("IntegrationsPage widgets", () => {
  beforeEach(() => {
    widgets = [
      { id: "wg1", publicKey: "pk_live_1", name: "Site", number: "7001", enabled: true },
      { id: "wg2", publicKey: "pk_old", name: "Old", number: "7002", enabled: false },
    ];
  });

  it("lists widgets and marks disabled ones", async () => {
    renderPage(<IntegrationsPage />);
    expect(await screen.findByText("Site")).toBeInTheDocument();
    expect(screen.getByText("Old (disabled)")).toBeInTheDocument();
    expect(screen.getByText("pk_live_1")).toBeInTheDocument();
  });

  it("creates a widget from the form", async () => {
    apiPost.mockResolvedValue({ id: "wg3", publicKey: "pk_new" });
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Create widget" }));
    const dialog = await screen.findByRole("dialog", { name: "Create widget" });
    // Example values are placeholders, never a value that would be saved as typed.
    expect(within(dialog).getByLabelText("Name")).toHaveValue("");
    expect(within(dialog).getByLabelText("Name")).toHaveAttribute("placeholder", "Website");
    set(within(dialog).getByLabelText("Name"), " Shop ");
    const did = within(dialog).getByLabelText("Virtual DID");
    expect(did).toHaveValue("");
    expect(did).toHaveAttribute("placeholder", "7001");
    // A new widget has no Enabled switch: it is created enabled.
    expect(within(dialog).queryByRole("checkbox", { name: "Enabled" })).not.toBeInTheDocument();
    // Non-digits are stripped as you type.
    set(did, "70-a09");
    expect(did).toHaveValue("7009");
    await pickOption(within(dialog).getByRole("combobox", { name: "Target" }), "800 — Sales");
    set(within(dialog).getByLabelText("Allowed websites"), "shop.test\n*.shop.test, ");
    const prefixes = within(dialog).getByLabelText("Call-back prefixes");
    expect(prefixes).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox", { name: "Enable call-back form" }));
    expect(prefixes).toBeEnabled();
    await user.clear(prefixes);
    set(prefixes, "05, 90,");
    await user.click(within(dialog).getByRole("button", { name: "Create widget" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/widgets", {
        name: "Shop",
        number: "7009",
        destType: "queue",
        destId: "800",
        allowedOrigins: ["shop.test", "*.shop.test"],
        browserCallEnabled: true,
        callbackEnabled: true,
        callbackPrefixes: ["05", "90"],
        enabled: true,
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Widget pk_new created");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("toasts the widget create error and ignores a repeat submit while pending", async () => {
    let reject!: (e: unknown) => void;
    apiPost.mockReturnValue(new Promise((_, rej) => (reject = rej)));
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Create widget" }));
    const dialog = await screen.findByRole("dialog", { name: "Create widget" });
    set(within(dialog).getByLabelText("Name"), "Shop");
    set(within(dialog).getByLabelText("Virtual DID"), "7009");
    await pickOption(within(dialog).getByRole("combobox", { name: "Type" }), "Hangup");
    await user.click(within(dialog).getByRole("button", { name: "Create widget" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    expect(apiPost.mock.calls[0]![1]).toMatchObject({ destType: "hangup", destId: null, callbackEnabled: false });
    fireEvent.submit(within(dialog).getByLabelText("Name").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    reject(new Error("Number taken"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Number taken"));
  });

  it("refuses an incomplete widget and names the field", async () => {
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Create widget" }));
    const dialog = await screen.findByRole("dialog", { name: "Create widget" });
    const submit = () => user.click(within(dialog).getByRole("button", { name: "Create widget" }));

    await submit();
    expect(toastError).toHaveBeenLastCalledWith("Name: enter a name for the widget");
    set(within(dialog).getByLabelText("Name"), "Shop");
    await submit();
    expect(toastError).toHaveBeenLastCalledWith("Virtual DID: enter 2 to 20 digits");
    set(within(dialog).getByLabelText("Virtual DID"), "7");
    await submit();
    expect(toastError).toHaveBeenLastCalledWith("Virtual DID: enter 2 to 20 digits");
    set(within(dialog).getByLabelText("Virtual DID"), "7009");
    // The form opens on Queue with nothing picked.
    await submit();
    expect(toastError).toHaveBeenLastCalledWith("Target: choose where the calls go");
    await pickOption(within(dialog).getByRole("combobox", { name: "Target" }), "800 — Sales");
    await user.click(within(dialog).getByRole("checkbox", { name: "Enable call-back form" }));
    await submit();
    expect(toastError).toHaveBeenLastCalledWith("Call-back prefixes: enter at least one prefix");
    expect(toastError).toHaveBeenCalledTimes(5);
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("edits a widget through PATCH, keeping what the form shows", async () => {
    widgets = [
      {
        id: "wg1",
        publicKey: "pk_live_1",
        name: "Site",
        number: "7001",
        destType: "queue",
        destId: "800",
        allowedOrigins: ["shop.test"],
        callbackEnabled: true,
        callbackPrefixes: ["05", "90"],
        enabled: true,
      },
    ];
    apiPatch.mockResolvedValue({ id: "wg1", publicKey: "pk_live_1" });
    renderPage(<IntegrationsPage />);
    const user = ue();
    const row = (await screen.findByText("Site")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Site" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Site");
    expect(within(dialog).getByLabelText("Virtual DID")).toHaveValue("7001");
    expect(within(dialog).getByLabelText("Allowed websites")).toHaveValue("shop.test");
    expect(within(dialog).getByLabelText("Call-back prefixes")).toHaveValue("05, 90");
    set(within(dialog).getByLabelText("Name"), "Site TR");
    await user.click(within(dialog).getByRole("checkbox", { name: "Enabled" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/widgets/wg1", {
        name: "Site TR",
        number: "7001",
        destType: "queue",
        destId: "800",
        allowedOrigins: ["shop.test"],
        callbackEnabled: true,
        callbackPrefixes: ["05", "90"],
        enabled: false,
      }),
    );
    expect(apiPost).not.toHaveBeenCalled();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(refetches("/api/v1/admin/widgets")).toBe(2));
  });

  it("shows a retry notice when the widgets fail to load", async () => {
    let fail = true;
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/widgets" && fail) throw new Error("boom");
      return base(path);
    });
    renderPage(<IntegrationsPage />);
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("table")).toHaveLength(2);
    fail = false;
    await ue().click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("pk_live_1")).toBeInTheDocument();
  });

  it("shows the embed code and copies it", async () => {
    renderPage(<IntegrationsPage />);
    const row = (await screen.findByText("Site")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Site" });
    const code = `<script src="${window.location.origin}/widget.js" data-widget="pk_live_1" async></script>`;
    expect(within(dialog).getByText(code)).toBeInTheDocument();
    stubClipboard();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy embed" }));
    expect(writeText).toHaveBeenCalledWith(code);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Embed code copied"));
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("reports a failed embed copy instead of claiming success", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    renderPage(<IntegrationsPage />);
    const row = (await screen.findByText("Site")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Site" });
    stubClipboard();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy embed" }));
    // Regression: success was toasted before the clipboard promise settled.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Copy failed"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("deletes a widget, or toasts the error", async () => {
    apiDelete.mockResolvedValueOnce({});
    renderPage(<IntegrationsPage />);
    const row = (await screen.findByText("Site")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "Delete" }));
    await screen.findByRole("alertdialog");
    expect(apiDelete).not.toHaveBeenCalled();
    expect(await confirmDelete()).toContain("widget Site");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Widget deleted"));
    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/widgets/wg1");
    apiDelete.mockRejectedValueOnce(new Error("busy"));
    await ue().click(within(row).getByRole("button", { name: "Delete" }));
    await confirmDelete();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("busy"));
  });
});

describe("IntegrationsPage API keys", () => {
  it("shows the empty state", async () => {
    renderPage(<IntegrationsPage />);
    expect(await screen.findByText("No API keys yet.")).toBeInTheDocument();
  });

  it("links the help icon to the English or Turkish API docs", async () => {
    renderPage(<IntegrationsPage />);
    await ue().click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    expect(within(dialog).getByRole("link", { name: "API documentation" })).toHaveAttribute(
      "href",
      "https://www.monosip.com/docs/integrations/#api",
    );
  });

  it("links to the Turkish docs when the UI is Turkish", async () => {
    await i18n.changeLanguage("tr");
    renderPage(<IntegrationsPage />);
    await ue().click(await screen.findByRole("button", { name: tr("Add key") }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("link", { name: tr("API documentation") })).toHaveAttribute(
      "href",
      "https://www.monosip.com/tr/docs/integrations/#api",
    );
  });

  it("issues a new key with all fields and reveals the barrier once", async () => {
    apiPost.mockResolvedValue({ key: "msk_live_abc", barrier: "bar_123" });
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    expect(within(dialog).getByRole("checkbox", { name: "cdr" })).toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "originate" })).toBeChecked();
    set(within(dialog).getByLabelText("Key name"), "  CRM  ");
    await user.click(within(dialog).getByRole("checkbox", { name: "cdr" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "status" }));
    set(within(dialog).getByLabelText("Allowed IPs"), "10.0.0.0/8\n, 192.168.1.5");
    set(within(dialog).getByLabelText("Number prefixes"), "90, 0212");
    set(within(dialog).getByLabelText("Calls per minute"), " 30 ");
    set(within(dialog).getByLabelText("Concurrent calls"), "4");
    fireEvent.change(within(dialog).getByLabelText("Expires"), { target: { value: "2027-01-31T12:00" } });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/api-keys", {
      name: "CRM",
      permissions: ["originate", "status"],
      allowedIps: ["10.0.0.0/8", "192.168.1.5"],
      prefixes: ["90", "0212"],
      callsPerMinute: 30,
      maxConcurrent: 4,
      expiresAt: new Date("2027-01-31T12:00").toISOString(),
    });
    const reveal = await screen.findByRole("dialog", { name: "Key barrier" });
    expect(within(reveal).getByText("msk_live_abc")).toBeInTheDocument();
    expect(within(reveal).getByText("bar_123")).toBeInTheDocument();
    // The reveal cannot be dismissed with Escape.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Key barrier" })).toBeInTheDocument();

    const copies = within(reveal).getAllByRole("button", { name: "Copy" });
    stubClipboard();
    fireEvent.click(copies[1]!);
    expect(writeText).toHaveBeenCalledWith("bar_123");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Copied"));
    writeText.mockRejectedValueOnce(new Error("denied"));
    stubClipboard();
    fireEvent.click(copies[0]!);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Copy failed"));

    await user.click(within(reveal).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("refuses a key whose name is blank", async () => {
    renderPage(<IntegrationsPage />);
    await ue().click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    set(within(dialog).getByLabelText("Key name"), "   ");
    await ue().click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Key name: enter a name"));
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Add key" })).toBeInTheDocument();
  });

  it("refuses an allowed-IP entry that is not an address and names it", async () => {
    apiPost.mockResolvedValue({});
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    set(within(dialog).getByLabelText("Key name"), "CRM");
    set(within(dialog).getByLabelText("Allowed IPs"), "10.0.0.5\noffice-vpn\n192.168.1.0/24");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Allowed IPs: office-vpn is not an IP address or CIDR range"),
    );
    expect(apiPost).not.toHaveBeenCalled();

    set(within(dialog).getByLabelText("Allowed IPs"), "10.0.0.5\n2001:db8::/32");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![1]).toMatchObject({ allowedIps: ["10.0.0.5", "2001:db8::/32"] });
  });

  it.each([
    ["10.0.0.5", true],
    ["192.168.1.0/24", true],
    ["0.0.0.0/0", true],
    ["2001:db8::1", true],
    ["::1", true],
    ["::", true],
    ["2001:db8::/32", true],
    ["2001:0db8:0000:0000:0000:0000:0000:0001", true],
    ["fe80::1/128", true],
    ["256.1.1.1", false],
    ["10.0.0", false],
    ["10.0.0.5/33", false],
    ["10.0.0.5/", false],
    ["10.0.0.5/8/8", false],
    ["office-vpn", false],
    ["example.com", false],
    ["2001:db8::1::2", false],
    ["2001:db8:1", false],
    ["1:2:3:4:5:6:7:8::", false],
    ["2001:db8::12345", false],
    ["2001:db8::/129", false],
    ["", false],
  ])("isIpOrCidr(%j) is %s", (value, expected) => {
    expect(isIpOrCidr(value)).toBe(expected);
  });

  it("rejects a limit that is not a positive whole number", async () => {
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    set(within(dialog).getByLabelText("Key name"), "x");
    set(within(dialog).getByLabelText("Concurrent calls"), "2.5");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Enter a whole number, or leave the limit empty"));
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("rejects an expiry that is not a readable date", async () => {
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    set(within(dialog).getByLabelText("Key name"), "x");
    // jsdom sanitizes datetime-local values, so feed the raw text past the input.
    const expires = within(dialog).getByLabelText("Expires");
    Object.defineProperty(expires, "value", { configurable: true, get: () => "next tuesday" });
    fireEvent.change(expires);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Enter a date, or leave expiry empty"));
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("closes the key form with Escape", async () => {
    renderPage(<IntegrationsPage />);
    await ue().click(await screen.findByRole("button", { name: "Add key" }));
    await screen.findByRole("dialog", { name: "Add key" });
    await ue().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("toasts the create error", async () => {
    apiPost.mockRejectedValue(new Error("Name taken"));
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    set(within(dialog).getByLabelText("Key name"), "x");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Name taken"));
  });

  it("cancels the key form", async () => {
    renderPage(<IntegrationsPage />);
    await ue().click(await screen.findByRole("button", { name: "Add key" }));
    const dialog = await screen.findByRole("dialog", { name: "Add key" });
    await ue().click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  describe("with an existing key", () => {
    beforeEach(() => {
      keys = [
        {
          id: "k1",
          name: "CRM",
          keyPrefix: "msk_ab",
          permissions: ["cdr", "status"],
          allowedIps: ["10.0.0.1"],
          prefixes: ["90", "0212"],
          callsPerMinute: 12,
          maxConcurrent: 3,
          expiresAt: "2027-03-04T05:06:00.000Z",
        },
        { id: "k2", name: "Legacy", keyPrefix: "msk_cd", key: "msk_cd_full", permissions: [], expiresAt: "not-a-date" },
        { id: "k3", name: "Bare", keyPrefix: "msk_ef" },
      ];
    });

    it("lists keys with their permissions", async () => {
      renderPage(<IntegrationsPage />);
      const r1 = (await screen.findByText("CRM")).closest("tr") as HTMLElement;
      expect(within(r1).getByText("msk_ab")).toBeInTheDocument();
      expect(within(r1).getByText("cdr, status")).toBeInTheDocument();
      const r2 = screen.getByText("Legacy").closest("tr") as HTMLElement;
      expect(within(r2).getByText("msk_cd_full")).toBeInTheDocument();
      expect(within(r2).getByText("—")).toBeInTheDocument();
      const r3 = screen.getByText("Bare").closest("tr") as HTMLElement;
      expect(within(r3).getByText("—")).toBeInTheDocument();
    });

    it("prefills the edit form and patches the key without a reveal", async () => {
      apiPatch.mockResolvedValue({ id: "k1" });
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("CRM")).closest("tr") as HTMLElement;
      const user = ue();
      await user.click(within(row).getByRole("button", { name: "Edit" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit" });
      expect(within(dialog).getByLabelText("Key name")).toHaveValue("CRM");
      expect(within(dialog).getByLabelText("Allowed IPs")).toHaveValue("10.0.0.1");
      expect(within(dialog).getByLabelText("Number prefixes")).toHaveValue("90, 0212");
      expect(within(dialog).getByLabelText("Calls per minute")).toHaveValue("12");
      expect(within(dialog).getByLabelText("Concurrent calls")).toHaveValue("3");
      const d = new Date("2027-03-04T05:06:00.000Z");
      const pad = (n: number) => String(n).padStart(2, "0");
      expect(within(dialog).getByLabelText("Expires")).toHaveValue(
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`,
      );
      // Clearing optional fields sends nulls.
      await user.clear(within(dialog).getByLabelText("Calls per minute"));
      await user.clear(within(dialog).getByLabelText("Concurrent calls"));
      fireEvent.change(within(dialog).getByLabelText("Expires"), { target: { value: "" } });
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/api-keys/k1", {
          name: "CRM",
          permissions: ["cdr", "status"],
          allowedIps: ["10.0.0.1"],
          prefixes: ["90", "0212"],
          callsPerMinute: null,
          maxConcurrent: null,
          expiresAt: null,
        }),
      );
      expect(toastSuccess).toHaveBeenCalledWith("Saved");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("starts blank for a key with an unreadable expiry or no limits", async () => {
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("Legacy")).closest("tr") as HTMLElement;
      await ue().click(within(row).getByRole("button", { name: "Edit" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit" });
      expect(within(dialog).getByLabelText("Expires")).toHaveValue("");
      expect(within(dialog).getByLabelText("Calls per minute")).toHaveValue("");
      expect(within(dialog).getByRole("checkbox", { name: "cdr" })).not.toBeChecked();
    });

    it("opens a key with no permissions list", async () => {
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("Bare")).closest("tr") as HTMLElement;
      await ue().click(within(row).getByRole("button", { name: "Edit" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit" });
      // Falls back to the default permission set.
      expect(within(dialog).getByRole("checkbox", { name: "originate" })).toBeChecked();
      expect(within(dialog).getByLabelText("Allowed IPs")).toHaveValue("");
    });

    it("rotates the barrier and reveals it, or toasts the error", async () => {
      apiPost.mockRejectedValueOnce(new Error("locked"));
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("CRM")).closest("tr") as HTMLElement;
      await ue().click(within(row).getByRole("button", { name: "Edit" }));
      let dialog = await screen.findByRole("dialog", { name: "Edit" });
      await ue().click(within(dialog).getByRole("button", { name: "New barrier" }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("locked"));
      apiPost.mockResolvedValueOnce({ key: "msk_ab_full", barrier: "bar_new" });
      dialog = screen.getByRole("dialog", { name: "Edit" });
      await ue().click(within(dialog).getByRole("button", { name: "New barrier" }));
      expect(apiPost).toHaveBeenLastCalledWith("/api/v1/admin/api-keys/k1/barrier");
      const reveal = await screen.findByRole("dialog", { name: "Key barrier" });
      expect(within(reveal).getByText("bar_new")).toBeInTheDocument();
    });

    it("revokes the key being edited and closes its form", async () => {
      apiDelete.mockResolvedValue({});
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("CRM")).closest("tr") as HTMLElement;
      await ue().click(within(row).getByRole("button", { name: "Edit" }));
      await screen.findByRole("dialog", { name: "Edit" });
      // The modal makes the page inert; click the row button directly.
      fireEvent.click(within(row).getByRole("button", { name: "Revoke", hidden: true }));
      expect(await confirmDelete()).toContain("API key CRM");
      await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/api-keys/k1"));
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("API key revoked"));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(refetches("/api/v1/admin/api-keys")).toBe(2));
    });

    it("revokes another key while the form is open for a new one, and toasts failures", async () => {
      apiDelete.mockRejectedValueOnce(new Error("in use"));
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("Legacy")).closest("tr") as HTMLElement;
      await ue().click(screen.getByRole("button", { name: "Add key" }));
      await screen.findByRole("dialog", { name: "Add key" });
      fireEvent.click(within(row).getByRole("button", { name: "Revoke", hidden: true }));
      await confirmDelete();
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("in use"));
      expect(screen.getByRole("dialog", { name: "Add key" })).toBeInTheDocument();
    });

    it("ignores a repeat revoke while the first is pending", async () => {
      let resolve!: (v: unknown) => void;
      apiDelete.mockReturnValue(new Promise((r) => (resolve = r)));
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("Legacy")).closest("tr") as HTMLElement;
      const btn = within(row).getByRole("button", { name: "Revoke" });
      await ue().click(btn);
      // Nothing is revoked until the question is answered.
      await screen.findByRole("alertdialog");
      expect(apiDelete).not.toHaveBeenCalled();
      await confirmDelete();
      await waitFor(() => expect(btn).toBeDisabled());
      fireEvent.click(btn);
      // Even a handler call that gets past `disabled` is refused.
      invokeClick(btn);
      expect(apiDelete).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      resolve({});
    });

    it("shows a retry notice when the keys fail to load", async () => {
      let fail = true;
      const base = apiGet.getMockImplementation()!;
      apiGet.mockImplementation(async (path: string) => {
        if (path === "/api/v1/admin/api-keys" && fail) throw new Error("boom");
        return base(path);
      });
      renderPage(<IntegrationsPage />);
      const alert = await screen.findByRole("alert");
      expect(screen.queryByText("No API keys yet.")).not.toBeInTheDocument();
      fail = false;
      await ue().click(within(alert).getByRole("button", { name: "Try again" }));
      expect(await screen.findByText("CRM")).toBeInTheDocument();
    });
  });
});
