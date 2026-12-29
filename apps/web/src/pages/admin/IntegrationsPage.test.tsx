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

import { IntegrationsPage } from "./IntegrationsPage";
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
    expect(input).toHaveValue("https://example.com/webhook");
    await user.clear(input);
    set(input, "https://erp.test/in");
    await user.click(within(dialog).getByRole("button", { name: "common.create" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/webhooks", {
        url: "https://erp.test/in",
        events: ["call.ended", "call.missed"],
        active: true,
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(refetches("/api/v1/admin/webhooks")).toBe(2));
  });

  it("toasts the error and keeps the form open when webhook create fails", async () => {
    apiPost.mockRejectedValue(new Error("Invalid url"));
    renderPage(<IntegrationsPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog", { name: "Webhooks" });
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
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: timeout"));
  });

  it("deletes a webhook and toasts the result, or the error", async () => {
    apiDelete.mockResolvedValueOnce({});
    renderPage(<IntegrationsPage />);
    const row = (await screen.findByText("https://crm.test/hook")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Webhook deleted"));
    apiDelete.mockRejectedValueOnce(new Error("gone"));
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: gone"));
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
    await user.clear(within(dialog).getByLabelText("Name"));
    set(within(dialog).getByLabelText("Name"), "Shop");
    const did = within(dialog).getByLabelText("Virtual DID");
    await user.clear(did);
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
    await user.click(within(dialog).getByRole("button", { name: "Create widget" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    fireEvent.submit(within(dialog).getByLabelText("Name").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    reject(new Error("Number taken"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Number taken"));
  });

  it("shows the embed code and copies it", async () => {
    renderPage(<IntegrationsPage />);
    const row = (await screen.findByText("Site")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Site" });
    const code = `<script src="${window.location.origin}/widget.js" data-widget="pk_live_1" async></script>`;
    expect(within(dialog).getByText(code)).toBeInTheDocument();
    expect(within(dialog).getByText(/· DID/)).toHaveTextContent("7001");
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
    await waitFor(() => expect(toastMessage).toHaveBeenCalledWith("Widget deleted"));
    expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/widgets/wg1");
    apiDelete.mockRejectedValueOnce(new Error("busy"));
    await ue().click(within(row).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: busy"));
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
      await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/api-keys/k1"));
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
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: in use"));
      expect(screen.getByRole("dialog", { name: "Add key" })).toBeInTheDocument();
    });

    it("ignores a repeat revoke while the first is pending", async () => {
      let resolve!: (v: unknown) => void;
      apiDelete.mockReturnValue(new Promise((r) => (resolve = r)));
      renderPage(<IntegrationsPage />);
      const row = (await screen.findByText("Legacy")).closest("tr") as HTMLElement;
      const btn = within(row).getByRole("button", { name: "Revoke" });
      await ue().click(btn);
      await waitFor(() => expect(btn).toBeDisabled());
      fireEvent.click(btn);
      // Even a handler call that gets past `disabled` is refused.
      invokeClick(btn);
      expect(apiDelete).toHaveBeenCalledTimes(1);
      resolve({});
    });
  });
});
