import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickOption, renderPage, ue } from "./admin-flows.test-utils";
import { invokeClick } from "./admin-cov.test-utils";

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastMessage = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: vi.fn(),
    delete: (...a: unknown[]) => apiDelete(...a),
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
    message: (...a: unknown[]) => toastMessage(...a),
  },
}));

import { SettingsPage } from "./SettingsPage";
import { fmtDateTime } from "../../lib/datetime";

vi.setConfig({ testTimeout: 30_000 });

let settings: Record<string, unknown>;
let ssl: Record<string, unknown>;
let time: Record<string, unknown> | null;
let bans: { bans: Array<Record<string, unknown>>; memoryBans: Array<Record<string, unknown>> };
let audit: Array<Record<string, unknown>>;
let totpEnabled: boolean;
let prompts: Array<Record<string, unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  settings = { companyName: "Acme" };
  ssl = { hostname: null, autoSsl: false, status: "none", expiresAt: null, lastCheckAt: null, lastError: null, daysRemaining: null };
  time = null;
  bans = { bans: [], memoryBans: [] };
  audit = [];
  totpEnabled = false;
  prompts = [];
  apiGet.mockImplementation(async (path: string) => {
    switch (path) {
      case "/api/v1/admin/settings":
        return settings;
      case "/api/v1/admin/audit-log":
        return audit;
      case "/api/v1/auth/me":
        return { actor: { email: "admin@example.com" } };
      case "/api/v1/admin/auth/totp/status":
        return { enabled: totpEnabled };
      case "/api/v1/admin/moh":
        return [{ id: "m1", name: "jazz" }];
      case "/api/v1/admin/prompts":
        return prompts;
      case "/api/v1/admin/security/bans":
        return bans;
      case "/api/v1/admin/security/status":
        return { clientIp: "203.0.113.9", fail2banHint: "fail2ban active" };
      case "/api/v1/admin/ssl/status":
        return ssl;
      case "/api/v1/admin/network/external-ip":
        return { ip: "198.51.100.7", source: "stun", stunServers: [], stunEnabled: true };
      case "/api/v1/admin/time":
        if (!time) throw new Error("no time");
        return time;
      default:
        throw new Error(`unexpected GET ${path}`);
    }
  });
  apiPatch.mockResolvedValue({});
  apiPost.mockResolvedValue({ ok: true });
  apiDelete.mockResolvedValue({});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const set = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const count = (path: string) => apiGet.mock.calls.filter((c) => c[0] === path).length;

async function ready() {
  renderPage(<SettingsPage />);
  await waitFor(() => expect(screen.getByLabelText("settings.company")).toHaveValue("Acme"));
}

