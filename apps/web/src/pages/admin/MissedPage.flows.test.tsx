import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Flow tests for the admin Missed calls page: tabs, status actions, pending guard and failures. */

const apiGet = vi.fn();
const apiPatch = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: vi.fn(),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: vi.fn(),
    delete: vi.fn(),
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
  toast: { success: vi.fn(), error: (...a: unknown[]) => toastError(...a), message: vi.fn() },
}));

import { MissedPage } from "./MissedPage";
import { invokeClick } from "./admin-cov.test-utils";

const ROWS = [
  { id: "m1", number: "05321112233", target: "201", at: "2026-01-02T10:00:00Z", status: "pending" },
  { id: "m2", number: "05324445566", target: "202", at: "2026-01-02T11:00:00Z", status: "returned" },
  { id: "m3", number: "05327778899", target: "203", at: "2026-01-02T12:00:00Z", status: "ignored" },
];

function renderPage() {
  apiGet.mockResolvedValue(ROWS);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MissedPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function tab(name: string) {
  const bar = screen.getByRole("button", { name: "missed.all" }).parentElement as HTMLElement;
  return within(bar).getByRole("button", { name });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("MissedPage", () => {
  it("says the list could not be loaded instead of showing an empty table, and retries", async () => {
    apiGet.mockRejectedValueOnce(new Error("down"));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("table")).toBeNull();
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("05321112233")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("filters rows per tab and offers the right actions per status", async () => {
    renderPage();

    // Pending (default) tab shows only m1 with both actions.
    const pending = (await screen.findByText("05321112233")).closest("tr") as HTMLElement;
    expect(within(pending).getByRole("button", { name: "missed.markReturned" })).toBeInTheDocument();
    expect(within(pending).getByRole("button", { name: "missed.ignore" })).toBeInTheDocument();
    expect(screen.queryByText("05324445566")).not.toBeInTheDocument();

    await userEvent.click(tab("missed.returned"));
    const returned = (await screen.findByText("05324445566")).closest("tr") as HTMLElement;
    expect(within(returned).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText("05321112233")).not.toBeInTheDocument();

    await userEvent.click(tab("missed.all"));
    const ignored = (await screen.findByText("05327778899")).closest("tr") as HTMLElement;
    // An ignored call can still be marked returned, but not ignored again.
    expect(within(ignored).getByRole("button", { name: "missed.markReturned" })).toBeInTheDocument();
    expect(within(ignored).queryByRole("button", { name: "missed.ignore" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(4);
  });

  it("shows a dash when a tab has no rows", async () => {
    apiGet.mockResolvedValue([]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <MissedPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("—")).toBeInTheDocument();
  });

  // Regression: the status mutation had no onError, so a failed PATCH left the
  // row unchanged with no feedback.
  it("surfaces a failed status change", async () => {
    apiPatch.mockRejectedValue(new Error("missed call not found"));
    renderPage();

    const row = (await screen.findByText("05321112233")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "missed.ignore" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("missed call not found"));
    expect(screen.getByText("05321112233")).toBeInTheDocument();
  });

  it("does not send a second PATCH for a row while its first is pending", async () => {
    apiPatch.mockReturnValue(new Promise(() => undefined));
    renderPage();

    const row = (await screen.findByText("05321112233")).closest("tr") as HTMLElement;
    const ret = within(row).getByRole("button", { name: "missed.markReturned" });
    await userEvent.click(ret);
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
    fireEvent.click(ret);
    fireEvent.click(within(row).getByRole("button", { name: "missed.ignore" }));
    expect(apiPatch).toHaveBeenCalledTimes(1);
  });
});

describe("MissedPage per-row pending guard", () => {
  const TWO_PENDING = [
    ROWS[0]!,
    { id: "m4", number: "05320001122", target: "204", at: "2026-01-02T13:00:00Z", status: "pending" },
  ];

  function renderRows(rows: typeof ROWS) {
    apiGet.mockResolvedValue(rows);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <MissedPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it.each([
    ["missed.markReturned", "returned"],
    ["missed.ignore", "ignored"],
  ])("refuses a second %s on the pending row but serves another row", async (label, status) => {
    apiPatch.mockReturnValue(new Promise(() => undefined));
    renderRows(TWO_PENDING);

    const first = (await screen.findByText("05321112233")).closest("tr") as HTMLElement;
    const other = screen.getByText("05320001122").closest("tr") as HTMLElement;
    const btn = within(first).getByRole("button", { name: label });
    await userEvent.click(btn);
    await waitFor(() => expect(btn).toBeDisabled());

    invokeClick(btn);
    expect(apiPatch).toHaveBeenCalledTimes(1);
    await userEvent.click(within(other).getByRole("button", { name: label }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(2));
    expect(apiPatch.mock.calls[1]![0]).toContain("m4");
    expect(apiPatch.mock.calls[1]![1]).toEqual({ status });
  });
});

describe("MissedPage status change", () => {
  it("marks a call returned and refetches the list", async () => {
    apiPatch.mockResolvedValue({});
    renderPage();
    const row = (await screen.findByText("05321112233")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "missed.markReturned" }));
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/missed-calls/m1", { status: "returned" });
    await waitFor(() => expect(apiGet.mock.calls.length).toBeGreaterThan(1));
    expect(toastError).not.toHaveBeenCalled();
  });
});
