import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CDR page flows: list rendering, filters (and the export link that mirrors
 * them), pagination, and the expandable per-call detail + IVR timeline.
 * Only `api` is mocked; `t` returns its key.
 */

const apiGet = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) };
});

import { CdrPage } from "./CdrPage";
import { nodeTitle } from "./flow/nodeMeta";
import { pbxLocalToIso } from "../../lib/datetime";
import { chooseOption, deferred, lastGet, renderPage } from "./admin-flows.helpers";

type Row = Record<string, unknown>;

const answered: Row = {
  id: "c1",
  callId: "call-abc-123",
  startedAt: "2026-01-01T10:00:00Z",
  answeredAt: "2026-01-01T10:00:05Z",
  endedAt: "2026-01-01T10:01:05Z",
  direction: "inbound",
  caller: "05551234567",
  callee: "201",
  disposition: "ANSWERED",
  duration: 0,
  billsec: 60,
  dndFlag: true,
  recordingId: "rec1",
  mos: 4.123,
  jitter: 3,
  packetLoss: null,
  extensionNumber: "201",
  did: "02120000000",
  queueNumber: "800",
  waitSec: 5,
  trunkId: "abcdef0123456789",
};

const bare: Row = {
  id: "c2",
  callId: "call-2",
  startedAt: "2026-01-01T11:00:00Z",
  direction: "weird",
  caller: null,
  callee: null,
  disposition: null,
  duration: null,
};

let pages: Record<string, { items: Row[]; total: number }>;
let timelines: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  pages = { default: { items: [answered, bare], total: 2 } };
  timelines = {};
  apiGet.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/v1/admin/cdr?")) {
      const page = new URLSearchParams(path.split("?")[1]).get("page") ?? "1";
      return { ...(pages[page] ?? pages.default), page: Number(page), pageSize: 25 };
    }
    const m = path.match(/^\/api\/v1\/admin\/cdr\/([^/]+)\/timeline$/);
    if (m) return timelines[m[1]!] ?? { cdr: {}, events: [] };
    throw new Error(`unexpected GET ${path}`);
  });
});

function rowOf(text: string) {
  return screen.getByText(text).closest("tr") as HTMLElement;
}