describe("SettingsPage general settings", () => {
  it("round-trips every stored field into the save payload", async () => {
    settings = {
      companyName: "Acme",
      defaultLocale: "tr",
      recordingRetentionMonths: 6,
      kvkkAnnouncementEnabled: false,
      kvkkPromptId: "p1",
      ttsVoice: "male",
      ttsVoiceApplyAll: false,
      ttsCacheRetentionDays: 30,
      holdMusicClass: "jazz",
      allowedCountries: ["TR", "DE"],
      blockedCountries: ["IR"],
      dailySpendLimitMinutes: 50,
      monthlySpendLimitMinutes: 900,
      smtpHost: "smtp.test",
      smtpPort: 465,
      smtpUser: "u",
      smtpPassword: "p",
      smtpTo: "ops@test",
      emailFrom: "pbx@test",
      recordingArchivePath: "/nas",
      recordingArchiveSftp: "sftp://h/r",
      adminIpAllowlist: ["10.0.0.0/8"],
      portalIpAllowlist: ["1.1.1.1"],
      sipIpAllowlist: ["2.2.2.2"],
      sipIpDenylist: ["3.3.3.3"],
      securityLoginMaxRetry: 5,
      securityLoginBanMinutes: 60,
      blockAnonymousInbound: false,
      maxOutboundPerHour: 10,
      hostname: " pbx.test ",
      timezone: "UTC",
      ntpEnabled: false,
      ntpServers: ["ntp.test"],
      stunEnabled: false,
      stunServers: ["stun.test:3478"],
      autoSsl: true,
      sslEmail: " ssl@test ",
    };
    prompts = [{ id: "p1", name: "KVKK notice" }];
    await ready();
    // SMTP host + recipient set: the incomplete warning is gone.
    expect(screen.getByText("Reports will be emailed when the nightly job runs.")).toBeInTheDocument();
    await ue().click(screen.getAllByRole("button", { name: "common.save" })[0]!);
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/settings", {
      companyName: "Acme",
      defaultLocale: "tr",
      recordingRetentionMonths: 6,
      kvkkAnnouncementEnabled: false,
      kvkkPromptId: "p1",
      ttsVoice: "male",
      ttsVoiceApplyAll: false,
      ttsCacheRetentionDays: 30,
      holdMusicClass: "jazz",
      allowedCountries: ["TR", "DE"],
      blockedCountries: ["IR"],
      dailySpendLimitMinutes: 50,
      monthlySpendLimitMinutes: 900,
      smtpHost: "smtp.test",
      smtpPort: 465,
      smtpUser: "u",
      smtpPassword: "p",
      smtpTo: "ops@test",
      emailFrom: "pbx@test",
      recordingArchivePath: "/nas",
      recordingArchiveSftp: "sftp://h/r",
      adminIpAllowlist: ["10.0.0.0/8"],
      portalIpAllowlist: ["1.1.1.1"],
      sipIpAllowlist: ["2.2.2.2"],
      sipIpDenylist: ["3.3.3.3"],
      securityLoginMaxRetry: 5,
      securityLoginBanMinutes: 60,
      blockAnonymousInbound: false,
      maxOutboundPerHour: 10,
      hostname: "pbx.test",
      timezone: "UTC",
      ntpEnabled: false,
      ntpServers: ["ntp.test"],
      stunEnabled: false,
      stunServers: ["stun.test:3478"],
      autoSsl: true,
      sslEmail: "ssl@test",
    });
    expect(toastSuccess).toHaveBeenCalledWith("Saved");
    await waitFor(() => expect(count("/api/v1/admin/settings")).toBe(2));
  });

  it("maps the retired kokoro voice to female and edits the form fields", async () => {
    settings = { companyName: "Acme", ttsVoice: "kokoro" };
    await ready();
    expect(screen.getByRole("combobox", { name: "IVR TTS model" })).toHaveTextContent("Female");
    set(screen.getByLabelText("settings.company"), "Beta");
    await pickOption(screen.getByRole("combobox", { name: "settings.queueLanguage" }), "Türkçe");
    set(screen.getByLabelText("settings.retention"), "24");
    await pickOption(screen.getByRole("combobox", { name: "Hold music" }), "jazz");
    await pickOption(screen.getByRole("combobox", { name: "IVR TTS model" }), "EMA (TR) — Turkish offline");
    const ttsDays = screen.getByLabelText("TTS cache retention (days)");
    set(ttsDays, "500");
    expect(ttsDays).toHaveValue(90);
    set(ttsDays, "0");
    // 0 is falsy → falls back to 7.
    expect(ttsDays).toHaveValue(7);
    set(ttsDays, "-3");
    expect(ttsDays).toHaveValue(1);
    set(screen.getByLabelText("Allowed countries (ISO, comma — e.g. TR,DE or ALL)"), " tr , ,de");
    set(screen.getByLabelText("Blocked countries (ISO, comma — e.g. IR,SY)"), "SY");
    set(screen.getByLabelText("Daily limit (min)"), "5");
    set(screen.getByLabelText("Monthly limit (min)"), "6");
    set(screen.getByLabelText("Max outbound calls / hour / extension"), "7");
    set(screen.getByLabelText("Recording archive path (local/NAS mount)"), "/a");
    set(screen.getByLabelText("settings.hostname"), "  ");
    const user = ue();
    await user.click(screen.getByRole("checkbox", { name: "KVKK announcement" }));
    await user.click(screen.getByRole("checkbox", { name: "Use this model for greetings left on system default" }));
    await user.click(screen.getByRole("checkbox", { name: "Block anonymous inbound" }));
    await pickOption(screen.getByRole("combobox", { name: "settings.timezone" }), "Europe/Berlin");
    await user.click(screen.getAllByRole("button", { name: "common.save" })[0]!);
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({
      companyName: "Beta",
      defaultLocale: "tr",
      recordingRetentionMonths: 24,
      kvkkAnnouncementEnabled: false,
      kvkkPromptId: null,
      ttsVoice: "ema-lightning",
      ttsVoiceApplyAll: false,
      ttsCacheRetentionDays: 1,
      holdMusicClass: "jazz",
      allowedCountries: ["tr", "de"],
      blockedCountries: ["SY"],
      dailySpendLimitMinutes: 5,
      monthlySpendLimitMinutes: 6,
      blockAnonymousInbound: false,
      maxOutboundPerHour: 7,
      recordingArchivePath: "/a",
      hostname: null,
      timezone: "Europe/Berlin",
      smtpHost: null,
      smtpPort: 587,
      sslEmail: null,
      ntpServers: ["pool.ntp.org", "time.google.com", "time.cloudflare.com"],
    });
  });

  it("switches the locale back to English", async () => {
    settings = { companyName: "Acme", defaultLocale: "tr" };
    await ready();
    await pickOption(screen.getByRole("combobox", { name: "settings.queueLanguage" }), "English");
    await ue().click(screen.getAllByRole("button", { name: "common.save" })[0]!);
    await waitFor(() => expect(apiPatch.mock.calls[0]![1]).toMatchObject({ defaultLocale: "en" }));
  });

  it("toasts the error when saving settings fails", async () => {
    apiPatch.mockRejectedValue(new Error("Invalid hostname"));
    await ready();
    await ue().click(screen.getAllByRole("button", { name: "common.save" })[0]!);
    // Regression: the save mutation had no error handler.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Invalid hostname"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("saves from the security and SMTP sections too", async () => {
    await ready();
    set(screen.getByLabelText("SMTP server"), "smtp.x");
    set(screen.getByLabelText("Port"), "0");
    set(screen.getByLabelText("User name"), "me");
    set(screen.getByLabelText("Password"), "pw");
    set(screen.getByLabelText("Report recipient"), "to@x");
    set(screen.getByLabelText("Sender address"), "from@x");
    expect(screen.getByText("Reports will be emailed when the nightly job runs.")).toBeInTheDocument();
    set(screen.getByLabelText("Admin IP allowlist (comma/CIDR, empty=all — applies to all admin API)"), "1.1.1.1,\n2.2.2.0/24");
    set(screen.getByLabelText("Portal IP allowlist (empty=open for remote softphones)"), "3.3.3.3");
    set(screen.getByLabelText("SIP IP allowlist (empty=open; when set, only these + LOCAL_NETS + trunks may REGISTER)"), "4.4.4.4");
    set(screen.getByLabelText("SIP IP denylist"), "5.5.5.5");
    set(screen.getByLabelText("Login max retries"), "4");
    set(screen.getByLabelText("Login ban (minutes)"), "30");
    const user = ue();
    await user.click(screen.getByRole("button", { name: "Save security settings" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({
      smtpHost: "smtp.x",
      smtpPort: null,
      smtpUser: "me",
      smtpPassword: "pw",
      smtpTo: "to@x",
      emailFrom: "from@x",
      adminIpAllowlist: ["1.1.1.1", "2.2.2.0/24"],
      portalIpAllowlist: ["3.3.3.3"],
      sipIpAllowlist: ["4.4.4.4"],
      sipIpDenylist: ["5.5.5.5"],
      securityLoginMaxRetry: 4,
      securityLoginBanMinutes: 30,
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save security settings" })).toBeEnabled());
    const saves = screen.getAllByRole("button", { name: "common.save" });
    await user.click(saves[saves.length - 1]!);
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(2));
  });

  it("ignores Save while a save is in flight", async () => {
    let resolve!: (v: unknown) => void;
    apiPatch.mockReturnValue(new Promise((r) => (resolve = r)));
    await ready();
    const saves = screen.getAllByRole("button", { name: "common.save" });
    await ue().click(saves[0]!);
    await waitFor(() => expect(saves[0]).toBeDisabled());
    fireEvent.click(saves[0]!);
    expect(apiPatch).toHaveBeenCalledTimes(1);
    resolve({});
  });

  it("explains how to add a KVKK prompt when only cached prompts exist", async () => {
    prompts = [{ id: "c1", name: "cached", source: "cache" }];
    await ready();
    expect(await screen.findByText(/No saved prompts yet/)).toBeInTheDocument();
    await ue().click(screen.getByRole("combobox", { name: "KVKK prompt" }));
    const lb = await screen.findByRole("listbox");
    expect(within(lb).queryByRole("option", { name: "cached" })).not.toBeInTheDocument();
  });

  it("runs the archive and reports failures", async () => {
    apiPost.mockResolvedValueOnce({ ok: true, archived: 4 });
    await ready();
    const btn = screen.getByRole("button", { name: "Run archive now" });
    await ue().click(btn);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Archived 4 recording(s)"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/archive/run", {});
    apiPost.mockRejectedValueOnce(new Error("disk full"));
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("disk full"));
  });

  it("tests SFTP only once a URI is set and reports each outcome", async () => {
    await ready();
    const btn = screen.getByRole("button", { name: "Test SFTP" });
    expect(btn).toBeDisabled();
    set(screen.getByLabelText("Recording archive SFTP"), "sftp://u@h/r");
    apiPost.mockResolvedValueOnce({ ok: true });
    await ue().click(btn);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("SFTP OK"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/archive/test-sftp", { uri: "sftp://u@h/r" });
    apiPost.mockResolvedValueOnce({ ok: false, error: "auth failed" });
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth failed"));
    apiPost.mockResolvedValueOnce({ ok: false });
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("SFTP failed"));
    apiPost.mockRejectedValueOnce(new Error("unreachable"));
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("unreachable"));
  });
});

