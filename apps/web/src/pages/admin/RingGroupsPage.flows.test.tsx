import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Flow tests for the admin Ring groups page: list, create, edit, cancel, delete and failures. */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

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
    useTranslation: () => ({
      t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k,
      i18n: { language: "en", changeLanguage: vi.fn() },
    }),
  };
});
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: vi.fn(),
  },
}));

import { RingGroupsPage } from "./RingGroupsPage";

type G = { id: string; number: string; name: string; strategy: string; memberIds?: string[] };

function seed(groups: G[]) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/ring-groups") return groups;
    if (path === "/api/v1/admin/extensions") {
      return [
        { id: "e1", number: "201", name: "Ali" },
        { id: "e2", number: "202", name: "Ayse" },
      ];
    }
    return [];
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RingGroupsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function chooseOption(combobox: HTMLElement, name: string) {
  await userEvent.click(combobox);
  await userEvent.click(await screen.findByRole("option", { name }));
}

const groupCalls = () => apiGet.mock.calls.filter(([p]) => p === "/api/v1/admin/ring-groups").length;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("RingGroupsPage", () => {
  it("shows the member count, treating a missing list as zero", async () => {
    seed([
      { id: "g1", number: "700", name: "Sales ring", strategy: "ringall", memberIds: ["e1", "e2"] },
      { id: "g2", number: "701", name: "Empty", strategy: "linear" },
    ]);
    renderPage();

    const sales = (await screen.findByText("Sales ring")).closest("tr") as HTMLElement;
    expect(within(sales).getByText("2")).toBeInTheDocument();
    const empty = screen.getByText("Empty").closest("tr") as HTMLElement;
    expect(within(empty).getByText("0")).toBeInTheDocument();
  });

  it("names the strategy in words, and shows one it does not know as stored", async () => {
    seed([
      { id: "g1", number: "700", name: "Sales ring", strategy: "ringall" },
      { id: "g2", number: "701", name: "Desk", strategy: "linear" },
      { id: "g3", number: "702", name: "Legacy", strategy: "hunt" },
    ]);
    renderPage();

    const row = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;
    await screen.findByText("Sales ring");
    expect(within(row("Sales ring")).getByText("Ring all at once")).toBeInTheDocument();
    expect(within(row("Desk")).getByText("Ring one by one, in order")).toBeInTheDocument();
    expect(within(row("Legacy")).getByText("hunt")).toBeInTheDocument();
    expect(screen.queryByText("ringall")).toBeNull();
  });

  it("says the list could not be loaded instead of showing an empty table, and retries", async () => {
    let fail = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path !== "/api/v1/admin/ring-groups") return [];
      if (fail) throw new Error("boom");
      return [{ id: "g1", number: "700", name: "Sales ring", strategy: "ringall" }];
    });
    renderPage();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this list");
    expect(screen.queryByRole("table")).toBeNull();
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Sales ring")).toBeInTheDocument();
  });

  it("creates a linear group with toggled members and refetches", async () => {
    seed([]);
    apiPost.mockResolvedValue({ id: "g9" });
    renderPage();

    await screen.findByRole("heading", { name: "nav.ringGroups" });
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.type(d.getByLabelText("extensions.number"), "702");
    await userEvent.type(d.getByLabelText("extensions.name"), "Night");
    await chooseOption(d.getByLabelText("Strategy"), "Ring one by one, in order");
    await userEvent.click(d.getByRole("checkbox", { name: "201" }));
    await userEvent.click(d.getByRole("checkbox", { name: "202" }));
    await userEvent.click(d.getByRole("checkbox", { name: "201" }));
    const before = groupCalls();
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/ring-groups", {
        name: "Night",
        number: "702",
        strategy: "linear",
        memberIds: ["e2"],
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Ring group created");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(groupCalls()).toBeGreaterThan(before));
  });

  // Regression: create had no onError, so a duplicate number failed silently.
  it("surfaces a failed create and keeps the form open", async () => {
    seed([]);
    apiPost.mockRejectedValue(new Error("number taken"));
    renderPage();

    await screen.findByRole("heading", { name: "nav.ringGroups" });
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.type(d.getByLabelText("extensions.number"), "700");
    await userEvent.type(d.getByLabelText("extensions.name"), "Dup");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("number taken"));
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("edits a group without a stored member list and drops the number from the PATCH", async () => {
    seed([{ id: "g2", number: "701", name: "Empty", strategy: "linear" }]);
    apiPatch.mockResolvedValue({});
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    expect(d.getByLabelText("extensions.number")).toHaveValue("701");
    await userEvent.click(d.getByRole("checkbox", { name: "202" }));
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/ring-groups/g2", {
        name: "Empty",
        strategy: "linear",
        memberIds: ["e2"],
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Ring group saved");
  });

  // Regression: save had no onError either.
  it("surfaces a failed save", async () => {
    seed([{ id: "g1", number: "700", name: "Sales ring", strategy: "ringall", memberIds: [] }]);
    apiPatch.mockRejectedValue(new Error("unknown member"));
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("unknown member"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("cancels an edit, then a fresh create starts blank", async () => {
    seed([{ id: "g1", number: "700", name: "Sales ring", strategy: "linear", memberIds: ["e1"] }]);
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    let d = within(await screen.findByRole("dialog"));
    await userEvent.click(d.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    d = within(await screen.findByRole("dialog"));
    expect(d.getByLabelText("extensions.number")).toHaveValue("");
    expect(d.getByLabelText("extensions.number")).not.toBeDisabled();
    expect(d.getByRole("checkbox", { name: "201" })).not.toBeChecked();
    expect(d.getByLabelText("Strategy")).toHaveTextContent("Ring all at once");

    // Escape also resets and closes.
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("ignores a second submit while a create is in flight", async () => {
    seed([]);
    apiPost.mockReturnValue(new Promise(() => undefined));
    renderPage();

    await screen.findByRole("heading", { name: "nav.ringGroups" });
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const d = within(await screen.findByRole("dialog"));
    await userEvent.type(d.getByLabelText("extensions.number"), "703");
    await userEvent.type(d.getByLabelText("extensions.name"), "Slow");
    await userEvent.click(d.getByRole("button", { name: "common.create" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    // A submit that still reaches the form while pending (the button is disabled) is dropped.
    fireEvent.submit(d.getByLabelText("extensions.name").closest("form")!);
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it("asks before deleting, naming the group, and deletes nothing when cancelled", async () => {
    seed([{ id: "g1", number: "700", name: "Sales ring", strategy: "ringall", memberIds: [] }]);
    renderPage();

    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent("Delete ring group 700 — Sales ring?");
    await userEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it("deletes a confirmed group, says so and refetches; a refusal shows the server's message", async () => {
    seed([{ id: "g1", number: "700", name: "Sales ring", strategy: "ringall", memberIds: [] }]);
    apiDelete.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Ring group is used by route 7001"));
    renderPage();

    const confirmDelete = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
      await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    };
    await confirmDelete();
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/ring-groups/g1"));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Ring group deleted"));
    await waitFor(() => expect(groupCalls()).toBe(2));

    await confirmDelete();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Ring group is used by route 7001"));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    // The list is read again after a refusal too: the row may already be gone.
    await waitFor(() => expect(groupCalls()).toBe(3));
  });
});
