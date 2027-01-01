import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PhonePage flows driven through a stubbed phone context, so every call phase
 * (idle, dialing, ringing, active, ended) and media state can be set directly.
 */

const { phoneState, phone } = vi.hoisted(() => {
  const phone = {
    dial: vi.fn(async () => {}),
    answer: vi.fn(async () => {}),
    hangup: vi.fn(async () => {}),
    transfer: vi.fn(async () => {}),
    startConsult: vi.fn(async () => {}),
    completeConsultTransfer: vi.fn(async () => {}),
    cancelConsult: vi.fn(async () => {}),
    setMute: vi.fn(),
    setHold: vi.fn(async () => {}),
    playDtmfTone: vi.fn(),
    sendDtmf: vi.fn(async () => {}),
  };
  const phoneState = {
    current: {} as Record<string, unknown>,
  };
  return { phoneState, phone };
});

function setPhone(over: Record<string, unknown> = {}) {
  phoneState.current = {
    phone,
    status: "registered",
    domain: "sip.example",
    inCall: false,
    callPhase: "idle",
    callSeconds: 0,
    peer: "",
    muted: false,
    held: false,
    noRtp: false,
    setMuted: vi.fn(),
    setHeld: vi.fn(),
    resetCall: vi.fn(),
    ...over,
  };
}

vi.mock("../../lib/phone-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/phone-context")>();
  return { ...actual, usePhone: () => phoneState.current };
});

const get = vi.fn();
const put = vi.fn();
const post = vi.fn(async () => ({}));
const toastError = vi.fn();
const toastSuccess = vi.fn();
const toastMessage = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    put: (...a: unknown[]) => put(...a),
    post: (...a: unknown[]) => post(...(a as [])),
    patch: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
  },
}));
const { lang } = vi.hoisted(() => ({ lang: { current: "en" } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: lang.current } }),
}));
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: (...a: unknown[]) => toastMessage(...a),
  },
}));

import { PhonePage } from "./PhonePage";

type Call = {
  id: string;
  caller: string | null;
  callee: string | null;
  startedAt: string;
  direction: string;
  disposition?: string | null;
};

function seed(opts: { calls?: Call[]; warnings?: Array<{ code: string; en: string; tr: string }>; me?: object } = {}) {
  get.mockImplementation(async (path: string) => {
    if (path === "/api/v1/me") return opts.me ?? { dnd: false, number: "101", name: "Ali" };
    if (path === "/api/v1/me/calls") return opts.calls ?? [];
    if (path === "/api/v1/health") return { media: { warnings: opts.warnings ?? [] } };
    return {};
  });
}

function renderPage(entry = "/") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <PhonePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  lang.current = "en";
  setPhone();
  seed();
});

describe("PhonePage media banner", () => {
  it("shows the no-RTP warning from the softphone", async () => {
    setPhone({ noRtp: true });
    renderPage();
    expect(await screen.findByText("portal.noRtp")).toBeInTheDocument();
  });

  it("shows a relevant health warning and ignores unrelated ones", async () => {
    seed({
      warnings: [
        { code: "trunk_udp", en: "trunk warn", tr: "x" },
        { code: "external_ip", en: "No public media IP", tr: "y" },
      ],
    });
    renderPage();
    expect(await screen.findByText("No public media IP")).toBeInTheDocument();
    expect(screen.queryByText("trunk warn")).not.toBeInTheDocument();
  });

  it("shows the warning in Turkish when the interface is Turkish", async () => {
    lang.current = "tr-TR";
    seed({ warnings: [{ code: "rtp_udp_ports", en: "Publish UDP ports", tr: "UDP portlarını açın" }] });
    renderPage();
    expect(await screen.findByText("UDP portlarını açın")).toBeInTheDocument();
    expect(screen.queryByText("Publish UDP ports")).not.toBeInTheDocument();
  });

  it("colours the banner from theme variables so it stays readable in both themes", async () => {
    setPhone({ noRtp: true });
    renderPage();
    const banner = await screen.findByRole("status");
    // Fixed amber shades and Tailwind dark: variants do not follow the html.light switch.
    expect(banner.className).not.toMatch(/dark:|text-amber/);
    expect(banner.className).toContain("text-[var(--text)]");
  });

  it("shows no banner when media is healthy", async () => {
    seed({ warnings: [{ code: "trunk_udp", en: "trunk warn", tr: "x" }] });
    renderPage();
    await screen.findByText("101");
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/health"));
    expect(screen.queryByText("trunk warn")).not.toBeInTheDocument();
  });
});