describe("SettingsPage SSL, time and STUN", () => {
  it.each([
    ["ok", "Active", "badge-ok"],
    ["error", "Error", "badge-err"],
    ["pending", "Issuing…", "badge-warn"],
  ])("shows the %s certificate state", async (status, label, cls) => {
    ssl = { ...ssl, status, expiresAt: "2027-06-01T00:00:00.000Z", daysRemaining: 42, lastError: status === "error" ? "rate limited" : null };
    await ready();
    expect(await screen.findByText(label)).toHaveClass(cls);
    expect(screen.getByText(/settings.sslExpires/)).toHaveTextContent(`${fmtDateTime("2027-06-01T00:00:00.000Z")} (42d)`);
    if (status === "error") expect(screen.getByText("rate limited")).toBeInTheDocument();
  });

  it("shows the expiry without days remaining, and the saved status before the live one loads", async () => {
    ssl = { ...ssl, status: "ok", expiresAt: "2027-06-01T00:00:00.000Z", daysRemaining: null };
    await ready();
    expect(await screen.findByText(/settings.sslExpires/)).not.toHaveTextContent("d)");
  });

  it("enables renew only with auto SSL and a hostname, and reports each outcome", async () => {
    await ready();
    const renew = screen.getByRole("button", { name: "settings.sslRenewNow" });
    expect(renew).toBeDisabled();
    const user = ue();
    await user.click(screen.getByRole("checkbox", { name: "settings.autoSsl" }));
    expect(renew).toBeDisabled();
    expect(screen.getByLabelText("settings.sslEmail")).toBeEnabled();
    set(screen.getByLabelText("settings.sslEmail"), "certs@test");
    expect(screen.getByLabelText("settings.sslEmail")).toHaveValue("certs@test");
    set(screen.getByLabelText("settings.hostname"), "pbx.test");
    expect(renew).toBeEnabled();

    apiPost.mockResolvedValueOnce({ ok: true });
    await user.click(renew);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("settings.sslRenewOk"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/ssl/renew", {});
    await waitFor(() => expect(count("/api/v1/admin/ssl/status")).toBeGreaterThan(1));

    apiPost.mockResolvedValueOnce({ ok: false, error: "DNS mismatch" });
    await user.click(renew);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("DNS mismatch"));
    apiPost.mockResolvedValueOnce({ ok: false });
    await user.click(renew);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("SSL failed"));
    apiPost.mockRejectedValueOnce(new Error("acme down"));
    await user.click(renew);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("acme down"));
  });

  it.each([
    [null, "settings.ntpNotChecked"],
    [{ ok: false, server: null, offsetMs: null, roundTripMs: null, checkedAt: "2027-01-01T00:00:00Z", error: "timeout" }, "settings.ntpFailed: timeout"],
    [{ ok: true, server: null, offsetMs: null, roundTripMs: null, checkedAt: "2027-01-01T00:00:00Z", error: null }, "settings.ntpOff"],
  ])("shows clock drift state %#", async (clock, text) => {
    time = { timezone: "Europe/Istanbul", utcOffset: "+03:00", now: "2027-01-01T00:00:00Z", maxDriftMs: 1000, clock };
    await ready();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByText(/\(Europe\/Istanbul, UTC\+03:00\)/)).toBeInTheDocument();
  });

  it("formats drift with sign and flags it when too far", async () => {
    time = {
      timezone: "UTC",
      utcOffset: "+00:00",
      now: "2027-01-01T00:00:00Z",
      maxDriftMs: 1000,
      clock: { ok: false, server: "pool.ntp.org", offsetMs: 2500, roundTripMs: 9, checkedAt: "2027-01-01T00:00:00Z", error: null },
    };
    await ready();
    const code = await screen.findByText(/\+2500 ms · pool.ntp.org/);
    expect(code).toHaveTextContent("settings.ntpTooFar");
    expect(code.className).toContain("danger");
  });

  it("formats a negative in-range drift", async () => {
    time = {
      timezone: "UTC",
      utcOffset: "+00:00",
      now: "2027-01-01T00:00:00Z",
      maxDriftMs: 1000,
      clock: { ok: true, server: "time.test", offsetMs: -12, roundTripMs: 9, checkedAt: "2027-01-01T00:00:00Z", error: null },
    };
    await ready();
    const code = await screen.findByText(/-12 ms · time.test/);
    expect(code).not.toHaveTextContent("settings.ntpTooFar");
  });

  it("checks NTP now, updating the cached clock, and reports failures", async () => {
    time = { timezone: "UTC", utcOffset: "+00:00", now: "2027-01-01T00:00:00Z", maxDriftMs: 1000, clock: null };
    await ready();
    await screen.findByText("settings.ntpNotChecked");
    set(screen.getByLabelText("settings.ntpServers"), "a.ntp\nb.ntp");
    const btn = screen.getByRole("button", { name: "settings.ntpCheck" });
    apiPost.mockResolvedValueOnce({ ok: true, server: "a.ntp", offsetMs: 3, roundTripMs: 1, checkedAt: "2027-01-01T00:00:00Z", error: null });
    await ue().click(btn);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("settings.ntpChecked"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/time/check", { servers: ["a.ntp", "b.ntp"] });
    expect(await screen.findByText(/\+3 ms · a.ntp/)).toBeInTheDocument();
    apiPost.mockResolvedValueOnce({ ok: false, server: null, offsetMs: null, roundTripMs: null, checkedAt: "x", error: "no reply" });
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("settings.ntpFailed: no reply"));
    apiPost.mockRejectedValueOnce(new Error("offline"));
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("offline"));
  });

  it("checks NTP before the time status has loaded without inventing one", async () => {
    await ready();
    apiPost.mockResolvedValueOnce({ ok: true, server: "a", offsetMs: 1, roundTripMs: 1, checkedAt: "x", error: null });
    await ue().click(screen.getByRole("button", { name: "settings.ntpCheck" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("settings.ntpChecked"));
    expect(screen.getByText("settings.ntpNotChecked")).toBeInTheDocument();
  });

  it("disables NTP controls when NTP is off", async () => {
    await ready();
    await ue().click(screen.getByRole("checkbox", { name: "settings.ntpEnabled" }));
    expect(screen.getByLabelText("settings.ntpServers")).toBeDisabled();
    expect(screen.getByRole("button", { name: "settings.ntpCheck" })).toBeDisabled();
  });

  it("shows the discovered IP and refreshes it on demand", async () => {
    await ready();
    expect(await screen.findByText("198.51.100.7 (stun)")).toBeInTheDocument();
    apiGet.mockImplementationOnce(async () => ({ ip: "198.51.100.8", source: "", stunServers: [], stunEnabled: true }));
    const btn = screen.getByRole("button", { name: "settings.stunRefresh" });
    await ue().click(btn);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("settings.stunRefreshOk"));
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/network/external-ip?refresh=1");
    expect(await screen.findByText("198.51.100.8")).toBeInTheDocument();
    apiGet.mockImplementationOnce(async () => {
      throw new Error("stun timeout");
    });
    await ue().click(btn);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("stun timeout"));
  });

  it("disables STUN controls when STUN is off", async () => {
    await ready();
    await ue().click(screen.getByRole("checkbox", { name: "settings.stunEnabled" }));
    expect(screen.getByLabelText("settings.stunServers")).toBeDisabled();
    set(screen.getByLabelText("settings.stunServers"), "x");
    expect(screen.getByRole("button", { name: "settings.stunRefresh" })).toBeDisabled();
  });
});

