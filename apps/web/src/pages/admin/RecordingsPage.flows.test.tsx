import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Recordings page flows: list, submit-to-apply filters, pagination, the
 * waveform player (including ?id= deep links from the call log) and the
 * per-recording access log. `api`, `sonner` and wavesurfer.js are mocked.
 */

const apiGet = vi.fn();
const toastError = vi.fn();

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
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: (...a: unknown[]) => toastError(...a), message: vi.fn() },
}));

type Player = {
  opts: { url?: string; fetchParams?: { credentials?: string }; container?: unknown };
  handlers: Record<string, (e?: unknown) => void>;
  destroyed: boolean;
  playing: boolean;
  duration: number;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
};
const { players } = vi.hoisted(() => ({ players: [] as Player[] }));
vi.mock("wavesurfer.js", () => ({
  default: {
    create(opts: Player["opts"]) {
      const p: Player = {
        opts,
        handlers: {},
        destroyed: false,
        playing: false,
        duration: 12,
        play: vi.fn(() => Promise.resolve()),
        pause: vi.fn(),
      };
      players.push(p);
      return {
        on(ev: string, fn: (e?: unknown) => void) {
          p.handlers[ev] = fn;
        },
        destroy() {
          p.destroyed = true;
        },
        getDuration: () => p.duration,
        isPlaying: () => p.playing,
        play: () => p.play(),
        pause: () => p.pause(),
      };
    },
  },
}));

import { RecordingsPage } from "./RecordingsPage";
import { fmtDateTime, pbxLocalToIso } from "../../lib/datetime";
import { chooseOption, deferred, lastGet, renderPage } from "./admin-flows.helpers";
import { reactHandler } from "./admin-cov.test-utils";

type Rec = Record<string, unknown>;
const r1: Rec = { id: "r1", callId: "c1", caller: "100", callee: "101", duration: 12, createdAt: "2026-01-01T10:00:00Z" };
const r2: Rec = { id: "r2", callId: "c2", caller: null, callee: "200", duration: 3, createdAt: "2026-01-01T11:00:00Z" };
const r3: Rec = { id: "r3", callId: "c3", caller: "300", callee: null, duration: 0, createdAt: "2026-01-01T12:00:00Z" };
const r4: Rec = { id: "r4", callId: "c4", caller: null, callee: null, duration: 1, createdAt: "2026-01-01T13:00:00Z" };

let listImpl: (qs: URLSearchParams) => unknown;
let single: Record<string, unknown>;
let accessLogs: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  players.length = 0;
  listImpl = () => ({ items: [r1, r2, r3, r4], total: 4, page: 1, pageSize: 25 });
  single = {};
  accessLogs = {};
  apiGet.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/v1/admin/recordings?")) return listImpl(new URLSearchParams(path.split("?")[1]));
    let m = path.match(/^\/api\/v1\/admin\/recordings\/([^/]+)\/access-log$/);
    if (m) {
      const v = accessLogs[m[1]!];
      if (v instanceof Error) throw v;
      return v ?? [];
    }
    m = path.match(/^\/api\/v1\/admin\/recordings\/([^/]+)$/);
    if (m && single[m[1]!]) return single[m[1]!];
    throw new Error(`unexpected GET ${path}`);
  });
});

const recRow = (text: string) => screen.getByText(text, { selector: "td" }).closest("tr") as HTMLElement;
const player = () => players[players.length - 1]!;