describe("PhonePage status bar", () => {
  it("shows the connecting status", async () => {
    setPhone({ status: "connecting" });
    renderPage();
    expect(await screen.findByText("portal.connecting")).toBeInTheDocument();
  });

  it("shows unregistered on error and disables dialing", async () => {
    setPhone({ status: "error" });
    renderPage("/?dial=200");
    expect(await screen.findByText("portal.unregistered")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "portal.dial" })).toBeDisabled();
  });

  it("shows the identity without a name", async () => {
    seed({ me: { dnd: true, number: "105", name: "" } });
    renderPage();
    expect(await screen.findByText("105")).toBeInTheDocument();
    // dnd from the server lights the chip.
    expect(await screen.findByText("portal.dndShort")).toBeInTheDocument();
  });
});

describe("PhonePage idle dialing", () => {
  it("dials from the main button and reports a failure", async () => {
    phone.dial.mockRejectedValueOnce(new Error("no route"));
    renderPage("/?dial=200");
    await userEvent.click(await screen.findByRole("button", { name: "portal.dial" }));
    expect(phone.dial).toHaveBeenCalledWith("200", "sip.example");
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: no route"));
  });

  it("clears the number with the clear action", async () => {
    renderPage("/?dial=200");
    const input = await screen.findByLabelText("portal.enterNumber");
    expect(input).toHaveValue("200");
    await userEvent.click(screen.getByRole("button", { name: "portal.clear" }));
    expect(input).toHaveValue("");
    expect(screen.getByRole("button", { name: "portal.clear" })).toBeDisabled();
  });

  it("deletes the last digit with backspace", async () => {
    renderPage("/?dial=200");
    const input = await screen.findByLabelText("portal.enterNumber");
    await userEvent.click(screen.getByRole("button", { name: "portal.backspace" }));
    expect(input).toHaveValue("20");
  });

  it("accepts typing in the number field without doubling digits", async () => {
    renderPage();
    const input = await screen.findByLabelText("portal.enterNumber");
    await userEvent.type(input, "12");
    expect(input).toHaveValue("12");
    expect(phone.playDtmfTone).not.toHaveBeenCalled();
  });

  it("clears the field with Escape while focused", async () => {
    renderPage("/?dial=555");
    const input = await screen.findByLabelText("portal.enterNumber");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveValue("");
  });

  // Regression: the window shortcut skips inputs, so Enter in the number field did nothing.
  it("dials on Enter from inside the number field", async () => {
    renderPage("/?dial=300");
    const input = await screen.findByLabelText("portal.enterNumber");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(phone.dial).toHaveBeenCalledWith("300", "sip.example");
  });

  it("reports a failed dial on Enter from the number field", async () => {
    phone.dial.mockRejectedValueOnce(new Error("busy"));
    renderPage("/?dial=300");
    fireEvent.keyDown(await screen.findByLabelText("portal.enterNumber"), { key: "Enter" });
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: busy"));
  });

  it("does not dial on Enter from the field while unregistered or empty", async () => {
    setPhone({ status: "connecting" });
    renderPage("/?dial=300");
    const input = await screen.findByLabelText("portal.enterNumber");
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "a" });
    expect(phone.dial).not.toHaveBeenCalled();
  });

  it("ignores Enter in the field with no digits", async () => {
    renderPage();
    fireEvent.keyDown(await screen.findByLabelText("portal.enterNumber"), { key: "Enter" });
    expect(phone.dial).not.toHaveBeenCalled();
  });

  it("ignores keys that are not dial keys", async () => {
    renderPage();
    const input = await screen.findByLabelText("portal.enterNumber");
    fireEvent.keyDown(window, { key: "x" });
    expect(input).toHaveValue("");
  });

  it("keeps only dial characters when a formatted number is pasted or typed", async () => {
    renderPage();
    const input = await screen.findByLabelText("portal.enterNumber");
    fireEvent.change(input, { target: { value: "+90 (532) 111-22 33" } });
    expect(input).toHaveValue("+905321112233");
    fireEvent.change(input, { target: { value: "*72#abc" } });
    expect(input).toHaveValue("*72#");
  });

  it("strips formatting from a number handed over in the address", async () => {
    renderPage(`/?dial=${encodeURIComponent("0 (212) 555-01 02")}`);
    expect(await screen.findByLabelText("portal.enterNumber")).toHaveValue("02125550102");
  });

  it("marks long numbers on the display", async () => {
    renderPage("/?dial=905551234567");
    expect(await screen.findByLabelText("portal.enterNumber")).toHaveClass("is-long");
  });
});

