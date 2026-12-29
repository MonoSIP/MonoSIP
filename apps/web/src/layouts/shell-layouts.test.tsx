import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";

const { SoftphoneMock } = vi.hoisted(() => {
  class SoftphoneMock {
    static instances: SoftphoneMock[] = [];
    static requestNotifyPermission = vi.fn(async () => "default");
    status = "idle";
    onStatus?: (s: string, d?: string) => void;
    onSession?: (s: unknown) => void;
    onCallPhase?: (phase: string, info?: { seconds?: number; peer?: string }) => void;
    onMediaWarning?: (code: string) => void;
    connect = vi.fn(async (_c: unknown) => {});
    disconnect = vi.fn(async (_s?: boolean) => {});
    answer = vi.fn(async () => {});
    hangup = vi.fn(async () => {});
    setMute = vi.fn();
    loadPreferredDevices = vi.fn(async () => {});
    constructor() {
      SoftphoneMock.instances.push(this);
    }
    static get last() {
      return SoftphoneMock.instances[SoftphoneMock.instances.length - 1]!;
    }
  }
  return { SoftphoneMock };
});
vi.mock("../lib/softphone", () => ({ Softphone: SoftphoneMock }));

const api = vi.hoisted(() => ({
  get: vi.fn(async (_path: string): Promise<unknown> => null),
  post: vi.fn(async (_path: string): Promise<unknown> => ({})),
}));
vi.mock("../lib/api", () => ({ api }));
const toast = vi.hoisted(() => ({ message: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import i18n from "../i18n";
import { useStore } from "../store";
import { AdminLayout } from "./AdminLayout";
import { PortalLayout } from "./PortalLayout";
import { PhoneProvider, formatCallTime, isLiveCall, usePhone, usePhoneOptional } from "../lib/phone-context";

const creds = { extension: "101", password: "pw", domain: "sip.example", displayName: "Ali" };

function routeApi(overrides: Record<string, unknown> = {}) {
  api.get.mockImplementation(async (path: string) => {
    if (path in overrides) {
      const v = overrides[path];
      if (v instanceof Error) throw v;
      return v;
    }
    if (path === "/api/v1/me/sip-credentials") return creds;
    if (path === "/api/v1/admin/time") return { timezone: "UTC" };
    if (path === "/api/v1/me") return { timezone: "UTC" };
    if (path === "/api/v1/admin/updates") return null;
    return [];
  });
}

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

beforeEach(() => {
  SoftphoneMock.instances = [];
  api.get.mockReset();
  api.post.mockReset();
  api.post.mockResolvedValue({});
  routeApi();
  toast.message.mockClear();
  toast.error.mockClear();
  localStorage.clear();
  useStore.setState({ actor: null, theme: "dark" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (i18n.language !== "en") await i18n.changeLanguage("en");
});

function GoTo({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(to)}>
      go {to}
    </button>
  );
}

function renderAdmin(path = "/extensions") {
  useStore.setState({ actor: { type: "admin", id: "a", email: "a@x" } });
  return render(
    <QueryClientProvider client={client()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/login" element={<p>login page</p>} />
          <Route path="/" element={<AdminLayout />}>
            <Route index element={<p>dashboard</p>} />
            <Route path="extensions" element={<GoTo to="/queues" />} />
            <Route path="queues" element={<p>queues page</p>} />
            <Route path="flows/:id" element={<p>designer</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("AdminLayout", () => {
  it("opens the mobile nav, closes it on Escape, the overlay and navigation", async () => {
    renderAdmin();
    const menu = await screen.findByRole("button", { name: "Menu" });
    const aside = document.querySelector("aside")!;
    expect(aside.className).toContain("hidden");
    await userEvent.click(menu);
    expect(menu).toHaveAttribute("aria-expanded", "true");
    expect(aside.className).not.toMatch(/ hidden/);
    fireEvent.keyDown(window, { key: "Enter" });
    expect(menu).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(menu).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(menu);
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(menu).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(menu);
    await userEvent.click(screen.getByRole("button", { name: "go /queues" }));
    expect(await screen.findByText("queues page")).toBeInTheDocument();
    expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("link", { name: /Queues/ })).toHaveClass("active");
  });

  it("hides the nav and tools in the flow designer", async () => {
    renderAdmin("/flows/f1");
    expect(await screen.findByText("designer")).toBeInTheDocument();
    expect(document.querySelector("aside")).toBeNull();
    expect(screen.queryByRole("button", { name: "Menu" })).toBeNull();
    expect(document.querySelector(".admin-shell")).toHaveClass("overflow-hidden");
  });

  it("shows the update banner and version chip, and hides the banner on dismiss", async () => {
    routeApi({
      "/api/v1/admin/updates": {
        current: "1.0.0",
        latest: "9.0.0",
        updateAvailable: true,
        releaseUrl: "https://example.com/v9",
        publishedAt: null,
        name: null,
      },
    });
    renderAdmin();
    expect(await screen.findByRole("status")).toHaveTextContent("v9.0.0");
    expect(document.querySelector(".brand-ver-update")).toHaveAttribute("href", "https://example.com/v9");
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("switches theme and language from the brand menu, and closes it on outside press and Escape", async () => {
    renderAdmin();
    const brand = await screen.findByRole("button", { name: "MonoSIP" });
    await userEvent.click(brand);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: /Dark mode/i }));
    expect(useStore.getState().theme).toBe("light");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(brand.querySelector("img")).toHaveAttribute("src", "/monosip-lockup.svg");

    await userEvent.click(brand);
    expect(screen.getByRole("menuitem", { name: /EN/ })).toBeInTheDocument();
    // A press inside the menu keeps it open.
    fireEvent.pointerDown(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: /EN/ }));
    await waitFor(() => expect(i18n.language).toBe("tr"));

    await userEvent.click(screen.getByRole("button", { name: "MonoSIP" }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "MonoSIP" }));
    fireEvent.keyDown(document, { key: "x" });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("signs out to the login page", async () => {
    renderAdmin();
    await userEvent.click(await screen.findByRole("button", { name: "MonoSIP" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /Log out|Sign out|Logout/i }));
    expect(await screen.findByText("login page")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/api/v1/auth/logout");
    expect(useStore.getState().actor).toBeNull();
  });
});

function renderPortal(path = "/directory", actor: unknown = { type: "extension", id: "e", number: "101", name: "Ali" }) {
  useStore.setState({ actor: actor as never });
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  return render(
    <QueryClientProvider client={client()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/login" element={<p>login page</p>} />
          <Route path="/" element={<PortalLayout />}>
            <Route index element={<p>phone page</p>} />
            <Route path="directory" element={<p>directory page</p>} />
            <Route path="voicemail" element={<p>voicemail page</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PortalLayout", () => {
  it("badges unread voicemail and unseen missed calls, capping at 99+", async () => {
    routeApi({
      "/api/v1/me/voicemails": Array.from({ length: 120 }, (_, i) => ({ read: i < 10 })),
      "/api/v1/me/missed-calls": [
        { status: "pending", seen: false },
        { status: "pending", seen: true },
        { status: "returned" },
        { status: "pending" },
      ],
    });
    renderPortal();
    await waitFor(() => expect(document.querySelectorAll(".nav-badge.is-vm")).toHaveLength(2));
    for (const b of document.querySelectorAll(".nav-badge.is-vm")) expect(b).toHaveTextContent("99+");
    for (const b of document.querySelectorAll(".nav-badge.is-missed")) expect(b).toHaveTextContent("2");
  });

  it("shows no badges when the lists come back empty", async () => {
    routeApi({ "/api/v1/me/voicemails": null, "/api/v1/me/missed-calls": null });
    renderPortal();
    expect(await screen.findByText("directory page")).toBeInTheDocument();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/v1/me/missed-calls"));
    expect(document.querySelector(".nav-badge")).toBeNull();
  });

  it("marks the registration dot and hides the mini phone on the phone page", async () => {
    renderPortal("/");
    expect(await screen.findByText("phone page")).toBeInTheDocument();
    expect(document.querySelector(".mini-phone")).toBeNull();
    await waitFor(() => expect(SoftphoneMock.last.onStatus).toBeTypeOf("function"));
    expect(document.querySelector(".nav-reg.is-off")).not.toBeNull();
    act(() => SoftphoneMock.last.onStatus!("registered"));
    expect(document.querySelectorAll(".nav-reg.is-on").length).toBeGreaterThan(0);
  });

  it("stays on the phone page when a call rings there", async () => {
    renderPortal("/");
    await waitFor(() => expect(SoftphoneMock.last.onCallPhase).toBeTypeOf("function"));
    act(() => SoftphoneMock.last.onCallPhase!("ringing", { seconds: 0, peer: "0532" }));
    expect(screen.getByText("phone page")).toBeInTheDocument();
  });

  it("shows name and number on the user card and works its menu", async () => {
    renderPortal();
    const card = await screen.findByRole("button", { name: /Ali/ });
    expect(card).toHaveTextContent("A");
    expect(card).toHaveTextContent("101");
    await userEvent.click(card);
    await userEvent.click(screen.getByRole("menuitem", { name: /Dark mode/i }));
    expect(useStore.getState().theme).toBe("light");
    await userEvent.click(card);
    fireEvent.pointerDown(screen.getByRole("menu"));
    fireEvent.keyDown(document, { key: "a" });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    await userEvent.click(card);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    await userEvent.click(card);
    await userEvent.click(screen.getByRole("menuitem", { name: /EN/ }));
    await waitFor(() => expect(i18n.language).toBe("tr"));
    await userEvent.click(screen.getByRole("button", { name: /Ali/ }));
    await userEvent.click(screen.getAllByRole("menuitem").at(-1)!);
    expect(await screen.findByText("login page")).toBeInTheDocument();
  });

  it("shows connecting, calling and a finished call on the mini phone", async () => {
    renderPortal();
    await waitFor(() => expect(SoftphoneMock.last.onStatus).toBeTypeOf("function"));
    const sp = SoftphoneMock.last;
    const mini = () => document.querySelector(".mini-phone")!;
    act(() => sp.onStatus!("connecting"));
    expect(mini()).toHaveTextContent(i18n.t("portal.connecting"));
    expect(mini()).toHaveClass("is-off");
    act(() => sp.onCallPhase!("dialing", { seconds: 0, peer: "102" }));
    expect(mini()).toHaveTextContent(i18n.t("portal.calling"));
    expect(mini()).toHaveClass("is-live");
    act(() => sp.onCallPhase!("ended", { seconds: 4 }));
    act(() => sp.onCallPhase!("idle"));
    act(() => sp.onCallPhase!("ended", { seconds: 0 }));
    expect(mini().querySelector(".mini-phone-peer")).toHaveTextContent("—");
    expect(mini().querySelector(".mini-phone-time")).toBeNull();
  });

  it("falls back to a dash for an actor without a name or number", async () => {
    renderPortal("/directory", { type: "admin", id: "a", email: "a@x" });
    const card = await screen.findByRole("button", { name: /—/ });
    expect(card.querySelector(".portal-user-ext")).toBeNull();
  });
});

describe("phone context", () => {
  function wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client()}>
        <PhoneProvider>{children}</PhoneProvider>
      </QueryClientProvider>
    );
  }

  it("formats call time and tells live phases apart", () => {
    expect(formatCallTime(65.9)).toBe("1:05");
    expect(formatCallTime(-3)).toBe("0:00");
    expect(isLiveCall("idle", true)).toBe(true);
    expect(isLiveCall("ended", false)).toBe(false);
    expect(isLiveCall("dialing", false)).toBe(true);
  });

  it("throws outside the provider, while the optional hook returns null", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderHook(() => usePhone())).toThrow("usePhone must be used inside <PhoneProvider>");
    expect(renderHook(() => usePhoneOptional()).result.current).toBeNull();
  });

  it("connects with the portal credentials and tracks status, calls and media warnings", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = renderHook(() => usePhone(), { wrapper });
    await waitFor(() => expect(SoftphoneMock.last.connect).toHaveBeenCalledWith(creds));
    expect(result.current.domain).toBe("sip.example");
    const sp = SoftphoneMock.last;
    act(() => sp.onStatus!("registered", "ok"));
    expect(result.current.status).toBe("registered");
    expect(result.current.detail).toBe("ok");

    act(() => {
      sp.onSession!({});
      sp.onCallPhase!("active", { seconds: 3, peer: "102" });
    });
    expect(result.current.inCall).toBe(true);
    expect(result.current.peer).toBe("102");
    act(() => vi.advanceTimersByTime(2000));
    expect(result.current.callSeconds).toBe(5);
    act(() => {
      result.current.setMuted(true);
      result.current.setHeld(true);
    });

    act(() => sp.onMediaWarning!("no_rtp"));
    expect(result.current.noRtp).toBe(true);
    expect(toast.error).toHaveBeenCalledWith(i18n.t("portal.noRtp"));

    act(() => {
      sp.onSession!(null);
      sp.onCallPhase!("ended");
    });
    expect(result.current.muted).toBe(false);
    expect(result.current.held).toBe(false);
    expect(toast.message).toHaveBeenCalledWith(i18n.t("portal.callEnded", { time: "0:00" }));
    act(() => sp.onCallPhase!("ended", { seconds: 75, peer: "102" }));
    expect(toast.message).toHaveBeenLastCalledWith(i18n.t("portal.callEnded", { time: "1:15" }));
    act(() => sp.onCallPhase!("idle", { seconds: 0 }));
    expect(result.current.peer).toBe("");
    expect(result.current.noRtp).toBe(false);

    act(() => {
      sp.onCallPhase!("active", { seconds: 0, peer: "103" });
      result.current.resetCall();
    });
    expect(result.current.callPhase).toBe("idle");
    expect(result.current.inCall).toBe(false);
    vi.useRealTimers();
  });

  it("shows a failed credential load as an error", async () => {
    routeApi({ "/api/v1/me/sip-credentials": new Error("no creds") });
    const { result } = renderHook(() => usePhone(), { wrapper });
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(toast.error).toHaveBeenCalledWith("no creds");
    expect(SoftphoneMock.last.connect).not.toHaveBeenCalled();
  });

  it("ignores callbacks and failures after unmount, and disconnects silently", async () => {
    let fail!: (e: Error) => void;
    api.get.mockImplementation(() => new Promise((_, rej) => (fail = rej)));
    const { unmount } = renderHook(() => usePhone(), { wrapper });
    const sp = SoftphoneMock.last;
    unmount();
    expect(sp.disconnect).toHaveBeenCalledWith(true);
    sp.onStatus!("registered");
    sp.onSession!({});
    sp.onCallPhase!("ended");
    sp.onMediaWarning!("no_rtp");
    fail(new Error("late"));
    await Promise.resolve();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.message).not.toHaveBeenCalled();
  });

  it("stops before connecting when unmounted while credentials load", async () => {
    let done!: (v: unknown) => void;
    api.get.mockImplementation(() => new Promise((res) => (done = res)));
    const { unmount } = renderHook(() => usePhone(), { wrapper });
    const sp = SoftphoneMock.last;
    unmount();
    done(creds);
    await new Promise((r) => setTimeout(r, 0));
    expect(sp.connect).not.toHaveBeenCalled();
  });

  it("drops a connect failure that lands after unmount", async () => {
    let fail!: (e: Error) => void;
    const { unmount } = renderHook(() => usePhone(), { wrapper });
    const sp = SoftphoneMock.last;
    sp.connect.mockImplementationOnce(() => new Promise((_, rej) => (fail = rej)));
    await waitFor(() => expect(sp.connect).toHaveBeenCalled());
    unmount();
    fail(new Error("late"));
    await new Promise((r) => setTimeout(r, 0));
    expect(toast.error).not.toHaveBeenCalled();
  });
});
