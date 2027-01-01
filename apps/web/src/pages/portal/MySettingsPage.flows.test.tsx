import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Portal settings flows: password (+ softphone re-register), forwarding,
 * voicemail greeting, audio devices, language/theme/logout.
 */

const { navigate, phoneCtx, setLocale } = vi.hoisted(() => ({
  navigate: vi.fn(),
  phoneCtx: { current: null as null | Record<string, unknown> },
  setLocale: vi.fn(),
}));

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => navigate };
});
vi.mock("../../lib/phone-context", () => ({ usePhoneOptional: () => phoneCtx.current }));
vi.mock("../../i18n", () => ({
  setAppLocale: (...a: unknown[]) => setLocale(...a),
  // Stands in for a translation, so a test can tell translated copy from raw text.
  tr: (text: string, vars?: Record<string, string>) =>
    text === "Current password is incorrect"
      ? "tr:wrong-current"
      : text === "Forward target extension does not exist"
        ? "tr:no-such-extension"
        : text.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => vars?.[name] ?? ""),
}));

const get = vi.fn();
const put = vi.fn();
const patch = vi.fn();
const post = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    put: (...a: unknown[]) => put(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));
const { lang } = vi.hoisted(() => ({ lang: { current: "en" as string | undefined } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: lang.current === undefined ? undefined : { language: lang.current },
  }),
}));
vi.mock("sonner", () => ({
  toast: { error: (...a: unknown[]) => toastError(...a), success: (...a: unknown[]) => toastSuccess(...a) },
}));

import { MySettingsPage } from "./MySettingsPage";
import { useStore } from "../../store";

const DEVICE_KEY = "monosip.audioDevices";
const stopTrack = vi.fn();

function device(kind: string, deviceId: string, label = "") {
  return { kind, deviceId, label, groupId: "", toJSON: () => ({}) } as MediaDeviceInfo;
}

function stubMedia(opts: { fail?: boolean; devices?: MediaDeviceInfo[] } = {}) {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        if (opts.fail) throw new Error("NotAllowedError");
        return { getTracks: () => [{ stop: stopTrack }] };
      }),
      enumerateDevices: vi.fn(async () => opts.devices ?? []),
    },
  });
}

type Me = {
  dnd: boolean;
  mobileForwardAllowed?: boolean;
  voicemailGreeting?: string;
  voicemailGreetingVoice?: string;
  voicemailGreetingLang?: string;
};

function seed(opts: { me?: Me; forwarding?: unknown[]; creds?: unknown } = {}) {
  get.mockImplementation(async (path: string) => {
    if (path === "/api/v1/me") return opts.me ?? { dnd: false };
    if (path === "/api/v1/me/forwarding") return opts.forwarding ?? [];
    if (path === "/api/v1/me/sip-credentials") {
      if (opts.creds instanceof Error) throw opts.creds;
      return opts.creds ?? { extension: "101", password: "pw", domain: "d", displayName: "A" };
    }
    return {};
  });
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MySettingsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function card(title: string) {
  return screen.getByRole("heading", { name: title }).closest("section") as HTMLElement;
}

async function choose(combobox: HTMLElement, name: string) {
  await userEvent.click(combobox);
  await userEvent.click(await screen.findByRole("option", { name }));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  lang.current = "en";
  phoneCtx.current = null;
  useStore.setState({ theme: "dark", actor: { type: "extension", id: "e1", number: "101", name: "A" } });
  stubMedia();
  seed();
  put.mockResolvedValue({});
  patch.mockResolvedValue({});
  post.mockResolvedValue({});
});

