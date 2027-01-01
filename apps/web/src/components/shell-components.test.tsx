import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Bell, Pencil, Star } from "lucide-react";

const api = vi.hoisted(() => ({
  get: vi.fn(async (_path: string): Promise<unknown> => []),
  post: vi.fn(async (_path: string): Promise<unknown> => ({})),
}));
vi.mock("../lib/api", () => ({ api }));
const toast = vi.hoisted(() => ({ message: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import "../i18n";
import { useStore } from "../store";
import { APP_VERSION } from "../lib/version";
import { AppBrand, ProductVersion, signOut } from "./AppBrand";
import { AmbientBackground } from "./AmbientBackground";
import { DestPicker } from "./DestPicker";
import { UpdateBanner } from "./UpdateBanner";
import {
  Field,
  IconBtn,
  IconLink,
  Menu,
  MenuItem,
  Modal,
  Pagination,
  SectionCard,
  Segmented,
  SelectInput,
  StatTile,
  TooltipProvider,
  pageWindow,
} from "./ui";
import { readUpdateDismissed, useUpdateCheck, writeUpdateDismissed } from "../hooks/useUpdateCheck";
import { usePortalLive } from "../hooks/usePortalLive";

function withQuery(children: ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {children}
    </QueryClientProvider>
  );
}

beforeEach(() => {
  api.get.mockReset();
  api.get.mockResolvedValue([]);
  api.post.mockReset();
  api.post.mockResolvedValue({});
  toast.message.mockClear();
  localStorage.clear();
  useStore.setState({ actor: null, theme: "dark" });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("AppBrand", () => {
  it("shows the build version, or a link to a newer release", () => {
    const { rerender } = render(<ProductVersion />);
    expect(screen.getByText(`v${APP_VERSION}`)).toHaveAttribute("title", `MonoSIP ${APP_VERSION}`);
    rerender(<ProductVersion update={{ latest: "9.9.9", releaseUrl: "https://example.com/r" }} />);
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "https://example.com/r");
    expect(link).toHaveTextContent("v9.9.9");
    rerender(<ProductVersion update={{ latest: "v9.9.8", releaseUrl: "https://example.com/r" }} />);
    expect(screen.getByRole("link")).toHaveTextContent("v9.9.8");
    rerender(<ProductVersion update={{ latest: "9.9.9", releaseUrl: "" }} />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("renders the lockup per theme, with a hidden heading when asked", () => {
    const { container, rerender } = render(<AppBrand lockup />);
    expect(container.querySelector("img")).toHaveAttribute("src", "/monosip-lockup-on-dark.svg");
    expect(container.querySelector("img")).toHaveAttribute("alt", "MonoSIP");
    act(() => useStore.setState({ theme: "light" }));
    rerender(<AppBrand lockup asHeading />);
    expect(container.querySelector("img")).toHaveAttribute("src", "/monosip-lockup.svg");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("MonoSIP");
  });

  it("renders the mark row as a heading, a compact title or a plain title with a subtitle", () => {
    const { container, rerender } = render(<AppBrand asHeading subtitle="Admin" />);
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Admin")).toBeInTheDocument();
    rerender(<AppBrand compact />);
    expect(container.querySelector("strong")).toHaveClass("tracking-tight");
    rerender(<AppBrand />);
    expect(container.querySelector("div.m-0")).toHaveTextContent("MonoSIP");
  });

  it("signs out locally even when the logout call fails", async () => {
    const navigate = vi.fn();
    const setActor = vi.fn();
    api.post.mockRejectedValueOnce(new Error("offline"));
    await signOut(navigate, setActor);
    expect(api.post).toHaveBeenCalledWith("/api/v1/auth/logout");
    expect(setActor).toHaveBeenCalledWith(null);
    expect(navigate).toHaveBeenCalledWith("/login", { replace: true });
  });
});

describe("AmbientBackground", () => {
  function stubMedia(reduce: boolean, fine: boolean) {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((q: string) => ({ matches: q.includes("reduced") ? reduce : fine })),
    );
  }

  it("stays still without matchMedia or when reduced motion is preferred", () => {
    const add = vi.spyOn(document, "addEventListener");
    vi.stubGlobal("matchMedia", undefined);
    render(<AmbientBackground />);
    stubMedia(true, true);
    render(<AmbientBackground />);
    expect(add).not.toHaveBeenCalledWith("pointermove", expect.anything(), expect.anything());
  });

  const pointer = (type: string, x: number, y: number) =>
    document.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true }));

  it("drifts toward the pointer, ripples on press and cleans up", () => {
    stubMedia(false, true);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    const cancel = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancel);
    const { container, unmount } = render(<AmbientBackground />);
    const group = container.querySelector("svg > g")!;
    pointer("pointermove", window.innerWidth, window.innerHeight);
    // A second move while a frame is queued does not queue another.
    pointer("pointermove", window.innerWidth, window.innerHeight);
    expect(frames).toHaveLength(1);
    for (let i = 0; i < 500 && frames.length; i++) frames.shift()!(0);
    expect(frames).toHaveLength(0);
    const [, tx, ty] = /translate\(([\d.]+),([\d.]+)\)/.exec(group.getAttribute("transform")!)!;
    expect(Number(tx)).toBeCloseTo(22, 0);
    expect(Number(ty)).toBeCloseTo(17, 0);

    for (let i = 0; i < 6; i++) pointer("pointerdown", 10 * i, 5);
    const ripples = container.querySelectorAll(".pointer-ripple");
    expect(ripples).toHaveLength(5);
    expect((ripples[4] as HTMLElement).style.left).toBe("50px");
    fireEvent.animationEnd(ripples[0]!);
    expect(container.querySelectorAll(".pointer-ripple")).toHaveLength(4);

    unmount();
    expect(cancel).toHaveBeenCalled();
    expect(group.hasAttribute("transform")).toBe(false);
    expect(container.querySelectorAll(".pointer-ripple")).toHaveLength(0);
  });

  it("ignores touch pointers", () => {
    stubMedia(false, false);
    const raf = vi.fn();
    vi.stubGlobal("requestAnimationFrame", raf);
    const { container } = render(<AmbientBackground />);
    fireEvent.pointerMove(document, { clientX: 5, clientY: 5 });
    fireEvent.pointerDown(document, { clientX: 5, clientY: 5 });
    expect(raf).not.toHaveBeenCalled();
    expect(container.querySelectorAll(".pointer-ripple")).toHaveLength(0);
  });
});

describe("DestPicker", () => {
  const rows = (n: string) => [{ id: `${n}-id`, number: `${n}1`, name: `${n} one` }];

  function setup(destType: string, destId: string | null = null) {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith("/extensions")) return rows("7");
      if (path.endsWith("/queues")) return rows("8");
      if (path.endsWith("/ring-groups")) return rows("6");
      if (path.endsWith("/flows")) return [{ id: "f1", name: "Main IVR" }];
      if (path.endsWith("/schedules")) return [{ id: "s1", name: "Office hours" }];
      return [];
    });
    const onChange = vi.fn();
    render(withQuery(<DestPicker destType={destType} destId={destId} onChange={onChange} className="extra" />));
    return onChange;
  }

  it.each([
    ["extension", "71 — 7 one", "71"],
    ["voicemail", "71 — 7 one", "71"],
    ["queue", "81 — 8 one", "81"],
    ["ring_group", "61 — 6 one", "61"],
    ["flow", "Main IVR", "f1"],
    ["schedule", "Office hours", "s1"],
  ])("lists %s targets and reports a pick", async (type, label, value) => {
    const onChange = setup(type);
    await waitFor(() => expect(screen.getAllByRole("combobox")).toHaveLength(2));
    await userEvent.click(screen.getAllByRole("combobox")[1]!);
    await userEvent.click(await screen.findByRole("option", { name: label }));
    expect(onChange).toHaveBeenLastCalledWith(type, value);
  });

  it("clears the target when the empty choice is picked", async () => {
    const onChange = setup("queue", "81");
    await waitFor(() => expect(screen.getAllByRole("combobox")).toHaveLength(2));
    await userEvent.click(screen.getAllByRole("combobox")[1]!);
    await userEvent.click(await screen.findByRole("option", { name: "— select —" }));
    expect(onChange).toHaveBeenLastCalledWith("queue", null);
  });

  it("uses a free-text number for external targets and clears it for hangup", async () => {
    const onChange = setup("external", "+90555");
    const input = screen.getByPlaceholderText("+90555…");
    expect(input).toHaveValue("+90555");
    fireEvent.change(input, { target: { value: "" } });
    expect(onChange).toHaveBeenCalledWith("external", null);
    fireEvent.change(input, { target: { value: "+1" } });
    expect(onChange).toHaveBeenLastCalledWith("external", "+1");
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(await screen.findByRole("option", { name: "Hangup" }));
    expect(onChange).toHaveBeenLastCalledWith("hangup", null);
  });

  it("falls back to a text target while the list loads and clears it on a type change", async () => {
    api.get.mockImplementation(() => new Promise(() => {}));
    const onChange = vi.fn();
    render(withQuery(<DestPicker destType="queue" destId="801" onChange={onChange} />));
    expect(screen.getByPlaceholderText("Number or ID")).toHaveValue("801");
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.click(await screen.findByRole("option", { name: "Schedule" }));
    expect(onChange).toHaveBeenCalledWith("schedule", null);
  });

  it("drops an extension target when switching to an external number", async () => {
    const onChange = setup("extension", "201");
    await userEvent.click(screen.getAllByRole("combobox")[0]!);
    await userEvent.click(await screen.findByRole("option", { name: "External number" }));
    expect(onChange).toHaveBeenLastCalledWith("external", null);
  });

  it("shows no target field for hangup", () => {
    setup("hangup");
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

describe("UpdateBanner", () => {
  it("names the release, links to its notes and can be dismissed", async () => {
    const onDismiss = vi.fn();
    const status = {
      current: "1.0.0",
      latest: "1.1.0",
      updateAvailable: true,
      releaseUrl: "https://example.com/v1.1.0",
      publishedAt: null,
      name: null,
    };
    const { rerender } = render(<UpdateBanner status={status} onDismiss={onDismiss} />);
    expect(screen.getByRole("status")).toHaveTextContent("v1.1.0");
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://example.com/v1.1.0");
    await userEvent.click(screen.getByRole("button"));
    expect(onDismiss).toHaveBeenCalled();
    rerender(<UpdateBanner status={{ ...status, latest: "v2.0.0" }} onDismiss={onDismiss} />);
    expect(screen.getByRole("status")).toHaveTextContent("v2.0.0");
    expect(screen.getByRole("status")).not.toHaveTextContent("vv2.0.0");
  });
});

describe("useUpdateCheck", () => {
  const admin = { type: "admin" as const, id: "a", email: "a@x" };
  const available = {
    current: "1.0.0",
    latest: "1.1.0",
    updateAvailable: true,
    releaseUrl: "https://example.com",
    publishedAt: null,
    name: null,
  };

  it("does not ask for non-admins", () => {
    const { result } = renderHook(() => useUpdateCheck());
    expect(result.current.status).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    result.current.dismissBanner();
    expect(readUpdateDismissed()).toBeNull();
  });

  it("shows the banner for an admin until that version is dismissed", async () => {
    useStore.setState({ actor: admin });
    api.get.mockResolvedValueOnce(available);
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.bannerVisible).toBe(true));
    expect(api.get).toHaveBeenCalledWith("/api/v1/admin/updates");
    act(() => result.current.dismissBanner());
    expect(result.current.bannerVisible).toBe(false);
    expect(readUpdateDismissed()).toBe("1.1.0");
  });

  it("stays hidden for a dismissed version and clears the status when the check fails", async () => {
    writeUpdateDismissed("1.1.0");
    useStore.setState({ actor: admin });
    api.get.mockResolvedValueOnce(available);
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.status).not.toBeNull());
    expect(result.current.bannerVisible).toBe(false);

    api.get.mockRejectedValueOnce(new Error("rate limited"));
    act(() => useStore.setState({ actor: null }));
    act(() => useStore.setState({ actor: admin }));
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.status).toBeNull());
  });

  it("drops answers and errors that arrive after the admin left", async () => {
    useStore.setState({ actor: admin });
    let resolve!: (v: unknown) => void;
    api.get.mockImplementationOnce(() => new Promise((res) => (resolve = res)));
    const { result } = renderHook(() => useUpdateCheck());
    act(() => useStore.setState({ actor: null }));
    await act(async () => resolve(available));
    expect(result.current.status).toBeNull();

    let reject!: (e: unknown) => void;
    api.get.mockImplementationOnce(() => new Promise((_, rej) => (reject = rej)));
    act(() => useStore.setState({ actor: admin }));
    act(() => useStore.setState({ actor: null }));
    await act(async () => reject(new Error("late")));
    expect(result.current.status).toBeNull();
  });

  it("previews a fake update without the API", () => {
    vi.stubEnv("VITE_UPDATE_PREVIEW", "1");
    useStore.setState({ actor: admin });
    const { result } = renderHook(() => useUpdateCheck());
    expect(result.current.bannerVisible).toBe(true);
    const [a, b, c] = APP_VERSION.split(".").map(Number);
    expect(result.current.status!.latest).toBe(`${a}.${b}.${(c ?? 0) + 1}`);
    expect(api.get).not.toHaveBeenCalled();
    vi.stubEnv("VITE_UPDATE_PREVIEW", "true");
    const second = renderHook(() => useUpdateCheck());
    expect(second.result.current.status!.updateAvailable).toBe(true);
  });

  it("survives blocked storage", () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readUpdateDismissed()).toBeNull();
    expect(() => writeUpdateDismissed("1.0.0")).not.toThrow();
  });
});

