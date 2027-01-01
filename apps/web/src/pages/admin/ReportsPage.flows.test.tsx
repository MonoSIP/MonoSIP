import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Reports page flows: every report card, the date-range filter that feeds all
 * report queries, and the live Asterisk log stream (EventSource).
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

import { ReportsPage } from "./ReportsPage";
import { getSystemTimezone, setSystemTimezone } from "../../lib/datetime";
import { renderPage } from "./admin-flows.helpers";

/** Minimal EventSource double: tests push named events through `emit`. */
class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static last: FakeEventSource | null = null;
  readyState = FakeEventSource.CONNECTING;
  onerror: (() => void) | null = null;
  closed = false;
  listeners: Record<string, Set<(ev: Event) => void>> = {};
  constructor(public url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (ev: Event) => void) {
    (this.listeners[type] ??= new Set()).add(fn);
  }
  removeEventListener(type: string, fn: (ev: Event) => void) {
    this.listeners[type]?.delete(fn);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown) {
    act(() => {
      for (const fn of this.listeners[type] ?? []) fn({ data } as unknown as Event);
    });
  }
}

const reports: Record<string, unknown> = {};
const origTz = getSystemTimezone();

beforeEach(() => {
  vi.clearAllMocks();
  FakeEventSource.last = null;
  vi.stubGlobal("EventSource", FakeEventSource);
  Object.assign(reports, {
    summary: { total: 12, answered: 9, missed: 3, abandoned: 2, avgDuration: 41, slaPercent: 75 },
    extensions: [
      { extension: "201", total: 5, talk: 120 },
      { extension: "", total: 1, talk: 0 },
    ],
    queues: [
      { queue: "800", total: 7, answered: 6, abandoned: 1, avgWait: 9 },
      { queue: "801", total: 2, avgWait: 0 },
      { queue: null, total: 4, avgWait: 0 },
    ],
    ivr: {
      items: [{ digit: "1", count: 17 }],
      hangups: [{ where: "menu:Main", count: 4 }],
    },
    quality: { total: 33, avgMos: 4.211, avgJitter: 2.34, avgLoss: 0.5 },
  });
  apiGet.mockImplementation(async (path: string) => {
    const key = path.replace("/api/v1/admin/reports/", "").split("?")[0]!;
    if (key in reports) return reports[key];
    throw new Error(`unexpected GET ${path}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setSystemTimezone(origTz);
});

describe("ReportsPage cards", () => {
  it("renders summary, quality, queue, extension and IVR figures", async () => {
    renderPage(<ReportsPage />);
    expect(await screen.findByRole("heading", { name: "reports.title" })).toBeInTheDocument();

    expect(await screen.findByText("12")).toBeInTheDocument();
    expect(screen.getByText("75%")).toBeInTheDocument();
    expect(screen.getByText("41s")).toBeInTheDocument();

    expect(await screen.findByText("4.21")).toBeInTheDocument();
    expect(screen.getByText("2.3")).toBeInTheDocument();
    expect(screen.getByText("0.50")).toBeInTheDocument();
    expect(screen.getByText("33")).toBeInTheDocument();

    // Queue rows without a queue number are dropped; missing counters show a dash.
    const q800 = (await screen.findByText("800")).closest("tr") as HTMLElement;
    expect(within(q800).getByText("9s")).toBeInTheDocument();
    const q801 = screen.getByText("801").closest("tr") as HTMLElement;
    expect(within(q801).getAllByText("—")).toHaveLength(2);
    expect(screen.queryByText("4", { selector: "td.col-num" })).not.toBeNull(); // hangup count

    const ext = screen.getByText("201").closest("tbody") as HTMLElement;
    expect(within(ext).getAllByRole("row")).toHaveLength(1);
    expect(within(ext).getByText("120s")).toBeInTheDocument();

    expect(screen.getByText("17")).toBeInTheDocument();
    expect(screen.getByText("menu:Main")).toBeInTheDocument();
  });

  it("shows zeros, the no-samples note and dashes when reports are empty", async () => {
    Object.assign(reports, {
      summary: { total: 0, answered: 0, missed: 0, avgDuration: 0 },
      extensions: [],
      queues: [{ queue: null, total: 3, avgWait: 0 }],
      ivr: { items: [] },
      quality: { total: 0, avgMos: 0, avgJitter: 0, avgLoss: 0 },
    });
    renderPage(<ReportsPage />);

    expect(
      await screen.findByText(/Voice quality \(MOS\/jitter\/loss\) has no samples yet/),
    ).toBeInTheDocument();
    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getByText("0s")).toBeInTheDocument();
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(5));
    // Queue, DTMF and hangup tables each fall back to a single dash row.
    expect(screen.getAllByText("—", { selector: "td" })).toHaveLength(3);
  });

  it("formats missing quality averages as zero when samples exist", async () => {
    reports.quality = { total: 7 };
    renderPage(<ReportsPage />);
    expect(await screen.findByText("7", { selector: "div.text-2xl" })).toBeInTheDocument();
    expect(screen.getAllByText("0.00")).toHaveLength(2);
    expect(screen.getByText("0.0")).toBeInTheDocument();
  });

  it("says each report could not be loaded instead of showing zeros, and retries", async () => {
    // Regression: failed requests rendered as "0 calls" and "no samples yet".
    const answer = apiGet.getMockImplementation()!;
    apiGet.mockRejectedValue(new Error("down"));
    renderPage(<ReportsPage />);
    // Summary, quality, queues, extensions and the two IVR cards.
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(6));
    expect(screen.queryByText(/has no samples yet/)).toBeNull();
    expect(screen.queryByText("0%")).toBeNull();

    apiGet.mockImplementation(answer);
    for (const alert of screen.getAllByRole("alert")) {
      fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    }
    expect(await screen.findByText("75%")).toBeInTheDocument();
    expect(await screen.findByText("4.21")).toBeInTheDocument();
    expect(await screen.findByText("800")).toBeInTheDocument();
    expect(await screen.findByText("201")).toBeInTheDocument();
    expect(await screen.findByText("menu:Main")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("ReportsPage date range", () => {
  it("sends the range to every report as PBX wall-clock time, not browser time", async () => {
    // A zone far from any CI host zone, so browser-local parsing would differ.
    setSystemTimezone("Pacific/Kiritimati"); // UTC+14, no DST
    renderPage(<ReportsPage />);
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(5));
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/reports/summary");

    const [fromInput, toInput] = Array.from(
      document.querySelectorAll('input[type="datetime-local"]'),
    ) as HTMLInputElement[];
    fireEvent.change(fromInput!, { target: { value: "2026-01-02T09:00" } });
    fireEvent.change(toInput!, { target: { value: "2026-01-02T18:30" } });

    const qs = "?from=2026-01-01T19%3A00%3A00.000Z&to=2026-01-02T04%3A30%3A00.000Z";
    for (const r of ["summary", "extensions", "queues", "ivr", "quality"]) {
      await waitFor(() => expect(apiGet).toHaveBeenCalledWith(`/api/v1/admin/reports/${r}${qs}`));
    }
  });

  it("refuses a From date after the To date and asks for nothing", async () => {
    // Regression: a reversed range was sent and every report showed zeros.
    renderPage(<ReportsPage />);
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(5));
    const [fromInput, toInput] = Array.from(
      document.querySelectorAll('input[type="datetime-local"]'),
    ) as HTMLInputElement[];
    fireEvent.change(toInput!, { target: { value: "2026-01-02T09:00" } });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(10));
    fireEvent.change(fromInput!, { target: { value: "2026-01-03T09:00" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("The From date must be before the To date.");
    expect(apiGet).toHaveBeenCalledTimes(10);

    fireEvent.change(fromInput!, { target: { value: "2026-01-01T09:00" } });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(15));
  });

  it("sends only the bound that is set", async () => {
    setSystemTimezone("UTC");
    renderPage(<ReportsPage />);
    const toInput = document.querySelectorAll('input[type="datetime-local"]')[1] as HTMLInputElement;
    fireEvent.change(toInput, { target: { value: "2026-03-04T05:06" } });
    await waitFor(() =>
      expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/reports/summary?to=2026-03-04T05%3A06%3A00.000Z"),
    );
  });
});

describe("ReportsPage Asterisk log", () => {
  it("streams lines, tags warnings and errors, and closes on unmount", async () => {
    const { unmount } = renderPage(<ReportsPage />);
    const es = FakeEventSource.last!;
    expect(es.url).toBe("/api/v1/admin/reports/asterisk-log");
    const log = screen.getByRole("log", { name: "Asterisk log" });
    expect(within(log).getByText("Waiting for lines")).toBeInTheDocument();

    es.emit("meta", JSON.stringify({ state: "open" }));
    expect(screen.getByText("Live")).toBeInTheDocument();

    es.emit("line", "[x] ERROR[12] chan_pjsip: boom");
    es.emit("line", "[x] WARNING[3] res_rtp: hmm");
    es.emit("line", "[x] VERBOSE plain");
    es.emit("line", ""); // ignored
    es.emit("line", undefined); // ignored
    const lines = within(log).getAllByText(/\[x\]/);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toHaveClass("is-err");
    expect(lines[1]).toHaveClass("is-warn");
    expect(lines[2]).toHaveClass("asterisk-log-line");
    expect(lines[2]).not.toHaveClass("is-err");

    unmount();
    expect(es.closed).toBe(true);
    expect(es.listeners.line?.size ?? 0).toBe(0);
    expect(es.listeners.meta?.size ?? 0).toBe(0);
  });

  it("keeps only the newest 800 lines", () => {
    renderPage(<ReportsPage />);
    const es = FakeEventSource.last!;
    act(() => {
      for (let i = 1; i <= 805; i++) {
        for (const fn of es.listeners.line ?? []) fn({ data: `line-${i}` } as unknown as Event);
      }
    });
    const log = screen.getByRole("log", { name: "Asterisk log" });
    expect(log.children).toHaveLength(800);
    expect(within(log).queryByText("line-5")).toBeNull();
    expect(within(log).getByText("line-6")).toBeInTheDocument();
    expect(within(log).getByText("line-805")).toBeInTheDocument();
  });

  it("reports a missing log, a reset on new meta, and an offline stream", () => {
    renderPage(<ReportsPage />);
    const es = FakeEventSource.last!;
    es.emit("line", "old line");
    es.emit("meta", JSON.stringify({ state: "missing" }));
    // A meta frame resets the buffer.
    expect(screen.queryByText("old line")).toBeNull();
    expect(screen.getByText("Asterisk log is not available yet")).toBeInTheDocument();
    expect(screen.getByText("Offline")).toBeInTheDocument();

    // An error while the socket still reports OPEN is a transient blip.
    es.emit("meta", JSON.stringify({}));
    es.readyState = FakeEventSource.OPEN;
    act(() => es.onerror?.());
    expect(screen.getByText("Live")).toBeInTheDocument();

    es.readyState = FakeEventSource.CLOSED;
    act(() => es.onerror?.());
    expect(screen.getByText("Log stream is not connected")).toBeInTheDocument();
  });

  it("survives a malformed or null meta frame instead of throwing", () => {
    renderPage(<ReportsPage />);
    const es = FakeEventSource.last!;
    expect(() => es.emit("meta", "{not json")).not.toThrow();
    expect(screen.getByText("Live")).toBeInTheDocument();
    expect(() => es.emit("meta", "null")).not.toThrow();
    expect(screen.getByText("Live")).toBeInTheDocument();
  });

  it("unpins when scrolled up and jumps back to live", async () => {
    renderPage(<ReportsPage />);
    const es = FakeEventSource.last!;
    es.emit("line", "a");
    const log = screen.getByRole("log", { name: "Asterisk log" });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });

    log.scrollTop = 100;
    fireEvent.scroll(log);
    const back = await screen.findByRole("button", { name: "Back to live" });

    // While unpinned, new lines do not yank the view to the bottom.
    es.emit("line", "b");
    expect(log.scrollTop).toBe(100);

    await userEvent.click(back);
    expect(log.scrollTop).toBe(1000);
    expect(screen.queryByRole("button", { name: "Back to live" })).toBeNull();

    // Pinned again: the next line scrolls to the end.
    log.scrollTop = 0;
    es.emit("line", "c");
    expect(log.scrollTop).toBe(1000);

    // Scrolling near the end keeps it pinned.
    log.scrollTop = 790;
    fireEvent.scroll(log);
    expect(screen.queryByRole("button", { name: "Back to live" })).toBeNull();
  });

  it("renders without a stream when EventSource is unavailable", () => {
    vi.stubGlobal("EventSource", undefined);
    renderPage(<ReportsPage />);
    expect(FakeEventSource.last).toBeNull();
    const log = screen.getByRole("log", { name: "Asterisk log" });
    expect(within(log).getByText("Waiting for lines")).toBeInTheDocument();
  });
});