describe("RecordingsPage list", () => {
  it("lists recordings with both parties, durations and a download link", async () => {
    renderPage(<RecordingsPage />);
    expect(await screen.findByRole("heading", { name: "nav.recordings" })).toBeInTheDocument();
    const row = (await screen.findByText("100 → 101")).closest("tr") as HTMLElement;
    expect(within(row).getByText("12s")).toBeInTheDocument();
    expect(within(row).getByText(fmtDateTime("2026-01-01T10:00:00Z"))).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      "/api/v1/admin/recordings/r1/download",
    );
    expect(screen.getByText("— → 200")).toBeInTheDocument();
    expect(screen.getByText("300 → —")).toBeInTheDocument();
    expect(screen.getByText("—", { selector: "td" })).toBeInTheDocument();
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/recordings?page=1&pageSize=25");
    // No filter typed yet: no Clear button, no dialog.
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows loading, then the empty message, with no pager", async () => {
    const gate = deferred<unknown>();
    listImpl = () => gate.promise;
    renderPage(<RecordingsPage />);
    expect(await screen.findByText("common.loading")).toBeInTheDocument();
    gate.resolve({ items: [], total: 0, page: 1, pageSize: 25 });
    expect(await screen.findByText("No recordings yet.")).toBeInTheDocument();
    expect(screen.queryByRole("navigation")).toBeNull();
  });
});

describe("RecordingsPage filters", () => {
  it("applies typed filters only on submit, as a PBX-day range, and clears them", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    const [fromInput, toInput] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[];
    fireEvent.change(fromInput!, { target: { value: "2026-01-01" } });
    fireEvent.change(toInput!, { target: { value: "2026-01-03" } });
    await userEvent.type(screen.getByPlaceholderText("Caller or called number"), " 100 ");
    // The date pickers constrain each other.
    expect(fromInput).toHaveAttribute("max", "2026-01-03");
    expect(toInput).toHaveAttribute("min", "2026-01-01");

    // Drafts alone do not query.
    expect(lastGet(apiGet, "/api/v1/admin/recordings?")).toBe("/api/v1/admin/recordings?page=1&pageSize=25");
    listImpl = () => ({ items: [], total: 0, page: 1, pageSize: 25 });
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));

    const expected = new URLSearchParams({
      page: "1",
      pageSize: "25",
      from: pbxLocalToIso("2026-01-01")!,
      to: pbxLocalToIso("2026-01-03", true)!,
      number: "100",
    });
    await waitFor(() =>
      expect(lastGet(apiGet, "/api/v1/admin/recordings?")).toBe(`/api/v1/admin/recordings?${expected}`),
    );
    expect(await screen.findByText("No recordings match these filters.")).toBeInTheDocument();

    listImpl = () => ({ items: [r1], total: 1, page: 1, pageSize: 25 });
    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() =>
      expect(lastGet(apiGet, "/api/v1/admin/recordings?")).toBe("/api/v1/admin/recordings?page=1&pageSize=25"),
    );
    expect(fromInput).toHaveValue("");
    expect(screen.getByPlaceholderText("Caller or called number")).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("ignores a whitespace-only number", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.type(screen.getByPlaceholderText("Caller or called number"), "   ");
    // A draft is present, so Clear is offered even before submitting.
    expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(lastGet(apiGet, "/api/v1/admin/recordings?")).toBe("/api/v1/admin/recordings?page=1&pageSize=25");
    expect(screen.queryByText("No recordings match these filters.")).toBeNull();
  });

  it("sends a single date bound when only one is set", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    const toInput = document.querySelectorAll('input[type="date"]')[1] as HTMLInputElement;
    fireEvent.change(toInput, { target: { value: "2026-02-01" } });
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    const expected = new URLSearchParams({ page: "1", pageSize: "25", to: pbxLocalToIso("2026-02-01", true)! });
    await waitFor(() =>
      expect(lastGet(apiGet, "/api/v1/admin/recordings?")).toBe(`/api/v1/admin/recordings?${expected}`),
    );
  });
});