describe("MySettingsPage password", () => {
  it("keeps save disabled under 8 characters", async () => {
    renderPage();
    const pw = within(card("auth.password")).getByLabelText("New password");
    await userEvent.type(pw, "1234567");
    expect(within(card("auth.password")).getByRole("button", { name: "common.save" })).toBeDisabled();
  });

  it("saves the password, clears it, and re-registers the idle softphone", async () => {
    const connect = vi.fn(async () => {});
    phoneCtx.current = { phone: { connect, loadPreferredDevices: vi.fn() }, inCall: false };
    renderPage();
    const box = card("auth.password");
    await userEvent.type(within(box).getByLabelText("Current password"), "oldsecret1");
    await userEvent.type(within(box).getByLabelText("New password"), "newsecret1");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/me/password", { currentPassword: "oldsecret1", password: "newsecret1" }));
    await waitFor(() => expect(connect).toHaveBeenCalledWith(expect.objectContaining({ extension: "101" })));
    expect(toastSuccess).toHaveBeenCalledWith("Password changed");
    expect(within(box).getByLabelText("New password")).toHaveValue("");
    expect(within(box).getByLabelText("Current password")).toHaveValue("");
  });

  it("asks for the current password: save stays disabled until it is given", async () => {
    renderPage();
    const box = card("auth.password");
    const save = within(box).getByRole("button", { name: "common.save" });
    await userEvent.type(within(box).getByLabelText("New password"), "newsecret1");
    expect(save).toBeDisabled();
    await userEvent.type(within(box).getByLabelText("Current password"), "o");
    expect(save).toBeEnabled();
  });

  it("shows a wrong current password in the user's language and keeps both fields", async () => {
    patch.mockRejectedValue(new Error("Current password is incorrect"));
    renderPage();
    const box = card("auth.password");
    await userEvent.type(within(box).getByLabelText("Current password"), "guess");
    await userEvent.type(within(box).getByLabelText("New password"), "newsecret1");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("tr:wrong-current"));
    expect(within(box).getByLabelText("Current password")).toHaveValue("guess");
    expect(within(box).getByLabelText("New password")).toHaveValue("newsecret1");
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("does not re-register during a call", async () => {
    const connect = vi.fn(async () => {});
    phoneCtx.current = { phone: { connect, loadPreferredDevices: vi.fn() }, inCall: true };
    renderPage();
    const box = card("auth.password");
    await userEvent.type(within(box).getByLabelText("Current password"), "oldsecret1");
    await userEvent.type(within(box).getByLabelText("New password"), "newsecret1");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Password changed"));
    expect(get).not.toHaveBeenCalledWith("/api/v1/me/sip-credentials");
    expect(connect).not.toHaveBeenCalled();
  });

  it("toasts a failed credentials fetch after the password change", async () => {
    seed({ creds: new Error("no creds") });
    phoneCtx.current = { phone: { connect: vi.fn(), loadPreferredDevices: vi.fn() }, inCall: false };
    renderPage();
    const box = card("auth.password");
    await userEvent.type(within(box).getByLabelText("Current password"), "oldsecret1");
    await userEvent.type(within(box).getByLabelText("New password"), "newsecret1");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("no creds"));
  });

  it("toasts a rejected password and keeps the value", async () => {
    patch.mockRejectedValue(new Error("too weak"));
    renderPage();
    const box = card("auth.password");
    await userEvent.type(within(box).getByLabelText("Current password"), "oldsecret1");
    await userEvent.type(within(box).getByLabelText("New password"), "newsecret1");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("too weak"));
    expect(within(box).getByLabelText("New password")).toHaveValue("newsecret1");
  });
});

