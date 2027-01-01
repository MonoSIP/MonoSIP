import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Recording list + player modal driven through a controllable WaveSurfer double. */

type Player = {
  url?: string;
  fetchParams?: { credentials?: string };
  handlers: Record<string, () => void>;
  duration: number;
  playing: boolean;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const { wave } = vi.hoisted(() => ({
  wave: { players: [] as Player[], duration: 12, playImpl: null as null | (() => Promise<void>) },
}));

vi.mock("wavesurfer.js", () => ({
  default: {
    create(opts: { url?: string; fetchParams?: { credentials?: string } }) {
      const p: Player = {
        ...opts,
        handlers: {},
        duration: wave.duration,
        playing: false,
        play: vi.fn(() => (wave.playImpl ? wave.playImpl() : Promise.resolve())),
        pause: vi.fn(),
        destroy: vi.fn(),
      };
      wave.players.push(p);
      const api = {
        on(ev: string, fn: () => void) {
          p.handlers[ev] = fn;
          return api;
        },
        destroy: p.destroy,
        play: p.play,
        pause: p.pause,
        isPlaying: () => p.playing,
        getDuration: () => p.duration,
      };
      return api;
    },
  },
}));

const get = vi.fn();
const toastError = vi.fn();
vi.mock("../../lib/api", () => ({ api: { get: (...a: unknown[]) => get(...a) } }));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) };
});
vi.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a), success: vi.fn() } }));

import { MyRecordingsPage } from "./MyRecordingsPage";

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MyRecordingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const rows = [
  { id: "r1", callId: "c1", caller: "101", callee: "202", duration: 12, createdAt: "2026-01-01T10:00:00Z" },
  { id: "r2", callId: "c2", caller: null, callee: "303", duration: 4, createdAt: "2026-01-01T11:00:00Z" },
  { id: "r3", callId: "c3", caller: null, callee: null, duration: 1, createdAt: "2026-01-01T12:00:00Z" },
];

beforeEach(() => {
  vi.clearAllMocks();
  wave.players = [];
  wave.duration = 12;
  wave.playImpl = null;
  get.mockResolvedValue(rows);
});

async function openPlayer(index: number) {
  const buttons = await screen.findAllByRole("button", { name: "Play" });
  await userEvent.click(buttons[index]!);
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(wave.players.length).toBeGreaterThan(0));
  return dialog;
}

function last() {
  return wave.players[wave.players.length - 1]!;
}

describe("MyRecordingsPage", () => {
  it("lists recordings with their parties and duration", async () => {
    renderPage();
    expect(await screen.findByText("101 → 202")).toBeInTheDocument();
    expect(screen.getByText("— → 303")).toBeInTheDocument();
    // Row with no parties shows a single dash.
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
    expect(get).toHaveBeenCalledWith("/api/v1/me/recordings");
  });

  it("shows the empty state with no recordings", async () => {
    get.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByRole("status")).toHaveTextContent("portal.recordingsEmpty");
  });

  it("renders nothing in the list area while loading", () => {
    get.mockImplementation(() => new Promise(() => {}));
    renderPage();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText("Recordings")).not.toBeInTheDocument();
  });

  it("streams the chosen recording with credentials and autoplays when ready", async () => {
    renderPage();
    const dialog = await openPlayer(0);
    expect(within(dialog).getByText("101 → 202")).toBeInTheDocument();
    expect(last().url).toBe("/api/v1/me/recordings/r1/stream");
    expect(last().fetchParams).toEqual({ credentials: "include" });

    await act(async () => last().handlers.ready!());
    expect(last().play).toHaveBeenCalled();
    expect(await within(dialog).findByRole("button", { name: "Pause" })).toBeInTheDocument();

    // pause/play/finish events drive the button label.
    act(() => last().handlers.pause!());
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeInTheDocument();
    act(() => last().handlers.play!());
    expect(within(dialog).getByRole("button", { name: "Pause" })).toBeInTheDocument();
    act(() => last().handlers.finish!());
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeInTheDocument();
  });

  it("toggles playback from the footer button", async () => {
    renderPage();
    const dialog = await openPlayer(0);
    const btn = within(dialog).getByRole("button", { name: "Play" });
    await userEvent.click(btn);
    expect(last().play).toHaveBeenCalledTimes(1);
    last().playing = true;
    await userEvent.click(btn);
    expect(last().pause).toHaveBeenCalledTimes(1);
  });

  it("titles the player with a dash for a missing caller and Player when both are missing", async () => {
    renderPage();
    let dialog = await openPlayer(1);
    expect(within(dialog).getByText("— → 303")).toBeInTheDocument();
    // Focus sits on the footer button: the first Escape dismisses its tooltip, the second the modal.
    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard("{Escape}");
    // Closing destroys the player.
    await waitFor(() => expect(wave.players[0]!.destroy).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    dialog = await openPlayer(2);
    expect(within(dialog).getByText("Player")).toBeInTheDocument();
  });

  it("flags an empty recording file and disables play", async () => {
    wave.duration = 0.01;
    renderPage();
    const dialog = await openPlayer(0);
    await act(async () => last().handlers.ready!());
    expect(await within(dialog).findByText("Recording file is empty")).toBeInTheDocument();
    expect(last().play).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Play" })).toBeDisabled();
  });

  it("treats a zero duration as empty", async () => {
    wave.duration = 0;
    renderPage();
    const dialog = await openPlayer(0);
    await act(async () => last().handlers.ready!());
    expect(await within(dialog).findByText("Recording file is empty")).toBeInTheDocument();
  });

  it("reports a rejected autoplay", async () => {
    wave.playImpl = () => Promise.reject(new Error("NotAllowedError"));
    renderPage();
    const dialog = await openPlayer(0);
    await act(async () => last().handlers.ready!());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Playback failed"));
    // The browser's raw refusal text is not shown to the user.
    expect(within(dialog).getByText("Playback failed")).toBeInTheDocument();
    expect(within(dialog).queryByText(/NotAllowedError/)).not.toBeInTheDocument();
  });

  it("reports an audio load error", async () => {
    renderPage();
    const dialog = await openPlayer(0);
    act(() => last().handlers.error!());
    expect(await within(dialog).findByText("Could not load audio")).toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith("Could not load recording");
  });
});
