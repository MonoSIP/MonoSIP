import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, pickOption, renderPage, ue } from "./admin-flows.test-utils";

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: vi.fn(),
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
    message: vi.fn(),
  },
}));

import { BlacklistPage } from "./BlacklistPage";

let rows: Array<{ id: string; pattern: string; direction: string; note: string | null }>;

beforeEach(() => {
  vi.clearAllMocks();
  rows = [
    { id: "b1", pattern: "90532*", direction: "inbound", note: "spam" },
    { id: "b2", pattern: "*123*", direction: "both", note: null },
  ];
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/blacklist") return rows;
    return [];
  });
});

describe("BlacklistPage", () => {
  it("lists rows with pattern, direction and a dash for a missing note", async () => {
    renderPage(<BlacklistPage />);
    const row = (await screen.findByText("90532*")).closest("tr") as HTMLElement;
    expect(within(row).getByText("inbound")).toBeInTheDocument();
    expect(within(row).getByText("spam")).toBeInTheDocument();
    const row2 = screen.getByText("*123*").closest("tr") as HTMLElement;
    expect(within(row2).getByText("—")).toBeInTheDocument();
    expect(screen.queryByText("blacklist.empty")).not.toBeInTheDocument();
  });

  it("shows the empty state when the list is empty", async () => {
    rows = [];
    renderPage(<BlacklistPage />);
    expect(await screen.findByText("blacklist.empty")).toBeInTheDocument();
  });

  it("adds a trimmed pattern with direction and note, then resets and closes the form", async () => {
    apiPost.mockResolvedValue({ id: "b3" });
    renderPage(<BlacklistPage />);
    await screen.findByText("90532*");
    const user = ue();
    await user.click(screen.getByRole("button", { name: "blacklist.add" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("blacklist.pattern"), "  0555*  ");
    await pickOption(within(dialog).getByRole("combobox"), "blacklist.dirOutbound");
    await user.type(within(dialog).getByLabelText("blacklist.note"), "  robocall ");
    await user.click(within(dialog).getByRole("button", { name: "common.add" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/blacklist", {
        pattern: "0555*",
        direction: "outbound",
        note: "robocall",
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("common.save");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // Invalidation refetches the list.
    await waitFor(() => expect(apiGet.mock.calls.filter((c) => c[0] === "/api/v1/admin/blacklist").length).toBe(2));

    // Re-opened form starts blank with the default direction.
    await user.click(screen.getByRole("button", { name: "blacklist.add" }));
    const again = await screen.findByRole("dialog");
    expect(within(again).getByLabelText("blacklist.pattern")).toHaveValue("");
    expect(within(again).getByRole("combobox")).toHaveTextContent("blacklist.dirBoth");
  });

  it("sends a null note when the note is blank", async () => {
    apiPost.mockResolvedValue({ id: "b3" });
    renderPage(<BlacklistPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "blacklist.add" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("blacklist.pattern"), "444*");
    await user.type(within(dialog).getByLabelText("blacklist.note"), "   ");
    await user.click(within(dialog).getByRole("button", { name: "common.add" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/blacklist", {
        pattern: "444*",
        direction: "both",
        note: null,
      }),
    );
  });

  it("does not submit a whitespace-only pattern", async () => {
    renderPage(<BlacklistPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "blacklist.add" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("blacklist.pattern"), "   ");
    // The field is `required` but holds spaces, so the form submits and the guard stops it.
    await user.click(within(dialog).getByRole("button", { name: "common.add" }));
    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("ignores a second submit while the add is in flight", async () => {
    const d = deferred<unknown>();
    apiPost.mockReturnValue(d.promise);
    renderPage(<BlacklistPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "blacklist.add" }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByLabelText("blacklist.pattern");
    await user.type(input, "444*");
    await user.type(input, "{Enter}");
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    // The submit button is disabled while pending; submit the form directly.
    fireEvent.submit(input.closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    d.resolve({ id: "x" });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
  });

  it("keeps the form open and toasts the API error when the add fails", async () => {
    apiPost.mockRejectedValue(new Error("Pattern already exists"));
    renderPage(<BlacklistPage />);
    const user = ue();
    await user.click(await screen.findByRole("button", { name: "blacklist.add" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("blacklist.pattern"), "444*");
    await user.click(within(dialog).getByRole("button", { name: "common.add" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Pattern already exists"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("blacklist.pattern")).toHaveValue("444*");
  });

  it("deletes a row and refetches", async () => {
    apiDelete.mockResolvedValue({ ok: true });
    renderPage(<BlacklistPage />);
    const row = (await screen.findByText("90532*")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/blacklist/b1"));
    expect(toastSuccess).toHaveBeenCalledWith("common.delete");
    await waitFor(() => expect(apiGet.mock.calls.filter((c) => c[0] === "/api/v1/admin/blacklist").length).toBe(2));
  });

  it("toasts the error when a delete fails", async () => {
    apiDelete.mockRejectedValue(new Error("Not found"));
    renderPage(<BlacklistPage />);
    const row = (await screen.findByText("90532*")).closest("tr") as HTMLElement;
    await ue().click(within(row).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: Not found"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