describe("MySettingsPage forwarding", () => {
  it("merges saved rules into the defaults and saves the edited set", async () => {
    seed({
      forwarding: [
        { id: "f1", condition: "busy", ringSeconds: 5, destType: "extension", destId: "205" },
        { id: "f9", condition: "unknown", ringSeconds: 1, destType: "hangup", destId: null },
      ],
    });
    renderPage();
    const box = card("Call forwarding");
    expect(await within(box).findByDisplayValue("205")).toBeInTheDocument();
    // No-answer ring time can be edited.
    const ring = within(box).getByLabelText("Ring seconds");
    await userEvent.clear(ring);
    await userEvent.type(ring, "30");
    await userEvent.click(within(box).getByRole("button", { name: "Save forwarding" }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put).toHaveBeenCalledWith("/api/v1/me/forwarding", [
      { condition: "noanswer", ringSeconds: 30, destType: "voicemail", destId: null },
      { condition: "busy", ringSeconds: 5, destType: "extension", destId: "205" },
      { condition: "chanunavail", ringSeconds: 5, destType: "voicemail", destId: null },
    ]);
    expect(toastSuccess).toHaveBeenCalledWith("Forwarding saved");
  });

  it("offers mobile forwarding only when allowed and sends the number", async () => {
    seed({ me: { dnd: false, mobileForwardAllowed: true } });
    renderPage();
    const box = card("Call forwarding");
    const selects = within(box).getAllByRole("combobox");
    await choose(selects[2]!, "Mobile / external");
    const input = await within(box).findByLabelText("Mobile number");
    await userEvent.type(input, "05551234567");
    // Switching to hangup clears the number.
    await choose(selects[1]!, "Hangup");
    await userEvent.click(within(box).getByRole("button", { name: "Save forwarding" }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const rows = put.mock.calls[0]![1] as Array<Record<string, unknown>>;
    expect(rows[1]).toMatchObject({ condition: "busy", destType: "hangup", destId: null });
    expect(rows[2]).toMatchObject({ condition: "chanunavail", destType: "external", destId: "05551234567" });
  });

  it("hides the mobile option when not allowed", async () => {
    renderPage();
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/me"));
    await userEvent.click(within(card("Call forwarding")).getAllByRole("combobox")[0]!);
    expect(await screen.findByRole("option", { name: "Extension" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Mobile / external" })).not.toBeInTheDocument();
  });

  it("refuses an empty or non-numeric extension target, naming the rule, and sends nothing", async () => {
    renderPage();
    const box = card("Call forwarding");
    await choose(within(box).getAllByRole("combobox")[0]!, "Extension");
    const save = within(box).getByRole("button", { name: "Save forwarding" });
    await userEvent.click(save);
    expect(toastError).toHaveBeenLastCalledWith("No answer: enter an extension number (2 to 6 digits)");
    await userEvent.type(within(box).getByLabelText("Extension number"), "abc!!");
    await userEvent.click(save);
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(put).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("refuses an external target that is not a phone number, naming the rule", async () => {
    seed({ me: { dnd: false, mobileForwardAllowed: true } });
    renderPage();
    const box = card("Call forwarding");
    const selects = within(box).getAllByRole("combobox");
    await choose(selects[1]!, "Mobile / external");
    await userEvent.type(await within(box).findByLabelText("Mobile number"), "abc!!");
    await userEvent.click(within(box).getByRole("button", { name: "Save forwarding" }));
    expect(toastError).toHaveBeenCalledWith("Busy: enter a phone number (digits only, at least 3)");
    expect(put).not.toHaveBeenCalled();
  });

  it("sends a pasted phone number without its spaces, dashes and brackets", async () => {
    seed({ me: { dnd: false, mobileForwardAllowed: true } });
    renderPage();
    const box = card("Call forwarding");
    await choose(within(box).getAllByRole("combobox")[2]!, "Mobile / external");
    const input = await within(box).findByLabelText("Mobile number");
    await userEvent.click(input);
    await userEvent.paste("+90 (532) 111-22 33");
    await userEvent.click(within(box).getByRole("button", { name: "Save forwarding" }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect((put.mock.calls[0]![1] as Array<Record<string, unknown>>)[2]).toMatchObject({
      condition: "chanunavail",
      destType: "external",
      destId: "+905321112233",
    });
  });

  it("refuses a ring time outside 5 to 120 seconds", async () => {
    renderPage();
    const box = card("Call forwarding");
    const ring = within(box).getByLabelText("Ring seconds");
    const save = within(box).getByRole("button", { name: "Save forwarding" });
    for (const bad of ["2", "500", "7.5"]) {
      await userEvent.clear(ring);
      await userEvent.type(ring, bad);
      await userEvent.click(save);
      expect(toastError).toHaveBeenLastCalledWith("No answer: ring seconds must be between 5 and 120");
    }
    expect(toastError).toHaveBeenCalledTimes(3);
    expect(put).not.toHaveBeenCalled();
  });

  it("keeps a target the administrator stored by id and leaves other rules' hidden ring time alone", async () => {
    const id = "0b9f6c1e-2a4d-4c8b-9e1f-3d5a7b9c1e2f";
    seed({
      forwarding: [
        { id: "f1", condition: "busy", ringSeconds: 1, destType: "extension", destId: id },
        { id: "f2", condition: "chanunavail", ringSeconds: 5, destType: "voicemail", destId: "  " },
      ],
    });
    renderPage();
    const box = card("Call forwarding");
    expect(await within(box).findByDisplayValue(id)).toBeInTheDocument();
    await userEvent.click(within(box).getByRole("button", { name: "Save forwarding" }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const rows = put.mock.calls[0]![1] as Array<Record<string, unknown>>;
    expect(rows[1]).toMatchObject({ condition: "busy", destType: "extension", destId: id });
    expect(rows[2]).toMatchObject({ condition: "chanunavail", destId: null });
  });

  it("shows the server's refusal as an error, in the user's language when it is a known one", async () => {
    put.mockRejectedValue(new Error("Forward target extension does not exist"));
    renderPage();
    const box = card("Call forwarding");
    await choose(within(box).getAllByRole("combobox")[0]!, "Extension");
    await userEvent.type(within(box).getByLabelText("Extension number"), "799999");
    await userEvent.click(within(box).getByRole("button", { name: "Save forwarding" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("tr:no-such-extension"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("toasts a failed forwarding save", async () => {
    put.mockRejectedValue(new Error("bad dest"));
    renderPage();
    await userEvent.click(within(card("Call forwarding")).getByRole("button", { name: "Save forwarding" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("bad dest"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("cannot start a second forwarding save while one is in flight", async () => {
    let release!: (v: unknown) => void;
    put.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    renderPage();
    const save = within(card("Call forwarding")).getByRole("button", { name: "Save forwarding" });
    await userEvent.click(save);
    await waitFor(() => expect(save).toBeDisabled());
    await userEvent.click(save);
    expect(put).toHaveBeenCalledTimes(1);
    await act(async () => release({}));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Forwarding saved"));
  });
});

describe("MySettingsPage voicemail greeting", () => {
  it("loads the saved greeting and saves edits", async () => {
    seed({
      me: { dnd: false, voicemailGreeting: "Hello", voicemailGreetingVoice: "male", voicemailGreetingLang: "en" },
    });
    renderPage();
    const box = card("portal.voicemailGreeting");
    const text = await within(box).findByDisplayValue("Hello");
    await userEvent.type(text, " there");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("/api/v1/me/voicemail-greeting", {
        text: "Hello there",
        voice: "male",
        language: "en",
      }),
    );
    expect(toastSuccess).toHaveBeenCalledWith("portal.greetingSaved");
  });

  it("defaults to the female voice in Turkish", async () => {
    seed({ me: { dnd: false } });
    renderPage();
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/v1/me"));
    const box = card("portal.voicemailGreeting");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("/api/v1/me/voicemail-greeting", { text: "", voice: "female", language: "tr" }),
    );
  });

  it("forces Turkish for the Ema voice even if English is picked", async () => {
    seed({ me: { dnd: false, voicemailGreetingLang: "en" } });
    renderPage();
    const box = card("portal.voicemailGreeting");
    await waitFor(() => expect(within(box).getByRole("radio", { name: "English" })).toBeChecked());
    await choose(within(box).getByRole("combobox"), "portal.voiceEma");
    expect(within(box).getByRole("radio", { name: "Türkçe" })).toBeChecked();
    // Segmented (components/ui.tsx) does not honour option.disabled, so English stays
    // clickable; the save still forces Turkish for this voice.
    await userEvent.click(within(box).getByRole("radio", { name: "English" }));
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("/api/v1/me/voicemail-greeting", {
        text: "",
        voice: "ema-lightning",
        language: "tr",
      }),
    );
  });

  it("switches greeting language between voices that support both", async () => {
    renderPage();
    const box = card("portal.voicemailGreeting");
    await userEvent.click(within(box).getByRole("radio", { name: "English" }));
    await choose(within(box).getByRole("combobox"), "portal.voiceMale");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith("/api/v1/me/voicemail-greeting", { text: "", voice: "male", language: "en" }),
    );
  });

  it("says the greeting is being generated while the save runs, and cannot be sent twice", async () => {
    let release!: (v: unknown) => void;
    put.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    renderPage();
    const box = card("portal.voicemailGreeting");
    expect(within(box).queryByRole("status")).not.toBeInTheDocument();
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    expect(await within(box).findByRole("status")).toHaveTextContent("portal.greetingGenerating");
    const busy = within(box).getByRole("button", { name: "portal.greetingSaving" });
    expect(busy).toBeDisabled();
    await userEvent.click(busy);
    expect(put).toHaveBeenCalledTimes(1);
    await act(async () => release({}));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("portal.greetingSaved"));
    expect(within(box).queryByRole("status")).not.toBeInTheDocument();
    expect(within(box).getByRole("button", { name: "common.save" })).toBeEnabled();
  });

  it("toasts a failed greeting save", async () => {
    put.mockRejectedValue(new Error("tts down"));
    renderPage();
    await userEvent.click(within(card("portal.voicemailGreeting")).getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("tts down"));
  });
});

describe("MySettingsPage audio devices", () => {
  const devices = [
    device("audioinput", "mic-1", "Desk mic"),
    device("audioinput", "mic-2abcdefgh"),
    device("audiooutput", "spk-1", "Speakers"),
    device("videoinput", "cam-1", "Cam"),
  ];

  // Regression: the permission probe stream was never stopped, leaving the mic open.
  it("releases the permission probe stream after listing devices", async () => {
    stubMedia({ devices });
    renderPage();
    await waitFor(() => expect(stopTrack).toHaveBeenCalled());
  });

  it("lists inputs and outputs, falling back to a short id for unlabeled devices", async () => {
    stubMedia({ devices });
    renderPage();
    const box = card("portal.audioDevices");
    await waitFor(() => expect(navigator.mediaDevices.enumerateDevices).toHaveBeenCalled());
    const [mic, speaker] = within(box).getAllByRole("combobox");
    await userEvent.click(mic!);
    expect(await screen.findByRole("option", { name: "Desk mic" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "mic-2abc" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Cam" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "Desk mic" }));
    await choose(speaker!, "Speakers");
    await choose(within(box).getAllByRole("combobox")[2]!, "Speakers");
    const loadPreferredDevices = vi.fn(async () => {});
    phoneCtx.current = { phone: { loadPreferredDevices }, inCall: false };
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    expect(JSON.parse(localStorage.getItem(DEVICE_KEY)!)).toEqual({ mic: "mic-1", speaker: "spk-1", ring: "spk-1" });
    expect(toastSuccess).toHaveBeenCalledWith("portal.devicesSaved");
  });

  it("saves picked devices, shows unlabeled outputs by short id, and reloads the live phone", async () => {
    const loadPreferredDevices = vi.fn(async () => {});
    phoneCtx.current = { phone: { loadPreferredDevices }, inCall: false };
    stubMedia({ devices: [...devices, device("audiooutput", "spk-2zyxwvut")] });
    renderPage();
    const box = card("portal.audioDevices");
    await waitFor(() => expect(navigator.mediaDevices.enumerateDevices).toHaveBeenCalled());
    const [mic, speaker, ring] = within(box).getAllByRole("combobox");
    await choose(mic!, "mic-2abc");
    await choose(speaker!, "spk-2zyx");
    await choose(ring!, "Speakers");
    await userEvent.click(within(box).getByRole("button", { name: "common.save" }));
    expect(JSON.parse(localStorage.getItem(DEVICE_KEY)!)).toEqual({
      mic: "mic-2abcdefgh",
      speaker: "spk-2zyxwvut",
      ring: "spk-1",
    });
    expect(loadPreferredDevices).toHaveBeenCalledTimes(1);
  });

  it("restores saved devices that still exist without rewriting storage", async () => {
    localStorage.setItem(DEVICE_KEY, JSON.stringify({ mic: "mic-1", speaker: "spk-1", ring: "spk-1" }));
    stubMedia({ devices });
    const setItem = vi.spyOn(localStorage, "setItem");
    try {
      renderPage();
      const box = card("portal.audioDevices");
      await waitFor(() => expect(within(box).getAllByRole("combobox")[0]).toHaveTextContent("Desk mic"));
      expect(within(box).getAllByRole("combobox")[1]).toHaveTextContent("Speakers");
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
  });

  it("drops saved devices that disappeared and rewrites storage", async () => {
    localStorage.setItem(DEVICE_KEY, JSON.stringify({ mic: "gone", speaker: "gone", ring: "gone" }));
    stubMedia({ devices });
    renderPage();
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(DEVICE_KEY)!)).toEqual({ mic: "", speaker: "", ring: "" }),
    );
  });

  it("ignores corrupt saved devices", async () => {
    localStorage.setItem(DEVICE_KEY, "{not json");
    stubMedia({ devices });
    renderPage();
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(DEVICE_KEY)!)).toEqual({ mic: "", speaker: "", ring: "" }),
    );
  });

  it("asks for mic permission when access is denied, and saves defaults without a phone", async () => {
    stubMedia({ fail: true });
    renderPage();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("portal.micPermission"));
    await userEvent.click(within(card("portal.audioDevices")).getByRole("button", { name: "common.save" }));
    expect(JSON.parse(localStorage.getItem(DEVICE_KEY)!)).toEqual({ mic: "", speaker: "", ring: "" });
  });
});

describe("MySettingsPage language, theme, logout", () => {
  it("switches language both ways", async () => {
    renderPage();
    const box = card("common.language");
    await userEvent.click(within(box).getByRole("button", { name: "Türkçe" }));
    expect(setLocale).toHaveBeenCalledWith("tr");
    await userEvent.click(within(box).getByRole("button", { name: "English" }));
    expect(setLocale).toHaveBeenCalledWith("en");
  });

  it("defaults to English when i18n is not ready", async () => {
    lang.current = undefined;
    renderPage();
    expect(within(card("common.language")).getByRole("button", { name: "English" })).toBeInTheDocument();
  });

  it("toggles the theme", async () => {
    renderPage();
    const btn = within(card("portal.darkMode")).getByRole("button");
    expect(btn).toHaveTextContent("common.enabled");
    await userEvent.click(btn);
    expect(useStore.getState().theme).toBe("light");
    expect(btn).toHaveTextContent("common.disabled");
    await userEvent.click(btn);
    expect(useStore.getState().theme).toBe("dark");
  });

  it("logs out, clearing the actor even if the server call fails", async () => {
    post.mockRejectedValue(new Error("offline"));
    renderPage();
    await userEvent.click(within(card("common.logout")).getByRole("button", { name: "common.logout" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login", { replace: true }));
    expect(post).toHaveBeenCalledWith("/api/v1/auth/logout");
    expect(useStore.getState().actor).toBeNull();
  });
});
