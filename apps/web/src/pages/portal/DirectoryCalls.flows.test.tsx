import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Directory and call-history flows: list, empty, filters, dial navigation. */

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => navigate };
});

const get = vi.fn();
const post = vi.fn(async () => ({}));
vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...(a as [])),
  },
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { DirectoryPage } from "./DirectoryPage";
import { MyCallsPage } from "./MyCallsPage";

function renderPage(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("DirectoryPage", () => {
  it("lists extensions with their state and dials on tap", async () => {
    get.mockResolvedValue([
      { id: "1", number: "201", name: "Ali", state: "idle", dnd: false },
      { id: "2", number: "202", name: "Bora", state: "dnd", dnd: false },
      { id: "3", number: "+90 5", name: "Cem", state: "idle", dnd: true },
    ]);
    renderPage(<DirectoryPage />);
    const ali = (await screen.findByText("Ali")).parentElement!.parentElement as HTMLElement;
    expect(within(ali).getByText("idle")).toHaveClass("badge-ok");
    await userEvent.click(within(ali).getByRole("button", { name: "portal.dial" }));
    expect(navigate).toHaveBeenCalledWith("/?dial=201");

    const bora = screen.getByText("Bora").parentElement!.parentElement as HTMLElement;
    expect(within(bora).getByText("dnd")).toHaveClass("badge-warn");

    const cem = screen.getByText("Cem").parentElement!.parentElement as HTMLElement;
    expect(within(cem).getByText("DND")).toHaveClass("badge-warn");
    expect(within(cem).getByRole("button", { name: "portal.dial" })).toBeDisabled();
    expect(get).toHaveBeenCalledWith("/api/v1/me/directory");
  });

  it("shows the empty state once loaded with no extensions", async () => {
    get.mockResolvedValue([]);
    renderPage(<DirectoryPage />);
    expect(await screen.findByRole("status")).toHaveTextContent("portal.directoryEmpty");
  });

  it("shows the empty state when the request fails", async () => {
    get.mockRejectedValue(new Error("down"));
    renderPage(<DirectoryPage />);
    expect(await screen.findByRole("status")).toHaveTextContent("portal.directoryEmpty");
  });

  it("shows nothing while loading", async () => {
    get.mockImplementation(() => new Promise(() => {}));
    renderPage(<DirectoryPage />);
    expect(screen.getByRole("heading", { name: "nav.directory" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText("Extensions")).not.toBeInTheDocument();
  });
});

describe("MyCallsPage", () => {
  const calls = [
    { id: "c1", startedAt: "2026-01-01T10:00:00Z", direction: "inbound", caller: "300", callee: "101", disposition: "ANSWERED" },
    { id: "c2", startedAt: "2026-01-01T11:00:00Z", direction: "outbound", caller: "101", callee: "0555", disposition: "ANSWERED" },
    { id: "c3", startedAt: "2026-01-01T12:00:00Z", direction: "inbound", caller: "400", callee: "101", disposition: "NO ANSWER" },
    { id: "c4", startedAt: "2026-01-01T13:00:00Z", direction: "inbound", caller: "", callee: "", disposition: "ANSWERED" },
  ];

  function seed(missed: unknown[] = []) {
    get.mockImplementation(async (path: string) => {
      if (path === "/api/v1/me") return { number: "101" };
      if (path === "/api/v1/me/calls") return calls;
      if (path === "/api/v1/me/missed-calls") return missed;
      return [];
    });
  }

  function rows() {
    return screen.getAllByRole("listitem");
  }

  it("lists every call and dials the other party", async () => {
    seed();
    renderPage(<MyCallsPage />);
    await screen.findByText("0555");
    expect(rows()).toHaveLength(4);
    // A row with no peer has no dial button.
    expect(within(rows()[3]!).queryByRole("button")).not.toBeInTheDocument();
    await userEvent.click(within(rows()[1]!).getByRole("button", { name: "portal.dial" }));
    expect(navigate).toHaveBeenCalledWith("/?dial=0555");
  });

  it("filters inbound, outbound and missed calls", async () => {
    seed();
    renderPage(<MyCallsPage />);
    await screen.findByText("0555");

    await userEvent.click(screen.getByRole("button", { name: "Inbound" }));
    expect(rows()).toHaveLength(3);
    expect(screen.queryByText("0555")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Outbound" }));
    expect(rows()).toHaveLength(1);
    expect(screen.getByText("0555")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Missed" }));
    expect(rows()).toHaveLength(1);
    expect(screen.getByText("400")).toBeInTheDocument();
    // No pending missed rows → no pending section.
    expect(screen.queryByText("Pending missed")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "All" }));
    expect(rows()).toHaveLength(4);
  });

  it("shows pending missed calls, acknowledges them and dials back", async () => {
    seed([{ id: "m1", number: "777", target: null, status: "pending", seen: false, at: "2026-01-01T12:00:00Z" }]);
    renderPage(<MyCallsPage />);
    await screen.findByText("0555");
    await userEvent.click(screen.getByRole("button", { name: "Missed" }));
    expect(await screen.findByText("Pending missed")).toBeInTheDocument();
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/me/missed-calls/seen"));
    const missedRow = screen.getByText("777").closest("li") as HTMLElement;
    expect(missedRow).toHaveTextContent("pending");
    await userEvent.click(within(missedRow).getByRole("button", { name: "portal.dial" }));
    expect(navigate).toHaveBeenCalledWith("/?dial=777");
  });

  it("shows the empty state when there are no calls in the tab", async () => {
    get.mockImplementation(async (path: string) => {
      if (path === "/api/v1/me") return { number: "101" };
      return [];
    });
    renderPage(<MyCallsPage />);
    expect(await screen.findByRole("status")).toHaveTextContent("portal.callsEmpty");
  });

  it("shows nothing while calls load", () => {
    get.mockImplementation(() => new Promise(() => {}));
    renderPage(<MyCallsPage />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText("Call history")).not.toBeInTheDocument();
  });
});