describe("SettingsPage security", () => {
  it("shows the client IP and saves the firewall exports as files", async () => {
    // Regression: the export opened in a new tab instead of being downloaded.
    const open = vi.fn();
    vi.stubGlobal("open", open);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(["rules"]) });
    vi.stubGlobal("fetch", fetchMock);
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:fw"), revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await ready();
    expect(await screen.findByText("203.0.113.9")).toBeInTheDocument();
    expect(screen.getByText(/fail2ban active/)).toBeInTheDocument();
    await ue().click(screen.getByRole("button", { name: "Download nftables" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    await ue().click(screen.getByRole("button", { name: "Download ufw script" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/v1/admin/security/firewall-export?format=nftables", { credentials: "include" });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/v1/admin/security/firewall-export?format=ufw", { credentials: "include" });
    const [first, second] = click.mock.instances as unknown as HTMLAnchorElement[];
    expect(first!.download).toBe("monosip-nftables.conf");
    expect(first!.href).toBe("blob:fw");
    expect(second!.download).toBe("monosip-ufw.sh");
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
  });

  it("does not save a refused firewall export", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403, statusText: "Forbidden" }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await ready();
    await ue().click(screen.getByRole("button", { name: "Download nftables" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("403 Forbidden"));
    await ue().click(screen.getByRole("button", { name: "Download ufw script" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    expect(click).not.toHaveBeenCalled();
  });

  it("says the ban list and the audit log could not be loaded, and retries them", async () => {
    // Regression: a failed request looked like "No active bans" / "No audit events yet."
    let down = true;
    const answer = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => {
      if (down && (path === "/api/v1/admin/security/bans" || path === "/api/v1/admin/audit-log")) throw new Error("boom");
      return answer(path);
    });
    await ready();
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    expect(screen.queryByText("No active bans")).toBeNull();
    expect(screen.queryByText("No audit events yet.")).toBeNull();
    down = false;
    for (const alert of screen.getAllByRole("alert")) {
      await ue().click(within(alert).getByRole("button", { name: "Try again" }));
    }
    expect(await screen.findByText("No active bans")).toBeInTheDocument();
    expect(await screen.findByText("No audit events yet.")).toBeInTheDocument();
  });

  it("lists stored and in-memory bans, or the empty state", async () => {
    await ready();
    expect(await screen.findByText("No active bans")).toBeInTheDocument();
  });

  it("bans an IP with the ban duration and clears the form", async () => {
    await ready();
    set(screen.getByLabelText("IP to ban"), " 192.0.2.4 ");
    set(screen.getByLabelText("Reason"), "scanner");
    set(screen.getByLabelText("Login ban (minutes)"), "45");
    await ue().click(screen.getByRole("button", { name: "Ban IP" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Banned"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/security/bans", { ip: "192.0.2.4", reason: "scanner", expiresMinutes: 45 });
    expect(screen.getByLabelText("IP to ban")).toHaveValue("");
    expect(screen.getByLabelText("Reason")).toHaveValue("");
    await waitFor(() => expect(count("/api/v1/admin/security/bans")).toBe(2));
  });

  it("omits an empty reason and toasts a ban failure", async () => {
    apiPost.mockRejectedValueOnce(new Error("Invalid IP"));
    await ready();
    set(screen.getByLabelText("IP to ban"), "nope");
    await ue().click(screen.getByRole("button", { name: "Ban IP" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: Invalid IP"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/security/bans", { ip: "nope", reason: undefined, expiresMinutes: 15 });
  });

  describe("with bans", () => {
    beforeEach(() => {
      bans = {
        bans: [
          { id: "b1", ip: "192.0.2.1", source: "manual", expiresAt: "2027-01-01T00:00:00Z" },
          { id: "b2", ip: "192.0.2.2", source: "fail2ban", expiresAt: null },
        ],
        memoryBans: [{ ip: "192.0.2.3", source: "login", expiresAt: "2027-01-02T00:00:00Z" }],
      };
    });

    it("lists each ban with its expiry", async () => {
      await ready();
      const r1 = (await screen.findByText("192.0.2.1")).closest("tr") as HTMLElement;
      expect(within(r1).getByText(fmtDateTime("2027-01-01T00:00:00Z"))).toBeInTheDocument();
      const r2 = screen.getByText("192.0.2.2").closest("tr") as HTMLElement;
      expect(within(r2).getByText("permanent")).toBeInTheDocument();
      const r3 = screen.getByText("192.0.2.3").closest("tr") as HTMLElement;
      expect(within(r3).getByText("login (memory)")).toBeInTheDocument();
      expect(within(r3).queryByRole("button")).not.toBeInTheDocument();
      expect(screen.queryByText("No active bans")).not.toBeInTheDocument();
    });

    it("unbans a stored ban", async () => {
      await ready();
      const r1 = (await screen.findByText("192.0.2.1")).closest("tr") as HTMLElement;
      await ue().click(within(r1).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Unbanned"));
      expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/security/bans/b1");
      await waitFor(() => expect(count("/api/v1/admin/security/bans")).toBe(2));
    });

    it("toasts an unban failure", async () => {
      apiDelete.mockRejectedValueOnce(new Error("Not found"));
      await ready();
      const r1 = (await screen.findByText("192.0.2.1")).closest("tr") as HTMLElement;
      await ue().click(within(r1).getByRole("button", { name: "Remove" }));
      // Regression: the rejection was unhandled and nothing told the admin.
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: Not found"));
      expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("shows only memory bans when there are no stored ones", async () => {
      bans.bans = [];
      await ready();
      expect(await screen.findByText("192.0.2.3")).toBeInTheDocument();
      expect(screen.queryByText("No active bans")).not.toBeInTheDocument();
    });
  });
});

describe("SettingsPage sign-in", () => {
  it("refuses mismatched new passwords", async () => {
    await ready();
    await waitFor(() => expect(screen.getByLabelText("auth.email")).toHaveValue("admin@example.com"));
    set(screen.getByLabelText("settings.currentPassword"), "Old-pass-1");
    set(screen.getByLabelText("settings.newPassword"), "New-pass-2");
    set(screen.getByLabelText("settings.confirmPassword"), "New-pass-3");
    await ue().click(screen.getByRole("button", { name: "settings.saveSignIn" }));
    expect(toastError).toHaveBeenCalledWith("settings.passwordMismatch");
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("changes only the email, lower-cased, without a new password", async () => {
    await ready();
    await waitFor(() => expect(screen.getByLabelText("auth.email")).toHaveValue("admin@example.com"));
    const btn = screen.getByRole("button", { name: "settings.saveSignIn" });
    set(screen.getByLabelText("settings.currentPassword"), "Old-pass-1");
    // Same email and no new password: nothing to save.
    expect(btn).toBeDisabled();
    set(screen.getByLabelText("auth.email"), " Boss@Example.com ");
    expect(btn).toBeEnabled();
    await ue().click(btn);
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/auth/password", { currentPassword: "Old-pass-1", email: "boss@example.com" }),
    );
    await waitFor(() => expect(screen.getByLabelText("auth.email")).toHaveValue("boss@example.com"));
    expect(screen.getByLabelText("settings.currentPassword")).toHaveValue("");
  });

  it("disables the button for a bad email or a short new password", async () => {
    await ready();
    await waitFor(() => expect(screen.getByLabelText("auth.email")).toHaveValue("admin@example.com"));
    const btn = screen.getByRole("button", { name: "settings.saveSignIn" });
    set(screen.getByLabelText("settings.currentPassword"), "x");
    set(screen.getByLabelText("settings.newPassword"), "short");
    set(screen.getByLabelText("settings.confirmPassword"), "short");
    expect(btn).toBeDisabled();
    set(screen.getByLabelText("settings.newPassword"), "long-enough");
    expect(btn).toBeEnabled();
    set(screen.getByLabelText("auth.email"), "not-an-email");
    expect(btn).toBeDisabled();
  });

  it("toasts a password change error", async () => {
    apiPost.mockRejectedValueOnce(new Error("Current password is wrong"));
    await ready();
    await waitFor(() => expect(screen.getByLabelText("auth.email")).toHaveValue("admin@example.com"));
    set(screen.getByLabelText("settings.currentPassword"), "bad");
    set(screen.getByLabelText("settings.newPassword"), "New-pass-2");
    set(screen.getByLabelText("settings.confirmPassword"), "New-pass-2");
    await ue().click(screen.getByRole("button", { name: "settings.saveSignIn" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Current password is wrong"));
  });
});

describe("SettingsPage TOTP", () => {
  const setup = { qr: "data:image/png;base64,QR", secret: "JBSWY3DPEHPK3PXP", otpauth: "otpauth://totp/x" };

  it("sets up, copies the secret and enables TOTP", async () => {
    apiPost.mockResolvedValueOnce(setup);
    await ready();
    const user = ue();
    await user.click(screen.getByRole("button", { name: "settings.totpSetup" }));
    expect(await screen.findByAltText("TOTP QR")).toHaveAttribute("src", setup.qr);
    expect(toastMessage).toHaveBeenCalledWith("settings.totpScanHint");
    expect(screen.getByText(setup.secret)).toBeInTheDocument();
    const apple = screen.getByRole("link", { name: "settings.totpAddApple" });
    expect(apple).toHaveAttribute("href", setup.otpauth);
    fireEvent.click(apple);
    expect(toastMessage).toHaveBeenCalledWith("settings.totpAppleOpened");

    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "settings.totpCopy" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("settings.totpCopied"));
    expect(writeText).toHaveBeenCalledWith(setup.secret);
    fireEvent.click(screen.getByRole("button", { name: "settings.totpCopy" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Copy failed"));

    const enable = screen.getByRole("button", { name: "settings.totpEnable" });
    expect(enable).toBeDisabled();
    set(screen.getByLabelText("settings.totpCode"), "12 34 56");
    expect(screen.getByLabelText("settings.totpCode")).toHaveValue("123456");
    expect(enable).toBeEnabled();
    apiPost.mockResolvedValueOnce({ ok: true });
    totpEnabled = true;
    await user.click(enable);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("settings.totpEnabled"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/auth/totp/enable", { code: "123456" });
    await waitFor(() => expect(screen.queryByAltText("TOTP QR")).not.toBeInTheDocument());
    expect(await screen.findByText("settings.totpOn")).toHaveClass("badge-ok");
  });

  it("hides the manual secret and Apple link when setup omits them, and cancels", async () => {
    apiPost.mockResolvedValueOnce({ qr: "data:x", secret: "", otpauth: "" });
    await ready();
    await ue().click(screen.getByRole("button", { name: "settings.totpSetup" }));
    await screen.findByAltText("TOTP QR");
    expect(screen.queryByRole("link", { name: "settings.totpAddApple" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "settings.totpCopy" })).not.toBeInTheDocument();
    await ue().click(screen.getByRole("button", { name: "common.cancel" }));
    expect(screen.queryByAltText("TOTP QR")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "settings.totpSetup" })).toBeInTheDocument();
  });

  it("toasts setup and enable failures", async () => {
    apiPost.mockRejectedValueOnce(new Error("setup failed"));
    await ready();
    await ue().click(screen.getByRole("button", { name: "settings.totpSetup" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: setup failed"));
    apiPost.mockResolvedValueOnce(setup);
    await ue().click(screen.getByRole("button", { name: "settings.totpSetup" }));
    await screen.findByAltText("TOTP QR");
    set(screen.getByLabelText("settings.totpCode"), "000000");
    apiPost.mockRejectedValueOnce(new Error("Invalid code"));
    await ue().click(screen.getByRole("button", { name: "settings.totpEnable" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: Invalid code"));
    expect(screen.getByAltText("TOTP QR")).toBeInTheDocument();
  });

  it("disables TOTP with a code, requiring one first", async () => {
    totpEnabled = true;
    await ready();
    expect(await screen.findByRole("button", { name: "settings.totpRotate" })).toBeInTheDocument();
    const disable = screen.getByRole("button", { name: "settings.totpDisable" });
    await ue().click(disable);
    expect(toastError).toHaveBeenCalledWith("settings.totpCodeRequired");
    expect(apiPost).not.toHaveBeenCalled();
    set(screen.getByLabelText("settings.totpCode"), "654321");
    apiPost.mockRejectedValueOnce(new Error("Wrong code"));
    await ue().click(disable);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: Wrong code"));
    totpEnabled = false;
    apiPost.mockResolvedValueOnce({ ok: true });
    await ue().click(disable);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("settings.totpDisabled"));
    expect(apiPost).toHaveBeenLastCalledWith("/api/v1/admin/auth/totp/disable", { code: "654321" });
    expect(await screen.findByText("settings.totpOff")).toBeInTheDocument();
  });
});

describe("SettingsPage system actions", () => {
  it("reports an offline Asterisk on reload and toasts reload failures", async () => {
    apiPost.mockResolvedValueOnce({ ok: false });
    await ready();
    const btn = screen.getByRole("button", { name: "settings.reload" });
    await ue().click(btn);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Config written (Asterisk offline)"));
    apiPost.mockResolvedValueOnce({ ok: true });
    await ue().click(btn);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Reloaded"));
    apiPost.mockRejectedValueOnce(new Error("Config write failed"));
    await ue().click(btn);
    // Regression: reload had no error handler.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Config write failed"));
  });

  it("downloads a backup file", async () => {
    const blob = new Blob(["{}"], { type: "application/json" });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: async () => blob });
    vi.stubGlobal("fetch", fetchMock);
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:backup") });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await ready();
    await ue().click(screen.getByRole("button", { name: "settings.backup" }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/admin/backups", { credentials: "include" });
    const a = click.mock.instances[0] as unknown as HTMLAnchorElement;
    expect(a.download).toMatch(/^monosip-backup-\d+\.json$/);
    expect(a.href).toBe("blob:backup");
  });

  it("does not save an error response as a backup", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized", blob: async () => new Blob([]) }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await ready();
    await ue().click(screen.getByRole("button", { name: "settings.backup" }));
    // Regression: a 401 JSON body used to be downloaded as the backup file.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Error: 401 Unauthorized"));
    expect(click).not.toHaveBeenCalled();
  });

  function backupFile(content: string) {
    return Object.assign(new File([content], "b.json", { type: "application/json" }), { text: async () => content });
  }

  it("restores a backup file and refreshes settings", async () => {
    const { container } = renderPage(<SettingsPage />);
    await waitFor(() => expect(screen.getByLabelText("settings.company")).toHaveValue("Acme"));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [] } });
    expect(apiPost).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [backupFile('{"settings":{"companyName":"Old"}}')] } });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Restore applied"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/backups/restore", { settings: { companyName: "Old" } });
    await waitFor(() => expect(count("/api/v1/admin/settings")).toBe(2));
  });

  it("toasts a broken backup file without calling the API", async () => {
    const { container } = renderPage(<SettingsPage />);
    await waitFor(() => expect(screen.getByLabelText("settings.company")).toHaveValue("Acme"));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [backupFile("{not json")] } });
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("shows up to 40 audit events, newest first as served", async () => {
    audit = Array.from({ length: 45 }, (_, i) => ({ id: `a${i}`, action: `act.${i}`, at: "2027-01-01T00:00:00Z", objectId: i === 0 ? undefined : `obj${i}` }));
    await ready();
    expect(await screen.findByText("act.0")).toBeInTheDocument();
    expect(screen.getByText("act.39")).toBeInTheDocument();
    expect(screen.queryByText("act.40")).not.toBeInTheDocument();
    expect((screen.getByText("act.0").closest("tr") as HTMLElement).textContent).toContain("—");
  });

  it("shows the empty audit state", async () => {
    await ready();
    expect(await screen.findByText("No audit events yet.")).toBeInTheDocument();
  });
});

describe("SettingsPage fallbacks and guards", () => {
  it("defaults the company name when the stored settings have none", async () => {
    settings = { recordingArchiveSftp: "sftp://u@h/r" };
    renderPage(<SettingsPage />);
    // Wait for the stored settings to land before checking the default.
    await waitFor(() => expect(screen.getByLabelText("Recording archive SFTP")).toHaveValue("sftp://u@h/r"));
    expect(screen.getByLabelText("settings.company")).toHaveValue("MonoSIP");
  });

  it("offers a short zone list on browsers without Intl.supportedValuesOf", async () => {
    const intl = Intl as unknown as { supportedValuesOf?: unknown };
    const original = intl.supportedValuesOf;
    intl.supportedValuesOf = undefined;
    try {
      await ready();
      await ue().click(screen.getByRole("combobox", { name: "settings.timezone" }));
      const lb = await screen.findByRole("listbox");
      expect(within(lb).getAllByRole("option").map((o) => o.textContent)).toEqual(["Europe/Istanbul", "UTC"]);
    } finally {
      intl.supportedValuesOf = original;
    }
  });

  it("falls back to the stored SSL status, then to no certificate, when the live status has none", async () => {
    ssl = { hostname: null, autoSsl: false };
    settings = { companyName: "Acme", sslStatus: "ok" };
    const first = renderPage(<SettingsPage />);
    expect(await screen.findByText("Active")).toBeInTheDocument();
    first.unmount();

    settings = { companyName: "Acme" };
    await ready();
    expect(await screen.findByText("No certificate")).toBeInTheDocument();
  });

  it("labels an unknown SSL status as no certificate", async () => {
    ssl = { ...ssl, status: "revoked" };
    await ready();
    expect(await screen.findByText("No certificate")).toBeInTheDocument();
  });

  it("explains how to add a KVKK prompt when the prompt list comes back empty-handed", async () => {
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => (path === "/api/v1/admin/prompts" ? null : base(path)));
    await ready();
    expect(await screen.findByText(/No saved prompts yet/)).toBeInTheDocument();
  });

  it("omits the SFTP URI when the field is blank", async () => {
    apiPost.mockResolvedValueOnce({ ok: true });
    await ready();
    const btn = screen.getByRole("button", { name: "Test SFTP" });
    expect(btn).toBeDisabled();
    invokeClick(btn);
    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/archive/test-sftp", { uri: undefined }));
  });

  it("refuses a second sign-in save while the first is in flight", async () => {
    apiPost.mockReturnValue(new Promise(() => undefined));
    await ready();
    await waitFor(() => expect(screen.getByLabelText("auth.email")).toHaveValue("admin@example.com"));
    set(screen.getByLabelText("settings.currentPassword"), "Old-pass-1");
    set(screen.getByLabelText("auth.email"), "boss@example.com");
    const btn = screen.getByRole("button", { name: "settings.saveSignIn" });
    await ue().click(btn);
    await waitFor(() => expect(btn).toBeDisabled());
    invokeClick(btn);
    expect(apiPost.mock.calls.filter((c) => c[0] === "/api/v1/admin/auth/password")).toHaveLength(1);
  });
});
