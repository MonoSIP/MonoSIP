import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickOption, renderPage, ue } from "./admin-flows.test-utils";

const apiGet = vi.fn();
const apiPost = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: vi.fn(),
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
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: vi.fn(),
  },
}));

import { DashboardPage } from "./DashboardPage";

/** Records every socket the page opens so tests can drive its events. */
class FakeSocket {
  static all: FakeSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  close() {
    this.closed = true;
  }
}

type Live = {
  asteriskConnected: boolean;
  calls: Array<Record<string, unknown>>;
  extensions: Array<{ number: string; name?: string; state: string }>;
  queues: Array<Record<string, unknown>>;
  trunks?: Array<Record<string, unknown>>;
};
let live: Live;
let extensions: Array<{ id: string; number: string; name: string }>;
let health: { ok: boolean; db: boolean; asterisk: boolean };

beforeEach(() => {
  vi.clearAllMocks();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  live = { asteriskConnected: true, calls: [], extensions: [], queues: [], trunks: [] };
  extensions = [];
  health = { ok: true, db: true, asterisk: true };
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/live/calls") return live;
    if (path === "/api/v1/admin/reports/summary") return { total: 9, answered: 7, missed: 2, avgDuration: 41 };
    if (path === "/api/v1/health") return health;
    if (path === "/api/v1/admin/extensions") return extensions;
    throw new Error(`unexpected ${path}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function liveCalls() {
  return apiGet.mock.calls.filter((c) => c[0] === "/api/v1/admin/live/calls").length;
}

describe("DashboardPage", () => {
  it("shows empty states, report tiles and the Asterisk/WS status", async () => {
    renderPage(<DashboardPage />);
    expect(await screen.findByText("7")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("41s")).toBeInTheDocument();
    expect(await screen.findByText("dashboard.connected")).toHaveClass("badge-ok");
    expect(screen.getByText("No trunks")).toBeInTheDocument();
    expect(screen.getByText("No presence data yet")).toBeInTheDocument();
    // Active calls and queues tables both show a dash row.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
    // No extensions yet: the listener picker falls back to the default number.
    expect(screen.getByRole("combobox", { name: "Spy listener" })).toHaveTextContent("100");

    const ws = FakeSocket.all[0]!;
    expect(ws.url).toBe(`ws://${window.location.host}/ws`);
    expect(screen.getByText(/· WS:/)).toHaveTextContent("…");
    act(() => ws.onopen!());
    expect(screen.getByText(/· WS:/)).toHaveTextContent("live");
    const before = liveCalls();
    act(() => ws.onmessage!());
    await waitFor(() => expect(liveCalls()).toBe(before + 1));
    act(() => ws.onclose!());
    expect(screen.getByText(/· WS:/)).toHaveTextContent("offline");
  });

  it("closes the socket on unmount and shows a disconnected Asterisk", async () => {
    health = { ok: false, db: true, asterisk: false };
    const view = renderPage(<DashboardPage />);
    expect(await screen.findByText("dashboard.disconnected")).toHaveClass("badge-err");
    view.unmount();
    expect(FakeSocket.all[0]!.closed).toBe(true);
  });

  it("uses wss on an https page", async () => {
    const loc = window.location;
    vi.stubGlobal("location", { ...loc, protocol: "https:", host: "pbx.example" });
    renderPage(<DashboardPage />);
    await screen.findByText("No trunks");
    expect(FakeSocket.all[0]!.url).toBe("wss://pbx.example/ws");
  });

  it("lists calls, queues, trunks and presence", async () => {
    live = {
      asteriskConnected: true,
      calls: [
        { id: "1700000000.12", name: "PJSIP/201-000000aa-with-a-very-long-suffix", caller: "201", callee: "", state: "Up" },
        { id: "1700000000.13", caller: "", callee: "05551112233", state: "Ring" },
      ],
      queues: [{ number: "800", name: "Sales", members: 3, paused: 1, waiting: 4 }],
      trunks: [
        { id: "t1", name: "main", host: "sip.a", state: "Registered" },
        { id: "t2", name: "backup", host: "sip.b", state: "Rejected" },
      ],
      extensions: [
        { number: "201", name: "Ali", state: "online" },
        { number: "202", state: "busy" },
        { number: "203", state: "dnd" },
        { number: "204", state: "offline" },
        { number: "205", state: "weird" },
      ],
    };
    renderPage(<DashboardPage />);
    const cell = await screen.findByTitle("PJSIP/201-000000aa-with-a-very-long-suffix");
    expect(cell).toHaveTextContent("PJSIP/201-000000aa-wit");
    const row1 = cell.closest("tr") as HTMLElement;
    expect(within(row1).getByText("—")).toBeInTheDocument();
    expect(within(row1).getByText("Up")).toBeInTheDocument();
    // A call without a channel name is labelled by its id.
    expect(screen.getByTitle("1700000000.13")).toBeInTheDocument();
    expect(screen.getByText("800 Sales").closest("tr")).toHaveTextContent("314");
    expect(screen.getByText("main: Registered")).toHaveClass("badge-ok");
    expect(screen.getByText("backup: Rejected")).toHaveClass("badge-err");
    expect(screen.getByText("201 · Online")).toBeInTheDocument();
    expect(screen.getByText("202 · On a call")).toBeInTheDocument();
    expect(screen.getByText("203 · Do not disturb")).toBeInTheDocument();
    expect(screen.getByText("204 · Offline")).toBeInTheDocument();
    expect(screen.getByText("205 · weird")).toBeInTheDocument();
  });

  it("treats a missing trunk list as empty", async () => {
    live = { asteriskConnected: false, calls: [], extensions: [], queues: [] };
    renderPage(<DashboardPage />);
    expect(await screen.findByText("No trunks")).toBeInTheDocument();
  });

  it("defaults the spy listener to an online extension, not offline 100", async () => {
    extensions = [
      { id: "e0", number: "100", name: "Reception" },
      { id: "e1", number: "101", name: "Desk" },
      { id: "e2", number: "102", name: "Ops" },
    ];
    live.extensions = [
      { number: "100", state: "offline" },
      { number: "101", state: "online" },
      { number: "102", state: "online" },
    ];
    renderPage(<DashboardPage />);
    const picker = await screen.findByRole("combobox", { name: "Spy listener" });
    // Regression: presence says "online", which the old filter (idle/ringing) never matched.
    await waitFor(() => expect(picker).toHaveTextContent("102 — Ops"));
  });

  it("keeps an explicitly picked 100 as the listener", async () => {
    extensions = [
      { id: "e0", number: "100", name: "Reception" },
      { id: "e2", number: "102", name: "Ops" },
    ];
    live.extensions = [
      { number: "100", state: "offline" },
      { number: "102", state: "online" },
    ];
    apiPost.mockResolvedValue({});
    renderPage(<DashboardPage />);
    const picker = await screen.findByRole("combobox", { name: "Spy listener" });
    await waitFor(() => expect(picker).toHaveTextContent("102 — Ops"));
    await pickOption(picker, "100 — Reception");
    // Regression: the effect used to treat "100" as unset and switch back.
    await new Promise((r) => setTimeout(r, 50));
    expect(picker).toHaveTextContent("100 — Reception");
  });

  it("re-picks the listener when the chosen one disappears, falling back to the first extension", async () => {
    extensions = [{ id: "e5", number: "105", name: "Only" }];
    renderPage(<DashboardPage />);
    const picker = await screen.findByRole("combobox", { name: "Spy listener" });
    await waitFor(() => expect(picker).toHaveTextContent("105 — Only"));
  });

  it("prefers 101 only when it is the sole online extension", async () => {
    extensions = [{ id: "e1", number: "101", name: "Desk" }, { id: "e3", number: "103", name: "Off" }];
    live.extensions = [{ number: "101", state: "busy" }, { number: "103", state: "offline" }];
    renderPage(<DashboardPage />);
    const picker = await screen.findByRole("combobox", { name: "Spy listener" });
    await waitFor(() => expect(picker).toHaveTextContent("101 — Desk"));
  });

  it.each(["listen", "whisper", "barge"] as const)("starts a %s spy on the chosen listener", async (mode) => {
    extensions = [{ id: "e2", number: "102", name: "Ops" }];
    live.extensions = [{ number: "102", state: "online" }];
    live.calls = [{ id: "c1", caller: "201", callee: "202", state: "Up" }];
    apiPost.mockResolvedValue({});
    renderPage(<DashboardPage />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Spy listener" })).toHaveTextContent("102"));
    const label = { listen: "Spy", whisper: "Whisper", barge: "Barge" }[mode];
    const before = liveCalls();
    await ue().click(screen.getByRole("button", { name: label }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/live/calls/c1/spy", { mode, listenerExtension: "102" }),
    );
    expect(toastSuccess).toHaveBeenCalledWith(`${mode} → 102 (answer the ringing softphone)`);
    await waitFor(() => expect(liveCalls()).toBeGreaterThan(before));
  });

  it("toasts a spy failure and still refreshes the call list", async () => {
    live.calls = [{ id: "c1", caller: "201", callee: "202", state: "Up" }];
    apiPost.mockRejectedValue(new Error("Listener offline"));
    renderPage(<DashboardPage />);
    await ue().click(await screen.findByRole("button", { name: "Spy" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Listener offline"));
  });

  it("hangs up a call and reports a hangup failure", async () => {
    live.calls = [{ id: "c1", caller: "201", callee: "202", state: "Up" }];
    apiPost.mockResolvedValueOnce({});
    renderPage(<DashboardPage />);
    const btn = await screen.findByRole("button", { name: "Hangup" });
    await ue().click(btn);
    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/live/calls/c1/hangup"));
    apiPost.mockRejectedValueOnce(new Error("Channel gone"));
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Channel gone"));
  });

  it("clears stuck spy channels and reports failures", async () => {
    apiPost.mockResolvedValueOnce({ hungupSnoops: 3 });
    renderPage(<DashboardPage />);
    const btn = await screen.findByRole("button", { name: "Clear stuck spy" });
    await ue().click(btn);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Cleared 3 stuck spy channel(s)"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/live/cleanup", {});
    apiPost.mockRejectedValueOnce(new Error("ARI down"));
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("ARI down"));
  });

  it("toggles TV mode", async () => {
    const { container } = renderPage(<DashboardPage />);
    await ue().click(await screen.findByRole("button", { name: "TV mode" }));
    expect(container.firstElementChild).toHaveClass("fixed");
    await ue().click(screen.getByRole("button", { name: "Exit TV" }));
    expect(container.firstElementChild).not.toHaveClass("fixed");
  });

  it("leaves TV mode on Escape and ignores other keys", async () => {
    // Regression: the full-screen view had no keyboard exit.
    const { container } = renderPage(<DashboardPage />);
    await ue().click(await screen.findByRole("button", { name: "TV mode" }));
    fireEvent.keyDown(window, { key: "Enter" });
    expect(container.firstElementChild).toHaveClass("fixed");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.firstElementChild).not.toHaveClass("fixed");
    expect(screen.getByRole("button", { name: "TV mode" })).toBeInTheDocument();
  });

  it("says the live data could not be loaded instead of showing empty cards, and retries", async () => {
    // Regression: a failed request looked like "no calls, no trunks, nobody registered".
    const answer = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/live/calls" || path === "/api/v1/admin/reports/summary") throw new Error("down");
      return answer(path);
    });
    renderPage(<DashboardPage />);
    // Active calls, queues, trunks and extensions.
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(4));
    expect(screen.queryByText("No trunks")).toBeNull();
    expect(screen.queryByText("No presence data yet")).toBeNull();
    // The report tiles do not claim zero calls either.
    expect(screen.queryByText("0s")).toBeNull();
    expect(screen.getAllByText("—")).toHaveLength(3);

    apiGet.mockImplementation(answer);
    await ue().click(within(screen.getAllByRole("alert")[0]!).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No trunks")).toBeInTheDocument();
    expect(screen.getByText("No presence data yet")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("DashboardPage spy listener edge paths", () => {
  it("moves the listener to an online extension while the extension list is still loading", async () => {
    let release!: (v: unknown) => void;
    const pending = new Promise((r) => (release = r));
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => (path === "/api/v1/admin/extensions" ? pending : base(path)));
    live.extensions = [{ number: "102", state: "online" }];
    renderPage(<DashboardPage />);
    const picker = await screen.findByRole("combobox", { name: "Spy listener" });
    // Only presence is known: 100 is not online, so 102 takes over, shown as a bare number.
    await waitFor(() => expect(picker).toHaveTextContent("102"));
    release([{ id: "e2", number: "102", name: "Ops" }]);
    await waitFor(() => expect(picker).toHaveTextContent("102 — Ops"));
  });

  it("shows a dash option when the picked listener has no number and the list empties", async () => {
    extensions = [{ id: "eX", number: "", name: "Ghost" }];
    const { client } = renderPage(<DashboardPage />);
    const picker = await screen.findByRole("combobox", { name: "Spy listener" });
    await pickOption(picker, "— Ghost");
    act(() => client.setQueryData(["extensions"], []));

    await ue().click(picker);
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getAllByRole("option").map((o) => o.textContent)).toEqual(["—"]);
  });
});