describe("RecordingsPage pagination", () => {
  it("pages forward and resets to page 1 on a new page size", async () => {
    listImpl = (qs) =>
      qs.get("page") === "2"
        ? { items: [r2], total: 30, page: 2, pageSize: 25 }
        : { items: [r1], total: 30, page: 1, pageSize: 25 };
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("— → 200")).toBeInTheDocument();
    expect(lastGet(apiGet, "/api/v1/admin/recordings?")).toBe("/api/v1/admin/recordings?page=2&pageSize=25");

    await chooseOption(screen.getByRole("combobox", { name: "Rows per page" }), "100");
    await waitFor(() =>
      expect(lastGet(apiGet, "/api/v1/admin/recordings?")).toBe("/api/v1/admin/recordings?page=1&pageSize=100"),
    );
  });
});

describe("RecordingsPage player", () => {
  it("loads the waveform with credentials and plays, pauses and finishes", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "100 → 101" })).toBeInTheDocument();
    expect(within(dialog).getByText(`${fmtDateTime("2026-01-01T10:00:00Z")} · 12s`)).toBeInTheDocument();
    await waitFor(() => expect(players).toHaveLength(1));
    expect(player().opts.url).toBe("/api/v1/admin/recordings/r1/stream");
    expect(player().opts.fetchParams).toEqual({ credentials: "include" });

    const btn = within(dialog).getByRole("button", { name: "Play" });
    expect(btn).toBeDisabled();
    act(() => player().handlers.ready!());
    expect(btn).toBeEnabled();

    await userEvent.click(btn);
    expect(player().play).toHaveBeenCalled();
    act(() => player().handlers.play!());
    const pauseBtn = within(dialog).getByRole("button", { name: "Pause" });
    player().playing = true;
    await userEvent.click(pauseBtn);
    expect(player().pause).toHaveBeenCalled();
    act(() => player().handlers.pause!());
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeInTheDocument();
    act(() => player().handlers.play!());
    act(() => player().handlers.finish!());
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeInTheDocument();

    const first = player();
    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(first.destroyed).toBe(true);
  });

  it("keeps Play disabled on reopen until the new waveform is ready", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));
    let dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => player().handlers.ready!());
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeEnabled();

    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeDisabled();
    await waitFor(() => expect(players).toHaveLength(2));
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeDisabled();
    act(() => player().handlers.ready!());
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeEnabled();
  });

  it("toasts when the browser refuses playback", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => player().handlers.ready!());
    player().play.mockRejectedValueOnce(new Error("NotAllowedError"));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Play" }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Playback failed — check browser audio permission"),
    );
  });

  it("flags an empty recording and keeps Play disabled", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));
    await waitFor(() => expect(players).toHaveLength(1));
    player().duration = 0.01;
    act(() => player().handlers.ready!());
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Recording file is empty or unreadable")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeDisabled();
  });

  it("treats an unknown duration as empty", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));
    await waitFor(() => expect(players).toHaveLength(1));
    player().duration = NaN;
    act(() => player().handlers.ready!());
    expect(screen.getByText("Recording file is empty or unreadable")).toBeInTheDocument();
  });

  it("reports a load error", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => player().handlers.error!(new Error("401")));
    expect(screen.getByText("Could not load audio (auth or file missing)")).toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith("Could not load recording");
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("opens a deep-linked recording that is not on the current page", async () => {
    single.r9 = { id: "r9", callId: "c9", caller: "555", callee: "201", duration: 44, createdAt: "2026-01-05T10:00:00Z" };
    renderPage(<RecordingsPage />, ["/recordings?id=r9"]);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("heading", { name: "555 → 201" })).toBeInTheDocument();
    expect(within(dialog).getByText(/· 44s$/)).toBeInTheDocument();
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/recordings/r9");
    await waitFor(() => expect(players.at(-1)?.opts.url).toBe("/api/v1/admin/recordings/r9/stream"));
  });

  it("uses the listed row for a deep link on the current page, without an extra fetch (regression)", async () => {
    renderPage(<RecordingsPage />, ["/recordings?id=r1"]);
    await screen.findByText("100 → 101", { selector: "td" });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "100 → 101" })).toBeInTheDocument();
    expect(apiGet).not.toHaveBeenCalledWith("/api/v1/admin/recordings/r1");
  });

  it("still fetches a deep link when the list itself fails", async () => {
    listImpl = () => Promise.reject(new Error("down"));
    single.r9 = { id: "r9", callId: "c9", caller: "555", callee: "201", duration: 44, createdAt: "2026-01-05T10:00:00Z" };
    renderPage(<RecordingsPage />, ["/recordings?id=r9"]);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("heading", { name: "555 → 201" })).toBeInTheDocument();
  });

  it("shows a generic player title when a deep-linked recording cannot be loaded", async () => {
    renderPage(<RecordingsPage />, ["/recordings?id=gone"]);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/recordings/gone"));
    expect(within(dialog).getByRole("heading", { name: "Player" })).toBeInTheDocument();
  });
});