describe("usePortalLive", () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    onmessage?: (ev: { data: string }) => void;
    onclose?: () => void;
    close = vi.fn(() => this.onclose?.());
    constructor(public url: string) {
      FakeSocket.all.push(this);
    }
    push(msg: unknown) {
      this.onmessage?.({ data: typeof msg === "string" ? msg : JSON.stringify(msg) });
    }
  }

  function mount() {
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue();
    const hook = renderHook(() => usePortalLive(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    return { invalidate, ...hook };
  }

  const ext = { type: "extension" as const, id: "e", number: "101", name: "Ali" };

  beforeEach(() => {
    FakeSocket.all = [];
    vi.stubGlobal("WebSocket", FakeSocket);
  });

  it("opens no socket for admins", () => {
    useStore.setState({ actor: { type: "admin", id: "a", email: "a@x" } });
    mount();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it("refreshes the right lists on each event", () => {
    useStore.setState({ actor: ext });
    const { invalidate } = mount();
    const ws = FakeSocket.all[0]!;
    expect(ws.url).toBe(`ws://${window.location.host}/ws`);

    ws.push({ type: "voicemail.new" });
    expect(toast.message).toHaveBeenCalledWith("New voicemail");
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: ["voicemails"] });

    ws.push({ type: "missed.new" });
    expect(toast.message).toHaveBeenCalledWith("Missed call");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["my-missed"] });
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: ["my-calls"] });

    invalidate.mockClear();
    ws.push({ type: "presence.update", payload: { number: "101" } });
    expect(invalidate.mock.calls).toEqual([[{ queryKey: ["me"] }], [{ queryKey: ["directory"] }]]);

    invalidate.mockClear();
    ws.push({ type: "extension.state", payload: { number: "102" } });
    ws.push({ type: "extension.state" });
    ws.push({ type: "other" });
    ws.push("not json");
    expect(invalidate.mock.calls).toEqual([[{ queryKey: ["directory"] }], [{ queryKey: ["directory"] }]]);
  });

  it("reconnects 5s after the socket drops and stops when unmounted", () => {
    vi.useFakeTimers();
    useStore.setState({ actor: ext });
    const { unmount } = mount();
    FakeSocket.all[0]!.onclose!();
    vi.advanceTimersByTime(5000);
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.all[1]!.onclose!();
    unmount();
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.close).toHaveBeenCalled();
  });

  it("does not reopen after unmount even if a queued retry still fires", () => {
    vi.useFakeTimers();
    useStore.setState({ actor: ext });
    const { unmount } = mount();
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {});
    FakeSocket.all[0]!.onclose!();
    unmount();
    vi.advanceTimersByTime(5000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

describe("ui building blocks", () => {
  it("renders a stat tile, a field hint and section headers in their variants", () => {
    render(
      <TooltipProvider>
        <StatTile icon={Bell} label="Calls" value={42} tone="danger" />
        <StatTile icon={Bell} label="Default" value={1} />
        <Field label="Name" icon={Star} hint="Shown to callers" className="x">
          <input aria-label="name" />
        </Field>
        <Field label="Plain">
          <input aria-label="plain" />
        </Field>
        <SectionCard actions={<button type="button">Act</button>} flush>
          body-a
        </SectionCard>
        <SectionCard title="Titled" icon={Star}>
          body-b
        </SectionCard>
        <SectionCard>body-c</SectionCard>
      </TooltipProvider>,
    );
    expect(screen.getByText("42").closest(".stat-tile")).toHaveAttribute("data-tone", "danger");
    expect(screen.getByText("1").closest(".stat-tile")).toHaveAttribute("data-tone", "cyan");
    expect(screen.getByText("Shown to callers")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Act" }).closest("section")).toHaveClass("section-card-flush");
    expect(screen.getByRole("heading", { name: "Titled" })).toBeInTheDocument();
    expect(screen.getByText("body-c").closest("section")!.querySelector(".section-card-head")).toBeNull();
  });

  it("follows the store theme in the provider", () => {
    useStore.setState({ theme: "light" });
    const { container } = render(<TooltipProvider>x</TooltipProvider>);
    expect(container.querySelector(".radix-themes")).toHaveClass("light");
  });

  it("keeps a modal open on Escape and outside clicks unless dismissable", () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <Modal open onOpenChange={onOpenChange} title="Edit" eyebrow="Step 1" dismissable={false} footer={<button>OK</button>}>
        content
      </Modal>,
    );
    expect(screen.getByText("Step 1")).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.pointerDown(document.body);
    expect(onOpenChange).not.toHaveBeenCalled();
    rerender(
      <Modal open onOpenChange={onOpenChange} title="Edit" description="Desc">
        content
      </Modal>,
    );
    expect(screen.getByText("Desc")).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes a dialog with one Escape when it auto-focuses an icon button", async () => {
    const onOpenChange = vi.fn();
    render(
      <Modal open onOpenChange={onOpenChange} title="Edit">
        <IconBtn icon={Pencil} label="Rename" />
      </Modal>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus());
    expect(screen.queryByRole("tooltip")).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("still shows an icon tooltip when the user tabs to it", async () => {
    const onFocus = vi.fn();
    render(
      <>
        <input aria-label="before" />
        <IconBtn icon={Pencil} label="Rename" onFocus={onFocus} />
        <IconLink icon={Star} label="Docs" href="#docs" />
      </>,
    );
    screen.getByLabelText("before").focus();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus();
    expect(onFocus).toHaveBeenCalled();
    expect((await screen.findAllByText("Rename", { selector: "[role=tooltip] *, [role=tooltip]" })).length).toBeGreaterThan(0);
    await userEvent.tab();
    expect((await screen.findAllByText("Docs", { selector: "[role=tooltip] *, [role=tooltip]" })).length).toBeGreaterThan(0);
  });

  it("stays controlled for an unknown value so the same option can be picked again", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warns = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onValueChange = vi.fn();
    const opts = [
      { value: "", label: "None" },
      { value: "a", label: "Alpha" },
    ];
    const { rerender } = render(
      <SelectInput aria-label="Pick" value="a" onValueChange={onValueChange} options={opts} placeholder="Choose" />,
    );
    rerender(<SelectInput aria-label="Pick" value="gone" onValueChange={onValueChange} options={opts} placeholder="Choose" />);
    expect(screen.getByRole("combobox", { name: "Pick" })).toHaveTextContent("Choose");
    await userEvent.click(screen.getByRole("combobox", { name: "Pick" }));
    await userEvent.click(await screen.findByRole("option", { name: "Alpha" }));
    expect(onValueChange).toHaveBeenLastCalledWith("a");
    // The parent did not take the pick (value is still unknown): picking it again must report again.
    await userEvent.click(screen.getByRole("combobox", { name: "Pick" }));
    await userEvent.click(await screen.findByRole("option", { name: "Alpha" }));
    expect(onValueChange).toHaveBeenCalledTimes(2);
    const noisy = [...errors.mock.calls, ...warns.mock.calls].some((c) => /uncontrolled|controlled/i.test(String(c[0])));
    expect(noisy).toBe(false);
  });

  it("keeps disabled segments unclickable", async () => {
    const onValueChange = vi.fn();
    render(
      <Segmented
        aria-label="Language"
        value="tr"
        onValueChange={onValueChange}
        options={[
          { value: "tr", label: "Türkçe" },
          { value: "en", label: "English", disabled: true },
          { value: "de", label: "Deutsch" },
        ]}
      />,
    );
    const english = screen.getByRole("radio", { name: "English" });
    expect(english).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(english);
    expect(onValueChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("radio", { name: "Deutsch" }));
    expect(onValueChange).toHaveBeenCalledWith("de");
  });

  it("opens a menu and runs the chosen item", async () => {
    const onSelect = vi.fn();
    render(
      <Menu trigger={<button type="button">More</button>} side="top" align="end">
        <MenuItem onSelect={onSelect}>Rename</MenuItem>
        <MenuItem>Inert</MenuItem>
      </Menu>,
    );
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    expect(onSelect).toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Inert" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("windows page numbers with gaps and pages through a long table", async () => {
    expect(pageWindow(6, 12)).toEqual([1, "gap", 4, 5, 6, 7, 8, "gap", 12]);
    expect(pageWindow(1, 1)).toEqual([1]);
    const onPage = vi.fn();
    const onPageSize = vi.fn();
    const labels = {
      range: (f: number, t: number, n: number) => `${f}-${t} of ${n}`,
      perPage: "Rows",
      prev: "Prev",
      next: "Next",
      page: (n: number) => `Page ${n}`,
    };
    const { rerender } = render(
      <Pagination page={6} pageSize={25} total={300} onPage={onPage} onPageSize={onPageSize} labels={labels} />,
    );
    expect(screen.getByText("126-150 of 300")).toBeInTheDocument();
    expect(screen.getAllByText("…")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Page 6" })).toHaveAttribute("aria-current", "page");
    await userEvent.click(screen.getByRole("button", { name: "Prev" }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("button", { name: "Page 12" }));
    expect(onPage.mock.calls).toEqual([[5], [7], [12]]);
    await userEvent.click(screen.getByRole("combobox", { name: "Rows" }));
    await userEvent.click(await screen.findByRole("option", { name: "50" }));
    expect(onPageSize).toHaveBeenCalledWith(50);

    rerender(<Pagination page={1} pageSize={25} total={0} onPage={onPage} labels={labels} />);
    expect(screen.getByText("0-0 of 0")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "Prev" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });
});
