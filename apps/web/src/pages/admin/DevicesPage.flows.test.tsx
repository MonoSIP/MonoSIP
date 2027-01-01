import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Flow tests for the admin Devices page: list, add (with every field), QR
 * provisioning (with and without a provisioning URL), copy, close and delete,
 * plus the API failure paths. `api` and `sonner` are the mocked boundaries.
 */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastMessage = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: vi.fn(),
    put: vi.fn(),
    delete: (...a: unknown[]) => apiDelete(...a),
  },
}));
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: (...a: unknown[]) => toastMessage(...a),
  },
}));

import { DevicesPage } from "./DevicesPage";

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DevicesPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

type Dev = {
  id: string;
  extensionId: string;
  model: string | null;
  mac: string | null;
  provisioningProfile: string | null;
};

function seed(devices: Dev[], qr?: unknown) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/devices") return devices;
    if (path === "/api/v1/admin/extensions") return [{ id: "e1", number: "201", name: "Ali" }];
    if (path.endsWith("/qr")) {
      if (qr instanceof Error) throw qr;
      return qr;
    }
    return [];
  });
}

async function chooseOption(combobox: HTMLElement, name: string) {
  await userEvent.click(combobox);
  await userEvent.click(await screen.findByRole("option", { name }));
}

const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, "clipboard", realClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
});

describe("DevicesPage list", () => {
  it("shows the empty state when there are no devices", async () => {
    seed([]);
    renderPage();
    expect(await screen.findByText("No devices yet.")).toBeInTheDocument();
  });

  it("labels rows by extension number, falling back to a short id and dashes", async () => {
    seed([
      { id: "d1", extensionId: "e1", model: "T46U", mac: "aa:bb", provisioningProfile: "yealink" },
      { id: "d2", extensionId: "abcdef1234567890", model: null, mac: null, provisioningProfile: null },
    ]);
    renderPage();

    const known = (await screen.findByText("T46U")).closest("tr") as HTMLElement;
    expect(within(known).getByText("201")).toBeInTheDocument();
    expect(within(known).getByText("aa:bb")).toBeInTheDocument();
    expect(within(known).getByText("yealink")).toBeInTheDocument();

    const orphan = screen.getByText("abcdef12").closest("tr") as HTMLElement;
    expect(within(orphan).getAllByText("—")).toHaveLength(3);
  });
});

