import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Voicemail inbox flows: list, playback across rows, read marking, two-step delete. */

type Player = {
  url?: string;
  handlers: Record<string, () => void>;
  playing: boolean;
  duration: number;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  setTime: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const { wave } = vi.hoisted(() => ({
  wave: {
    players: [] as Player[],
    duration: 5,
    playImpl: null as null | (() => Promise<void>),
  },
}));

vi.mock("wavesurfer.js", () => ({
  default: {
    create(opts: { url?: string }) {
      const p: Player = {
        url: opts.url,
        handlers: {},
        playing: false,
        duration: wave.duration,
        play: vi.fn(() => (wave.playImpl ? wave.playImpl() : Promise.resolve())),
        pause: vi.fn(() => {
          p.playing = false;
        }),
        setTime: vi.fn(),
        destroy: vi.fn(),
      };
      wave.players.push(p);
      const api = {
        on(ev: string, fn: () => void) {
          p.handlers[ev] = fn;
          return api;
        },
        play: p.play,
        pause: p.pause,
        setTime: p.setTime,
        destroy: p.destroy,
        isPlaying: () => p.playing,
        getDuration: () => p.duration,
      };
      return api;
    },
  },
}));

const get = vi.fn();
const patch = vi.fn();
const del = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    delete: (...a: unknown[]) => del(...a),
  },
}));
// The shared load-error block imports the real i18n module, which needs the real initReactI18next.
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k }) };
});
vi.mock("sonner", () => ({
  toast: { error: (...a: unknown[]) => toastError(...a), success: (...a: unknown[]) => toastSuccess(...a) },
}));

import { MyVoicemailPage } from "./MyVoicemailPage";

let data: Array<{ id: string; caller: string | null; at: string; read: boolean }>;

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MyVoicemailPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function player(id: string) {
  const p = wave.players.filter((x) => x.url === `/api/v1/me/voicemails/${id}/stream`);
  return p[p.length - 1]!;
}

function rowOf(caller: string) {
  return screen.getByText(caller).closest("li") as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  wave.players = [];
  wave.duration = 5;
  wave.playImpl = null;
  data = [
    { id: "v1", caller: "300", at: "2026-01-01T10:00:00Z", read: false },
    { id: "v2", caller: null, at: "2026-01-01T11:00:00Z", read: true },
  ];
  get.mockImplementation(async () => data.map((d) => ({ ...d })));
  patch.mockResolvedValue({});
  del.mockResolvedValue({});
});

