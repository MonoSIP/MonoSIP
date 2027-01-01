import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => navigate };
});

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    delete: (...a: unknown[]) => apiDelete(...a),
  },
}));
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) };
});

import { FlowsPage } from "./FlowsPage";
import i18n from "../../i18n";

/** Clicks the flow's delete button and confirms (or cancels) the dialog. */
async function deleteFlow(name: string, answer: "Delete" | "Cancel" = "Delete") {
  await userEvent.click(within(row(name)).getByRole("button", { name: "common.delete" }));
  const confirm = await screen.findByRole("alertdialog");
  await userEvent.click(within(confirm).getByRole("button", { name: answer }));
}

let flows: Array<Record<string, unknown>>;

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <FlowsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function row(name: string): HTMLElement {
  return screen.getByText(name).closest("tr") as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  flows = [
    { id: "f1", name: "Main IVR", extensionNumber: "900", publishedVersionId: "v1", updatedAt: "2026-03-01T10:00:00Z" },
    { id: "f2", name: "Night", extensionNumber: null, publishedVersionId: null, updatedAt: null },
  ];
  apiGet.mockImplementation(async () => flows);
});

describe("FlowsPage", () => {
  it("lists flows with extension, publish status and update time", async () => {
    renderPage();
    expect(screen.getByRole("heading", { name: "flows.title" })).toBeInTheDocument();
    await screen.findByText("Main IVR");
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/flows");
    const main = row("Main IVR");
    expect(within(main).getByText("900")).toBeInTheDocument();
    expect(within(main).getByText("Published")).toBeInTheDocument();
    expect(within(main).getByText(new Date("2026-03-01T10:00:00Z").getFullYear().toString(), { exact: false }))
      .toBeInTheDocument();
    const night = row("Night");
    expect(within(night).getByText("Draft")).toBeInTheDocument();
    // No extension and no timestamp both show a dash.
    expect(within(night).getAllByText("—")).toHaveLength(2);
  });

  it("opens the designer for a flow", async () => {
    renderPage();
    await screen.findByText("Night");
    await userEvent.click(within(row("Night")).getByRole("button", { name: "Edit" }));
    expect(navigate).toHaveBeenCalledWith("/flows/f2");
  });

  it("creates a flow with a digits-only extension and refreshes the list", async () => {
    apiPost.mockImplementation(async () => {
      flows = [...flows, { id: "f3", name: "Support", extensionNumber: "901", publishedVersionId: null, updatedAt: null }];
      return { id: "f3" };
    });
    renderPage();
    await screen.findByText("Main IVR");
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByPlaceholderText("Name"), "Support");
    const ext = within(dialog).getByPlaceholderText("Ext (900)");
    await userEvent.type(ext, "9a0-1234567");
    expect(ext).toHaveValue("90123456");
    await userEvent.clear(ext);
    await userEvent.type(ext, "901");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows", { name: "Support", extensionNumber: "901" }),
    );
    expect(await screen.findByText("Support")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toastSuccess).toHaveBeenCalledWith("Flow created");

    // The form is reset for the next flow.
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const again = await screen.findByRole("dialog");
    expect(within(again).getByPlaceholderText("Name")).toHaveValue("");
    expect(within(again).getByPlaceholderText("Ext (900)")).toHaveValue("");
  });

  it("omits a blank extension and keeps the form open on error", async () => {
    apiPost.mockRejectedValue(new Error("Extension 900 already in use"));
    renderPage();
    await screen.findByText("Main IVR");
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByPlaceholderText("Name"), "Dup");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Extension 900 already in use"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows", { name: "Dup", extensionNumber: undefined });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByPlaceholderText("Name")).toHaveValue("Dup");
  });

  it("submits only once while a create is in flight", async () => {
    let resolve!: (v: { id: string }) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    renderPage();
    await screen.findByText("Main IVR");
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByPlaceholderText("Name");
    await userEvent.type(name, "Once");
    await userEvent.type(name, "{Enter}");
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    // The pending button blocks implicit submit; a direct submit is guarded too.
    fireEvent.submit(name.closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    resolve({ id: "f9" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("deletes a flow, confirms and refreshes", async () => {
    apiDelete.mockImplementation(async () => {
      flows = flows.filter((f) => f.id !== "f2");
      return {};
    });
    renderPage();
    await screen.findByText("Night");
    await deleteFlow("Night");
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/flows/f2"));
    await waitFor(() => expect(screen.queryByText("Night")).toBeNull());
    expect(toastSuccess).toHaveBeenCalledWith("Flow deleted");
  });

  it("ignores repeat delete clicks on the same flow and reports failures", async () => {
    let reject!: (e: Error) => void;
    apiDelete.mockReturnValue(new Promise((_, r) => (reject = r)));
    renderPage();
    await screen.findByText("Night");
    await deleteFlow("Night");
    await waitFor(() => expect(apiDelete).toHaveBeenCalledTimes(1));
    const again = within(row("Night")).getByRole("button", { name: "common.delete" });
    expect(again).toBeDisabled();
    fireEvent.click(again);
    // Another flow can still be deleted meanwhile.
    expect(within(row("Main IVR")).getByRole("button", { name: "common.delete" })).not.toBeDisabled();
    expect(apiDelete).toHaveBeenCalledTimes(1);
    reject(new Error("flow is routed"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("flow is routed"));
    expect(screen.getByText("Night")).toBeInTheDocument();
    // The list is reloaded after a refusal too.
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
  });

  it("asks before deleting, naming the flow and whether it is published", async () => {
    renderPage();
    await screen.findByText("Night");
    await userEvent.click(within(row("Main IVR")).getByRole("button", { name: "common.delete" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Delete published flow Main IVR?");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    await userEvent.click(within(row("Night")).getByRole("button", { name: "common.delete" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Delete flow Night?");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(apiDelete).not.toHaveBeenCalled();
    expect(screen.getByText("Night")).toBeInTheDocument();
  });

  it("shows an error with a retry instead of an empty table when the list fails", async () => {
    apiGet.mockRejectedValueOnce(new Error("Internal error"));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("table")).toBeNull();
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Main IVR")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("translates the publish status", async () => {
    await i18n.changeLanguage("tr");
    try {
      renderPage();
      await screen.findByText("Main IVR");
      expect(within(row("Main IVR")).getByText("Yayında")).toBeInTheDocument();
      expect(within(row("Night")).getByText("Taslak")).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("closes the create dialog without saving", async () => {
    renderPage();
    await screen.findByText("Main IVR");
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(apiPost).not.toHaveBeenCalled();
  });
});