describe("DevicesPage add device", () => {
  it("posts every field, trims the MAC, then closes the form and refetches", async () => {
    seed([]);
    apiPost.mockResolvedValue({ id: "d9" });
    renderPage();

    await screen.findByText("No devices yet.");
    await userEvent.click(screen.getByRole("button", { name: "Add device" }));
    const dialog = await screen.findByRole("dialog");
    const [extSelect, profileSelect] = within(dialog).getAllByRole("combobox");
    await chooseOption(extSelect!, "201 — Ali");
    await chooseOption(profileSelect!, "fanvil");
    const modelInput = within(dialog).getByPlaceholderText("Model");
    await userEvent.clear(modelInput);
    await userEvent.type(modelInput, "X4U");
    await userEvent.type(within(dialog).getByPlaceholderText("MAC (aa:bb:…)"), "  00:11:22:33:44:55 ");
    const devicesCalls = apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/devices").length;
    await userEvent.click(within(dialog).getByRole("button", { name: "Add device" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/devices", {
        extensionId: "e1",
        model: "X4U",
        mac: "00:11:22:33:44:55",
        provisioningProfile: "fanvil",
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Device added");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() =>
      expect(apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/devices").length).toBeGreaterThan(
        devicesCalls,
      ),
    );
  });

  it("sends a blank MAC as null", async () => {
    seed([]);
    apiPost.mockResolvedValue({ id: "d9" });
    renderPage();

    await screen.findByText("No devices yet.");
    await userEvent.click(screen.getByRole("button", { name: "Add device" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByPlaceholderText("MAC (aa:bb:…)"), "   ");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add device" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![1]).toMatchObject({ mac: null, model: "softphone", provisioningProfile: "softphone" });
  });

  it("ignores a second submit while the add is in flight", async () => {
    seed([]);
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage();

    await screen.findByText("No devices yet.");
    await userEvent.click(screen.getByRole("button", { name: "Add device" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add device" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    // A submit that still reaches the form while pending (the button is disabled) is dropped.
    fireEvent.submit(within(dialog).getByPlaceholderText("MAC (aa:bb:…)").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  // Regression: the create mutation had no onError, so a rejected add (unknown
  // extension, duplicate MAC) left the form open with no feedback at all.
  it("surfaces a failed add and keeps the form open", async () => {
    seed([]);
    apiPost.mockRejectedValue(new Error("extension not found"));
    renderPage();

    await screen.findByText("No devices yet.");
    await userEvent.click(screen.getByRole("button", { name: "Add device" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add device" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("extension not found"));
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

describe("DevicesPage QR", () => {
  const device: Dev = { id: "d1", extensionId: "e1", model: "softphone", mac: null, provisioningProfile: "softphone" };

  it("shows the QR with the provisioning URL, announces the SIP URI, and copies the URL", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    seed([device], { qr: "data:image/png;base64,QQ==", uri: "sip:201@pbx", provisionUrl: "https://pbx/p/abc" });
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "QR" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("https://pbx/p/abc")).toBeInTheDocument();
    expect(toastMessage).toHaveBeenCalledWith("sip:201@pbx");

    await userEvent.click(within(dialog).getByRole("button", { name: "Copy provisioning URL" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Provisioning URL copied"));
    expect(writeText).toHaveBeenCalledWith("https://pbx/p/abc");
  });

  // Regression: navigator.clipboard is undefined on plain-HTTP origins; the
  // handler threw a TypeError and the admin got no feedback.
  it("reports a failed copy when the clipboard API is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    seed([device], { qr: "data:image/png;base64,QQ==", uri: "sip:201@pbx", provisionUrl: "http://pbx/p/abc" });
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "QR" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Copy provisioning URL" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Copy failed"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("reports a rejected clipboard write", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    seed([device], { qr: "data:image/png;base64,QQ==", uri: "sip:201@pbx", provisionUrl: "http://pbx/p/abc" });
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "QR" }));
    await userEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Copy provisioning URL" }),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Copy failed"));
  });

  it("omits the provisioning block when there is no URL and closes on Escape", async () => {
    seed([device], { qr: "data:image/png;base64,QQ==", uri: "sip:201@pbx", provisionUrl: null });
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "QR" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByAltText("SIP QR")).toBeInTheDocument();
    expect(within(dialog).queryByText("Provisioning URL")).not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByAltText("SIP QR")).not.toBeInTheDocument());
  });

  it("toasts a failed QR fetch", async () => {
    seed([device], new Error("no secret"));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "QR" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("no secret"));
    expect(screen.queryByAltText("SIP QR")).not.toBeInTheDocument();
  });
});

describe("DevicesPage delete", () => {
  const confirmDelete = async (row: HTMLElement, answer = "Delete") => {
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("alertdialog");
    const text = confirm.textContent;
    await userEvent.click(within(confirm).getByRole("button", { name: answer }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    return text;
  };
  const deviceCalls = () => apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/devices").length;

  it("asks before deleting, naming the device by MAC, model or neither, and deletes nothing when cancelled", async () => {
    seed([
      { id: "d1", extensionId: "e1", model: "T46U", mac: "aa:bb:cc:dd:ee:ff", provisioningProfile: null },
      { id: "d2", extensionId: "e1", model: "X4U", mac: null, provisioningProfile: null },
      { id: "d3", extensionId: "abcdef1234567890", model: null, mac: null, provisioningProfile: null },
    ]);
    renderPage();

    const rows = () => screen.getAllByRole("row").slice(1);
    await screen.findByText("T46U");
    expect(await confirmDelete(rows()[0]!, "Cancel")).toContain("Delete device aa:bb:cc:dd:ee:ff of extension 201?");
    expect(await confirmDelete(rows()[1]!, "Cancel")).toContain("Delete device X4U of extension 201?");
    expect(await confirmDelete(rows()[2]!, "Cancel")).toContain("Delete device — of extension abcdef12?");
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("deletes a confirmed device, says so and refetches the list", async () => {
    seed([{ id: "d1", extensionId: "e1", model: "m", mac: null, provisioningProfile: null }]);
    apiDelete.mockResolvedValue({});
    renderPage();

    await confirmDelete((await screen.findByText("m")).closest("tr") as HTMLElement);
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/devices/d1"));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Device deleted"));
    await waitFor(() => expect(deviceCalls()).toBe(2));
  });

  it("shows the server's message when a delete is refused, and reads the list again", async () => {
    seed([{ id: "d1", extensionId: "e1", model: "m", mac: null, provisioningProfile: null }]);
    apiDelete.mockRejectedValue(new Error("Device not found"));
    renderPage();

    await confirmDelete((await screen.findByText("m")).closest("tr") as HTMLElement);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Device not found"));
    expect(toastSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(deviceCalls()).toBe(2));
  });
});

describe("DevicesPage load failure and MAC check", () => {
  it("says the list could not be loaded instead of 'No devices yet', and retries", async () => {
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path !== "/api/v1/admin/devices") return [];
      if (fail) throw new Error("boom");
      return [];
    });
    renderPage();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this list");
    expect(screen.queryByText("No devices yet.")).toBeNull();
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No devices yet.")).toBeInTheDocument();
  });

  it("refuses a MAC that is not 12 hex digits, marking the field, and sends it once corrected", async () => {
    seed([]);
    apiPost.mockResolvedValue({ id: "d9" });
    renderPage();

    await screen.findByText("No devices yet.");
    await userEvent.click(screen.getByRole("button", { name: "Add device" }));
    const dialog = within(await screen.findByRole("dialog"));
    await chooseOption(dialog.getAllByRole("combobox")[0]!, "201 — Ali");
    const macInput = dialog.getByPlaceholderText("MAC (aa:bb:…)");
    expect(macInput).not.toHaveAttribute("aria-invalid");
    await userEvent.type(macInput, "aa:bb:zz");
    expect(macInput).toHaveAttribute("aria-invalid", "true");
    expect(dialog.getByText("MAC address must be 12 hex digits, e.g. aa:bb:cc:dd:ee:ff")).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Add device" }));
    expect(toastError).toHaveBeenCalledWith("MAC address must be 12 hex digits, e.g. aa:bb:cc:dd:ee:ff");
    expect(apiPost).not.toHaveBeenCalled();

    await userEvent.clear(macInput);
    await userEvent.type(macInput, "AABB.CCDD.EEFF");
    expect(macInput).not.toHaveAttribute("aria-invalid");
    await userEvent.click(dialog.getByRole("button", { name: "Add device" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/devices", expect.objectContaining({ mac: "AABB.CCDD.EEFF" })),
    );
  });
});