describe("PhonePage call phases", () => {
  it("shows dialing state with the dialed number when no peer is known", async () => {
    setPhone({ callPhase: "dialing", inCall: true, callSeconds: 3 });
    renderPage("/?dial=12345");
    expect(await screen.findByText("portal.dialing…")).toBeInTheDocument();
    expect(screen.getByText("12345")).toBeInTheDocument();
    // DTMF goes to the call instead of the entry.
    await userEvent.click(screen.getByRole("button", { name: "5" }));
    expect(phone.sendDtmf).toHaveBeenCalledWith("5");
  });

  it("swallows a DTMF send failure", async () => {
    phone.sendDtmf.mockRejectedValueOnce(new Error("x"));
    setPhone({ callPhase: "active", inCall: true, peer: "200" });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "1" }));
    expect(phone.sendDtmf).toHaveBeenCalledWith("1");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows a dash when no peer and no digits are known", async () => {
    setPhone({ callPhase: "dialing" });
    renderPage();
    expect(await screen.findByText("—")).toBeInTheDocument();
  });

  it("offers answer and a separate hang-up while ringing", async () => {
    setPhone({ callPhase: "ringing", inCall: true, peer: "905551112233" });
    renderPage();
    expect(await screen.findByText("portal.incoming")).toBeInTheDocument();
    // Long peers show the last two digits in the avatar.
    expect(screen.getByText("33")).toBeInTheDocument();
    const hangups = screen.getAllByRole("button", { name: "portal.hangup" });
    await userEvent.click(hangups[0]!);
    expect(phone.hangup).toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "portal.answer" }));
    expect(phone.answer).toHaveBeenCalled();
  });

  it("shows the ended state with the call time and only DND beside the disabled hang-up", async () => {
    setPhone({ callPhase: "ended", callSeconds: 65, peer: "200" });
    renderPage();
    expect(await screen.findByText(/portal\.ended/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "portal.hangup" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "portal.dnd" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "portal.mute" })).not.toBeInTheDocument();
    // Keypad presses after the call ended neither send DTMF nor append.
    await userEvent.click(screen.getByRole("button", { name: "7" }));
    expect(phone.sendDtmf).not.toHaveBeenCalled();
    expect(phone.playDtmfTone).toHaveBeenCalledWith("7");
  });

  it("shows the active timer, and muted/held icons as pressed", async () => {
    setPhone({ callPhase: "active", inCall: true, callSeconds: 5, peer: "200", muted: true, held: true });
    renderPage();
    expect(await screen.findByRole("button", { name: "portal.mute" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "portal.hold" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "portal.mute" }));
    expect(phone.setMute).toHaveBeenCalledWith(false);
  });

  // Regression: a rejected hold left an unhandled rejection and no feedback.
  it("reports a failed hold and leaves the held state alone", async () => {
    phone.setHold.mockRejectedValueOnce(new Error("hold failed"));
    setPhone({ callPhase: "active", inCall: true, peer: "200" });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.hold" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("hold failed"));
    expect(phoneState.current.setHeld).not.toHaveBeenCalled();
  });

  it("closes the transfer panel with its close button", async () => {
    setPhone({ callPhase: "active", inCall: true, peer: "200" });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.transfer" }));
    expect(screen.getByPlaceholderText("portal.xferPlaceholder")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "portal.xferClose" }));
    expect(screen.queryByPlaceholderText("portal.xferPlaceholder")).not.toBeInTheDocument();
  });

  it("reports failures to complete or cancel a consult", async () => {
    phone.completeConsultTransfer.mockRejectedValueOnce(new Error("complete failed"));
    phone.cancelConsult.mockRejectedValueOnce(new Error("cancel failed"));
    setPhone({ callPhase: "active", inCall: true, peer: "200" });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.transfer" }));
    await userEvent.click(screen.getByRole("button", { name: "portal.xferComplete" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("complete failed"));
    await userEvent.click(screen.getByRole("button", { name: "portal.xferCancelConsult" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("cancel failed"));
    // Panel stays open after both failures.
    expect(screen.getByPlaceholderText("portal.xferPlaceholder")).toBeInTheDocument();
  });

  it("does not dial on Enter during a call", async () => {
    setPhone({ callPhase: "active", inCall: true, peer: "200" });
    renderPage("/?dial=200");
    await screen.findByRole("button", { name: "portal.mute" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(phone.dial).not.toHaveBeenCalled();
  });
});

describe("PhonePage recents", () => {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();

  it("groups by peer, marks direction, counts repeats and dates older calls", async () => {
    seed({
      calls: [
        { id: "1", caller: "101", callee: "200", startedAt: iso(now), direction: "internal", disposition: "ANSWERED" },
        { id: "2", caller: "101", callee: "200", startedAt: iso(now - 1000), direction: "internal", disposition: "ANSWERED" },
        { id: "3", caller: "300", callee: "101", startedAt: iso(now - 86_400_000), direction: "inbound", disposition: "NO ANSWER" },
        { id: "4", caller: "400", callee: "101", startedAt: iso(now - 5 * 86_400_000), direction: "inbound", disposition: "ANSWERED" },
        { id: "5", caller: "500", callee: "101", startedAt: iso(now - 6 * 86_400_000), direction: "inbound", disposition: null },
        { id: "6", caller: null, callee: null, startedAt: iso(now), direction: "inbound" },
      ],
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.recents" }));
    const list = await screen.findByRole("list", { name: "portal.recents" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("200 (2)");
    expect(items[1]).toHaveClass("is-missed");
    expect(items[1]).toHaveTextContent("portal.yesterday");
    expect(items[2]).not.toHaveClass("is-missed");
    expect(items[3]).not.toHaveClass("is-missed");
  });

  it("treats an outbound call without a caller as outgoing, never missed", async () => {
    seed({
      calls: [{ id: "1", caller: null, callee: "555", startedAt: iso(now), direction: "outbound", disposition: "NO ANSWER" }],
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.recents" }));
    const item = await screen.findByRole("listitem");
    expect(item).toHaveTextContent("555");
    expect(item).not.toHaveClass("is-missed");
    expect(item.querySelector(".lucide-phone-outgoing")).not.toBeNull();
  });

  it("disables recents while unregistered and shows an empty list", async () => {
    setPhone({ status: "connecting" });
    seed({
      calls: [{ id: "1", caller: "300", callee: "101", startedAt: iso(now), direction: "inbound", disposition: "ANSWERED" }],
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.recents" }));
    const item = await screen.findByRole("listitem");
    expect(item).toBeDisabled();
  });

  it("shows the empty recents message", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.recents" }));
    expect(await screen.findByText("portal.noRecents")).toBeInTheDocument();
  });

  it("caps the missed badge at 9+", async () => {
    const calls = Array.from({ length: 12 }, (_, i) => ({
      id: `m${i}`,
      caller: `3${i}0`,
      callee: "101",
      startedAt: iso(now - i * 1000),
      direction: "inbound",
      disposition: "NO ANSWER",
    }));
    seed({ calls });
    renderPage();
    expect(await screen.findByText("9+")).toBeInTheDocument();
  });

  it("does not badge missed calls older than the last opened time", async () => {
    localStorage.setItem("monosip.recentsSeenAt", String(now + 10_000));
    seed({
      calls: [{ id: "1", caller: "300", callee: "101", startedAt: iso(now), direction: "inbound", disposition: "NO ANSWER" }],
    });
    renderPage();
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/me/calls"));
    await screen.findByText("101");
    expect(screen.getByRole("button", { name: "portal.recents" })).not.toHaveTextContent("1");
  });

  it("survives blocked storage when reading and saving the seen time", async () => {
    const getItem = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      seed({
        calls: [{ id: "1", caller: "300", callee: "101", startedAt: iso(now), direction: "inbound", disposition: "BUSY" }],
      });
      renderPage();
      const tab = await screen.findByRole("button", { name: "portal.recents" });
      await waitFor(() => expect(tab).toHaveTextContent("1"));
      await userEvent.click(tab);
      expect(await screen.findByRole("list", { name: "portal.recents" })).toBeInTheDocument();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it("reports a failed dial from recents", async () => {
    phone.dial.mockRejectedValueOnce(new Error("nope"));
    seed({
      calls: [{ id: "1", caller: "300", callee: "101", startedAt: iso(now), direction: "inbound", disposition: "ANSWERED" }],
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "portal.recents" }));
    await userEvent.click(await screen.findByRole("listitem"));
    expect(phone.dial).toHaveBeenCalledWith("300", "sip.example");
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: nope"));
    // Dialing returns to the keypad with the number shown.
    expect(screen.getByLabelText("portal.enterNumber")).toHaveValue("300");
  });
});