describe("CdrPage list", () => {
  it("renders each call with labels, fallbacks, the longer of duration/billsec and a recording link", async () => {
    renderPage(<CdrPage />);
    expect(await screen.findByRole("heading", { name: "cdr.title" })).toBeInTheDocument();

    const row = (await screen.findByText("05551234567")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Inbound")).toBeInTheDocument();
    expect(within(row).getByText("ANSWERED")).toBeInTheDocument();
    expect(within(row).getByText("60s")).toBeInTheDocument();
    expect(within(row).getByText("4.12")).toBeInTheDocument();
    expect(within(row).getByText("yes")).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Play recording" })).toHaveAttribute(
      "href",
      "/recordings?id=rec1",
    );
    expect(row).toHaveAttribute("aria-expanded", "false");

    // Unknown direction is shown raw; every missing field falls back to a dash.
    const other = rowOf("weird");
    expect(within(other).getByText("0s")).toBeInTheDocument();
    expect(within(other).getAllByText("—").length).toBeGreaterThanOrEqual(6);
    expect(within(other).queryByRole("link")).toBeNull();

    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/cdr?page=1&pageSize=25");
    expect(screen.getByRole("link", { name: /common.export/ })).toHaveAttribute(
      "href",
      "/api/v1/admin/cdr/export?",
    );
  });

  it("shows the empty state and no pager when there are no calls", async () => {
    pages.default = { items: [], total: 0 };
    renderPage(<CdrPage />);
    expect(
      await screen.findByText("No call records yet. Dial 900 from softphone to create one."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("says the list could not be loaded instead of claiming there are no calls, and retries", async () => {
    const answer = apiGet.getMockImplementation()!;
    apiGet.mockRejectedValue(new Error("down"));
    renderPage(<CdrPage />);
    const alert = await screen.findByRole("alert");
    expect(screen.queryByText(/No call records yet/)).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    apiGet.mockImplementation(answer);
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("05551234567")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("CdrPage filters", () => {
  it("applies caller, date range and disposition to the query and the export link", async () => {
    renderPage(<CdrPage />);
    await screen.findByText("05551234567");

    await userEvent.type(screen.getByLabelText("cdr.caller"), "555");
    const [fromInput, toInput] = Array.from(
      document.querySelectorAll('input[type="datetime-local"]'),
    ) as HTMLInputElement[];
    fireEvent.change(fromInput!, { target: { value: "2026-01-01T09:00" } });
    fireEvent.change(toInput!, { target: { value: "2026-01-02T18:30" } });
    await chooseOption(screen.getByRole("combobox", { name: "cdr.disposition" }), "BUSY");

    const expected = new URLSearchParams({
      from: pbxLocalToIso("2026-01-01T09:00")!,
      to: pbxLocalToIso("2026-01-02T18:30")!,
      caller: "555",
      disposition: "BUSY",
    });
    await waitFor(() =>
      expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toBe(
        `/api/v1/admin/cdr?${expected.toString()}&page=1&pageSize=25`,
      ),
    );
    // Export carries the filters but never the page window.
    expect(screen.getByRole("link", { name: /common.export/ })).toHaveAttribute(
      "href",
      `/api/v1/admin/cdr/export?${expected.toString()}`,
    );

    // Back to "All dispositions" drops the parameter again.
    await chooseOption(screen.getByRole("combobox", { name: "cdr.disposition" }), "All dispositions");
    await waitFor(() => expect(lastGet(apiGet, "/api/v1/admin/cdr?")).not.toContain("disposition"));
  });

  it("says no call matches when a filter is set and nothing comes back", async () => {
    // Regression: a filtered empty list still said "No call records yet. Dial 900…".
    pages.default = { items: [], total: 0 };
    renderPage(<CdrPage />);
    await screen.findByText(/No call records yet/);
    await userEvent.type(screen.getByLabelText("cdr.caller"), "9");
    expect(await screen.findByText("No call matches the filter.")).toBeInTheDocument();
    expect(screen.queryByText(/No call records yet/)).toBeNull();
  });

  it("refuses a From date after the To date: a message, no request, no refetch on submit", async () => {
    renderPage(<CdrPage />);
    await screen.findByText("05551234567");
    const [fromInput, toInput] = Array.from(
      document.querySelectorAll('input[type="datetime-local"]'),
    ) as HTMLInputElement[];
    fireEvent.change(toInput!, { target: { value: "2026-01-01T09:00" } });
    await waitFor(() => expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toContain("to="));
    const before = apiGet.mock.calls.length;
    fireEvent.change(fromInput!, { target: { value: "2026-01-02T09:00" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("The From date must be before the To date.");
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(apiGet.mock.calls.length).toBe(before);

    fireEvent.change(fromInput!, { target: { value: "2025-12-31T09:00" } });
    await waitFor(() => expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toContain("from="));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refetches the current query when the filter form is submitted", async () => {
    renderPage(<CdrPage />);
    await screen.findByText("05551234567");
    const before = apiGet.mock.calls.length;

    await userEvent.click(screen.getByRole("button", { name: "Filter" }));

    await waitFor(() => expect(apiGet.mock.calls.length).toBeGreaterThan(before));
    expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toBe("/api/v1/admin/cdr?page=1&pageSize=25");
  });

  it("returns to page 1 when a filter changes on a later page", async () => {
    pages.default = { items: [answered], total: 60 };
    renderPage(<CdrPage />);
    await screen.findByText("05551234567");
    await userEvent.click(screen.getByRole("button", { name: "Page 2" }));
    await waitFor(() => expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toContain("page=2"));

    await userEvent.type(screen.getByLabelText("cdr.caller"), "9");
    await waitFor(() =>
      expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toBe("/api/v1/admin/cdr?caller=9&page=1&pageSize=25"),
    );
  });
});

describe("CdrPage pagination", () => {
  it("moves between pages, collapses an open row, and resets to page 1 on a new page size", async () => {
    pages = {
      default: { items: [answered], total: 60 },
      "2": { items: [bare], total: 60 },
    };
    renderPage(<CdrPage />);
    await userEvent.click(await screen.findByText("05551234567"));
    expect(await screen.findByText("Call timeline")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("weird")).toBeInTheDocument();
    expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toBe("/api/v1/admin/cdr?page=2&pageSize=25");
    expect(screen.queryByText("Call timeline")).toBeNull();

    await chooseOption(screen.getByRole("combobox", { name: "Rows per page" }), "50");
    await waitFor(() =>
      expect(lastGet(apiGet, "/api/v1/admin/cdr?")).toBe("/api/v1/admin/cdr?page=1&pageSize=50"),
    );
  });
});

describe("CdrPage call detail", () => {
  it("expands a row into its facts and a readable IVR timeline, then collapses it", async () => {
    timelines.c1 = {
      cdr: answered,
      events: [
        { id: "e1", at: "2026-01-01T10:00:01Z", type: "flow.node", data: { nodeType: "menu", label: "Main menu" } },
        { id: "e2", at: "2026-01-01T10:00:02Z", type: "flow.node", data: { nodeType: "hangup", label: "hangup" } },
        { id: "e3", at: "2026-01-01T10:00:03Z", type: "flow.node", data: null },
        { id: "e4", at: "2026-01-01T10:00:04Z", type: "ivr.dtmf", data: { digit: 1 } },
        { id: "e5", at: "2026-01-01T10:00:05Z", type: "ivr.dtmf", data: {} },
        { id: "e6", at: "2026-01-01T10:00:06Z", type: "flow.exit", data: { reason: "hangup" } },
        { id: "e7", at: "2026-01-01T10:00:07Z", type: "flow.exit", data: {} },
        { id: "e8", at: "2026-01-01T10:00:08Z", type: "custom.thing", data: { a: 1 } },
        { id: "e9", at: "2026-01-01T10:00:09Z", type: "custom.empty", data: {} },
      ],
    };
    renderPage(<CdrPage />);
    const row = (await screen.findByText("05551234567")).closest("tr") as HTMLElement;
    await userEvent.click(row);

    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/cdr/c1/timeline");
    const detail = row.nextElementSibling as HTMLElement;
    expect(detail).toHaveClass("cdr-detail");
    const fact = (k: string) => within(detail).getByText(k).nextElementSibling;
    expect(fact("Call ID")).toHaveTextContent("call-abc-123");
    expect(fact("Call ID")).toHaveClass("font-mono");
    expect(fact("Duration")).toHaveTextContent("60s");
    expect(fact("Talk time")).toHaveTextContent("60s");
    expect(fact("Wait")).toHaveTextContent("5s");
    expect(fact("DID")).toHaveTextContent("02120000000");
    expect(fact("Queue")).toHaveTextContent("800");
    expect(fact("Trunk")).toHaveTextContent("abcdef01");
    expect(fact("MOS")).toHaveTextContent("4.12");
    expect(fact("Jitter / loss")).toHaveTextContent("3 ms / 0%");

    const steps = await within(detail).findAllByRole("listitem");
    expect(steps).toHaveLength(9);
    expect(steps[0]).toHaveTextContent(nodeTitle("menu"));
    expect(steps[0]).toHaveTextContent("Main menu");
    expect(steps[0]).toHaveClass("cdr-step--flow-node");
    // A label equal to the node type is not repeated as detail.
    expect(steps[1]!.querySelector(".cdr-step-detail")).toBeNull();
    expect(steps[2]).toHaveTextContent("Step");
    expect(steps[3]).toHaveTextContent("Key pressed");
    expect(steps[3]).toHaveTextContent("1");
    expect(steps[4]!.querySelector(".cdr-step-detail")).toBeNull();
    expect(steps[5]).toHaveTextContent("Flow ended");
    expect(steps[5]).toHaveTextContent("hangup");
    expect(steps[6]!.querySelector(".cdr-step-detail")).toBeNull();
    expect(steps[7]).toHaveTextContent("custom.thing");
    expect(steps[7]).toHaveTextContent('{"a":1}');
    expect(steps[8]!.querySelector(".cdr-step-detail")).toBeNull();

    // The row's Close button collapses without re-toggling through the row.
    await userEvent.click(within(row).getByRole("button", { name: "Close" }));
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Call timeline")).toBeNull();
  });

  it("shows dashes for missing facts, a loading line, then the no-events message", async () => {
    const gate = deferred<unknown>();
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/v1/admin/cdr?")) return { items: [bare], total: 1, page: 1, pageSize: 25 };
      return gate.promise;
    });
    renderPage(<CdrPage />);
    const row = (await screen.findByText("weird")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Details" }));

    const detail = row.nextElementSibling as HTMLElement;
    expect(within(detail).getByText("common.loading")).toBeInTheDocument();
    const fact = (k: string) => within(detail).getByText(k).nextElementSibling;
    expect(fact("Answered")).toHaveTextContent("—");
    expect(fact("Talk time")).toHaveTextContent("0s");
    expect(fact("Wait")).toHaveTextContent("—");
    expect(fact("Trunk")).toHaveTextContent("—");
    expect(fact("MOS")).toHaveTextContent("—");
    expect(fact("Jitter / loss")).toHaveTextContent("—");

    gate.resolve({ cdr: bare, events: [] });
    expect(await within(detail).findByText("No IVR/flow events for this call.")).toBeInTheDocument();

    // Clicking the row again collapses it.
    await userEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "false");
  });

  it("says the timeline could not be loaded instead of claiming the call had no events, and retries", async () => {
    let down = true;
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/v1/admin/cdr?")) return { items: [bare], total: 1, page: 1, pageSize: 25 };
      if (down) throw new Error("boom");
      // An answer without an event list reads as "no events", it does not break the row.
      return { cdr: {} };
    });
    renderPage(<CdrPage />);
    await userEvent.click(await screen.findByText("weird"));
    const alert = await screen.findByRole("alert");
    expect(screen.queryByText("No IVR/flow events for this call.")).toBeNull();
    down = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No IVR/flow events for this call.")).toBeInTheDocument();
  });

  it("does not toggle the row when the recording cell is clicked", async () => {
    renderPage(<CdrPage />);
    const row = (await screen.findByText("05551234567")).closest("tr") as HTMLElement;
    const link = within(row).getByRole("link", { name: "Play recording" });
    fireEvent.click(link.closest("td") as HTMLElement);
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(apiGet).not.toHaveBeenCalledWith("/api/v1/admin/cdr/c1/timeline");
  });
});