describe("MyVoicemailPage", () => {
  it("lists messages with the unread count and new/heard dots", async () => {
    renderPage();
    expect(await screen.findByText("1/2")).toHaveClass("is-new");
    expect(rowOf("300").querySelector(".vm-dot")).toHaveClass("is-new");
    expect(rowOf("—").querySelector(".vm-dot")).toHaveClass("is-heard");
    expect(player("v1").url).toBe("/api/v1/me/voicemails/v1/stream");
  });

  it("shows a plain count when all messages are heard", async () => {
    data = [{ id: "v2", caller: "1", at: "2026-01-01T11:00:00Z", read: true }];
    renderPage();
    expect(await screen.findByText("0/1")).not.toHaveClass("is-new");
  });

  it("shows the empty state", async () => {
    data = [];
    renderPage();
    expect(await screen.findByRole("status")).toHaveTextContent("portal.voicemailEmpty");
    expect(screen.queryByText(/\//)).not.toBeInTheDocument();
  });

  it("shows a load error with a retry, not the empty mailbox, when the request fails", async () => {
    get.mockRejectedValueOnce(new Error("Internal error"));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(screen.queryByText("portal.voicemailEmpty")).not.toBeInTheDocument();
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("300")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders no list while loading", () => {
    get.mockImplementation(() => new Promise(() => {}));
    renderPage();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("marks an unread message read the first time it plays, then refetches", async () => {
    renderPage();
    await screen.findByText("300");
    act(() => player("v1").handlers.play!());
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/me/voicemails/v1", { read: true }));
    expect(rowOf("300").querySelector(".vm-dot")).toHaveClass("is-heard");
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    // A second play does not patch again.
    act(() => player("v1").handlers.play!());
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("does not mark an already-read message on play", async () => {
    renderPage();
    await screen.findByText("—");
    act(() => player("v2").handlers.play!());
    expect(patch).not.toHaveBeenCalled();
  });

  it("toasts when marking read fails", async () => {
    patch.mockRejectedValue(new Error("vm gone"));
    renderPage();
    await screen.findByText("300");
    act(() => player("v1").handlers.play!());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("vm gone"));
  });

  it("plays from the start with the Play button, pausing other rows", async () => {
    renderPage();
    await screen.findByText("300");
    player("v2").playing = true;
    await userEvent.click(within(rowOf("300")).getByRole("button", { name: "portal.play" }));
    expect(player("v2").pause).toHaveBeenCalled();
    expect(player("v1").setTime).toHaveBeenCalledWith(0);
    expect(player("v1").play).toHaveBeenCalled();
  });

  it("pauses with the button while playing and swaps the label", async () => {
    renderPage();
    await screen.findByText("300");
    act(() => player("v1").handlers.play!());
    player("v1").playing = true;
    const btn = within(rowOf("300")).getByRole("button", { name: "portal.pause" });
    await userEvent.click(btn);
    expect(player("v1").pause).toHaveBeenCalled();
    expect(player("v1").play).not.toHaveBeenCalled();
    act(() => player("v1").handlers.pause!());
    expect(within(rowOf("300")).getByRole("button", { name: "portal.play" })).toBeInTheDocument();
    act(() => player("v1").handlers.play!());
    act(() => player("v1").handlers.finish!());
    expect(within(rowOf("300")).getByRole("button", { name: "portal.play" })).toBeInTheDocument();
  });

  it("plays from the start when the row itself is clicked, but not on the waveform", async () => {
    renderPage();
    await screen.findByText("300");
    await userEvent.click(screen.getByText("300"));
    expect(player("v1").setTime).toHaveBeenCalledWith(0);
    expect(player("v1").play).toHaveBeenCalledTimes(1);
    await userEvent.click(rowOf("300").querySelector(".vm-wave") as HTMLElement);
    expect(player("v1").play).toHaveBeenCalledTimes(1);
  });

  it("toasts a rejected playback from the button", async () => {
    wave.playImpl = () => Promise.reject(new Error("blocked"));
    renderPage();
    await screen.findByText("300");
    await userEvent.click(within(rowOf("300")).getByRole("button", { name: "portal.play" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("portal.playbackFailed"));
  });

  it("plays on a waveform click, pausing others, unless it is already playing", async () => {
    renderPage();
    await screen.findByText("300");
    player("v2").playing = true;
    act(() => player("v1").handlers.click!());
    expect(player("v2").pause).toHaveBeenCalled();
    expect(player("v1").play).toHaveBeenCalledTimes(1);
    player("v1").playing = true;
    act(() => player("v1").handlers.click!());
    expect(player("v1").play).toHaveBeenCalledTimes(1);
  });

  it("toasts a rejected playback from a waveform click", async () => {
    wave.playImpl = () => Promise.reject(new Error("blocked"));
    renderPage();
    await screen.findByText("300");
    act(() => player("v1").handlers.click!());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("portal.playbackFailed"));
  });

  it("warns about an empty recording when ready, and stays quiet for real audio", async () => {
    renderPage();
    await screen.findByText("300");
    act(() => player("v1").handlers.ready!());
    expect(toastError).not.toHaveBeenCalled();
    player("v1").duration = 0;
    act(() => player("v1").handlers.ready!());
    player("v1").duration = 0.01;
    act(() => player("v1").handlers.ready!());
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(toastError).toHaveBeenCalledWith("portal.recordingMissing");
  });

  it("toasts a load error", async () => {
    renderPage();
    await screen.findByText("300");
    act(() => player("v1").handlers.error!());
    expect(toastError).toHaveBeenCalledWith("portal.playbackFailed");
  });

  it("deletes after a confirming second tap and refetches", async () => {
    renderPage();
    await screen.findByText("300");
    await userEvent.click(within(rowOf("300")).getByRole("button", { name: "portal.delete" }));
    expect(del).not.toHaveBeenCalled();
    data = data.filter((d) => d.id !== "v1");
    await userEvent.click(within(rowOf("300")).getByRole("button", { name: "portal.confirmDelete" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("/api/v1/me/voicemails/v1"));
    expect(toastSuccess).toHaveBeenCalledWith("portal.deleted");
    await waitFor(() => expect(screen.queryByText("300")).not.toBeInTheDocument());
    // Unmounting the row tears its player down.
    expect(player("v1").destroy).toHaveBeenCalled();
  });

  it("keeps the row and the confirm state when delete fails", async () => {
    del.mockRejectedValue(new Error("locked"));
    renderPage();
    await screen.findByText("300");
    await userEvent.click(within(rowOf("300")).getByRole("button", { name: "portal.delete" }));
    await userEvent.click(within(rowOf("300")).getByRole("button", { name: "portal.confirmDelete" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("locked"));
    expect(screen.getByText("300")).toBeInTheDocument();
    expect(within(rowOf("300")).getByRole("button", { name: "portal.confirmDelete" })).toBeInTheDocument();
  });

  it("ignores extra taps while a delete is in flight", async () => {
    let release!: () => void;
    del.mockImplementation(() => new Promise<void>((r) => (release = () => r())));
    renderPage();
    await screen.findByText("300");
    await userEvent.click(within(rowOf("300")).getByRole("button", { name: "portal.delete" }));
    const confirm = within(rowOf("300")).getByRole("button", { name: "portal.confirmDelete" });
    await userEvent.click(confirm);
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    // The button may be disabled while pending; fire the handler directly as a double tap would.
    confirm.click();
    expect(del).toHaveBeenCalledTimes(1);
    await act(async () => release());
  });
});
