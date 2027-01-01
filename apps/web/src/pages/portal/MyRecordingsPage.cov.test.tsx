import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Player = {
  playing: boolean;
  handlers: Record<string, () => void>;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const { wave } = vi.hoisted(() => ({ wave: { players: [] as Player[] } }));

vi.mock("wavesurfer.js", () => ({
  default: {
    create() {
      const p: Player = {
        playing: false,
        handlers: {},
        play: vi.fn(() => Promise.resolve()),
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
        getDuration: () => 10,
      };
      return api;
    },
  },
}));

const get = vi.fn();
vi.mock("../../lib/api", () => ({ api: { get: (...a: unknown[]) => get(...a) } }));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en" } }) };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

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

const realGetComputedStyle = window.getComputedStyle;

beforeEach(() => {
  wave.players = [];
  get.mockReset();
});

afterEach(() => {
  window.getComputedStyle = realGetComputedStyle;
});

describe("MyRecordingsPage edge cases", () => {
  it("shows a dash for a missing callee in the list and the player title", async () => {
    get.mockResolvedValue([
      { id: "r1", callId: "c1", caller: "101", callee: null, duration: 3, createdAt: "2026-01-01T10:00:00Z" },
    ]);
    renderPage();
    expect(await screen.findByText("101 → —")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Play" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("101 → —")).toBeInTheDocument();
  });

  it("says the list could not be loaded instead of claiming there are no recordings", async () => {
    get.mockRejectedValueOnce(new Error("boom")).mockResolvedValue([
      { id: "r1", callId: "c1", caller: "101", callee: "102", duration: 3, createdAt: "2026-01-01T10:00:00Z" },
    ]);
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(screen.queryByText("portal.recordingsEmpty")).not.toBeInTheDocument();
    // The error offers another try, and a working reply replaces it with the list.
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByRole("button", { name: "Play" })).not.toHaveLength(0);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("ignores the play button while the closing player animates out", async () => {
    // Radix keeps the dialog mounted until its exit animation ends; the player is
    // already destroyed by then, so a late press must not reach it.
    const anim = { name: "none" };
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (el.matches?.('[role="dialog"], .rt-BaseDialogOverlay')) {
        return {
          get animationName() {
            return anim.name;
          },
          display: "block",
          getPropertyValue: () => "",
        } as unknown as CSSStyleDeclaration;
      }
      return realGetComputedStyle(el, pseudo);
    }) as typeof window.getComputedStyle;

    get.mockResolvedValue([
      { id: "r1", callId: "c1", caller: "101", callee: "202", duration: 3, createdAt: "2026-01-01T10:00:00Z" },
    ]);
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Play" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(wave.players).toHaveLength(1));
    const player = wave.players[0]!;

    anim.name = "rt-dialog-content-hide";
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(player.destroy).toHaveBeenCalled());
    // Still on screen during the exit animation.
    expect(dialog).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Play" }));
    expect(player.play).not.toHaveBeenCalled();
    expect(player.pause).not.toHaveBeenCalled();

    const overlay = dialog.closest(".rt-BaseDialogOverlay")!;
    act(() => {
      for (const node of [dialog, overlay]) {
        // jsdom has no AnimationEvent; Radix only reads animationName.
        const end = Object.assign(new Event("animationend"), { animationName: anim.name });
        node.dispatchEvent(end);
      }
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