describe("RecordingsPage access log", () => {
  async function openLog(rowText: string) {
    await screen.findByText(rowText, { selector: "td" });
    await userEvent.click(within(recRow(rowText)).getByRole("button", { name: "Access log" }));
    return screen.findByRole("dialog");
  }

  it("lists who opened a recording", async () => {
    accessLogs.r2 = [
      { id: "a1", action: "stream", at: "2026-01-02T08:00:00Z", actorType: "admin" },
      { id: "a2", action: "download", at: "2026-01-02T09:00:00Z", actorType: "extension" },
    ];
    renderPage(<RecordingsPage />);
    const dialog = await openLog("— → 200");
    expect(within(dialog).getByText("— → 200")).toBeInTheDocument();
    expect(await within(dialog).findAllByRole("listitem")).toHaveLength(2);
    expect(within(dialog).getByText(/extension · download/)).toBeInTheDocument();
    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows nothing while loading, then the empty note", async () => {
    const gate = deferred<unknown>();
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) =>
      path.endsWith("/access-log") ? gate.promise : base(path),
    );
    renderPage(<RecordingsPage />);
    const dialog = await openLog("100 → 101");
    expect(within(dialog).queryByRole("listitem")).toBeNull();
    expect(within(dialog).queryByText("No one has opened this recording yet.")).toBeNull();
    gate.resolve([]);
    expect(await within(dialog).findByText("No one has opened this recording yet.")).toBeInTheDocument();
  });

  it("says so when the access log cannot be loaded, and retries", async () => {
    accessLogs.r1 = new Error("forbidden");
    renderPage(<RecordingsPage />);
    const dialog = await openLog("100 → 101");
    const alert = await within(dialog).findByRole("alert");
    expect(within(dialog).queryByText("No one has opened this recording yet.")).toBeNull();
    delete accessLogs.r1;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByText("No one has opened this recording yet.")).toBeInTheDocument();
  });
});

describe("RecordingsPage failed load", () => {
  it("says the list could not be loaded instead of claiming there are no recordings, and retries", async () => {
    const working = listImpl;
    listImpl = () => {
      throw new Error("down");
    };
    renderPage(<RecordingsPage />);
    const alert = await screen.findByRole("alert");
    expect(screen.queryByText("No recordings yet.")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    listImpl = working;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("100 → 101")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("RecordingsPage edge paths", () => {
  it("treats a null access log as nobody having opened the recording", async () => {
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => (path.endsWith("/access-log") ? null : base(path)));
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101", { selector: "td" });
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Access log" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("No one has opened this recording yet.")).toBeInTheDocument();
  });

  it("ignores a Play press that lands after the player was torn down", async () => {
    renderPage(<RecordingsPage />);
    await screen.findByText("100 → 101");
    await userEvent.click(within(recRow("100 → 101")).getByRole("button", { name: "Play" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => player().handlers.ready!());
    const btn = within(dialog).getByRole("button", { name: "Play" });
    expect(btn).toBeEnabled();
    const onClick = reactHandler(btn, "onClick");

    await userEvent.keyboard("{Escape}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(player().destroyed).toBe(true);
    act(() => void onClick({}));
    expect(player().play).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});
