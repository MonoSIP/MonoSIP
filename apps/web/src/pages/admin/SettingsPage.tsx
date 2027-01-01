import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  AudioLines,
  Building2,
  Clock,
  Globe,
  Mail,
  KeyRound,
  RefreshCw,
  ScrollText,
  Settings,
  Shield,
  ShieldCheck,
} from "lucide-react";
import { api } from "../../lib/api";
import { Button, Checkbox, PageHeader, SectionCard, SelectField, TextAreaField, TextField, usePendingAction } from "../../components/ui";
import { SPEECH_VOICES } from "./flow/nodeMeta";
import { tr } from "../../i18n";
import { LoadError } from "../../components/feedback";
import { Link } from "react-router-dom";
import { fmtDateTime } from "../../lib/datetime";

/** SSL status codes shown as words (translated with tr at render). */
const SSL_STATUS_LABEL: Record<string, string> = {
  none: "No certificate",
  pending: "Issuing…",
  ok: "Active",
  error: "Error",
};

type Settings = {
  companyName?: string;
  defaultLocale?: "en" | "tr";
  recordingRetentionMonths?: number;
  kvkkAnnouncementEnabled?: boolean;
  kvkkPromptId?: string | null;
  ttsVoice?: string;
  ttsVoiceApplyAll?: boolean;
  ttsCacheRetentionDays?: number;
  holdMusicClass?: string | null;
  allowedCountries?: string[];
  blockedCountries?: string[];
  dailySpendLimitMinutes?: number;
  monthlySpendLimitMinutes?: number;
  smtpHost?: string | null;
  smtpPort?: number | null;
  smtpUser?: string | null;
  smtpPassword?: string | null;
  smtpTo?: string | null;
  emailFrom?: string | null;
  recordingArchivePath?: string | null;
  recordingArchiveSftp?: string | null;
  adminIpAllowlist?: string[];
  portalIpAllowlist?: string[];
  sipIpAllowlist?: string[];
  sipIpDenylist?: string[];
  securityLoginMaxRetry?: number;
  securityLoginBanMinutes?: number;
  blockAnonymousInbound?: boolean;
  maxOutboundPerHour?: number;
  hostname?: string | null;
  stunEnabled?: boolean;
  stunServers?: string[];
  timezone?: string;
  ntpEnabled?: boolean;
  ntpServers?: string[];
  autoSsl?: boolean;
  sslEmail?: string | null;
  sslStatus?: "none" | "pending" | "ok" | "error" | null;
  sslExpiresAt?: string | null;
  sslLastCheckAt?: string | null;
  sslLastError?: string | null;
};

type TimeStatus = {
  timezone: string;
  utcOffset: string;
  now: string;
  maxDriftMs: number;
  clock: {
    ok: boolean;
    server: string | null;
    offsetMs: number | null;
    roundTripMs: number | null;
    checkedAt: string;
    error: string | null;
  } | null;
};

const DEFAULT_NTP = ["pool.ntp.org", "time.google.com", "time.cloudflare.com"];

/** Every IANA zone this browser knows, with the PBX's own zone kept if missing. */
function timeZoneOptions(current: string) {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  const all = intl.supportedValuesOf?.("timeZone") ?? ["Europe/Istanbul", "UTC"];
  const list = all.includes(current) || !current ? all : [current, ...all];
  return list.map((z) => ({ value: z, label: z.replace(/_/g, " ") }));
}

type ExternalIpInfo = {
  ip: string;
  source: string;
  stunServers: string[];
  stunEnabled: boolean;
};

type SslStatus = {
  hostname: string | null;
  autoSsl: boolean;
  status: "none" | "pending" | "ok" | "error";
  expiresAt: string | null;
  lastCheckAt: string | null;
  lastError: string | null;
  daysRemaining: number | null;
};

type BanRow = {
  id: string;
  ip: string;
  source: string;
  reason?: string | null;
  expiresAt?: string | null;
  createdAt?: string;
};

export function SettingsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = usePendingAction();
  const [companyName, setCompanyName] = useState("MonoSIP");
  const [defaultLocale, setDefaultLocale] = useState<"en" | "tr">("en");
  const [retention, setRetention] = useState(12);
  const [kvkk, setKvkk] = useState(true);
  const [kvkkPromptId, setKvkkPromptId] = useState("");
  const [ttsVoice, setTtsVoice] = useState("female");
  const [ttsVoiceApplyAll, setTtsVoiceApplyAll] = useState(true);
  const [ttsCacheRetentionDays, setTtsCacheRetentionDays] = useState(7);
  const [holdMusicClass, setHoldMusicClass] = useState("");
  const [countries, setCountries] = useState("TR");
  const [blockedCountries, setBlockedCountries] = useState("");
  const [daily, setDaily] = useState(1000);
  const [monthly, setMonthly] = useState(20000);
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState(587);
  const [smtpUser, setSmtpUser] = useState("");
  const [smtpPassword, setSmtpPassword] = useState("");
  const [smtpTo, setSmtpTo] = useState("");
  const [emailFrom, setEmailFrom] = useState("");
  const [archivePath, setArchivePath] = useState("");
  const [archiveSftp, setArchiveSftp] = useState("");
  const [ipAllow, setIpAllow] = useState("");
  const [portalIpAllow, setPortalIpAllow] = useState("");
  const [sipIpAllow, setSipIpAllow] = useState("");
  const [sipIpDeny, setSipIpDeny] = useState("");
  const [loginMaxRetry, setLoginMaxRetry] = useState(8);
  const [loginBanMin, setLoginBanMin] = useState(15);
  const [banIp, setBanIp] = useState("");
  const [banReason, setBanReason] = useState("");
  const [blockAnon, setBlockAnon] = useState(true);
  const [maxPerHour, setMaxPerHour] = useState(60);
  const [hostname, setHostname] = useState("");
  const [timezone, setTimezone] = useState("Europe/Istanbul");
  const [ntpEnabled, setNtpEnabled] = useState(true);
  const [ntpServers, setNtpServers] = useState(DEFAULT_NTP.join("\n"));
  const timeStatus = useQuery({
    queryKey: ["admin-time"],
    queryFn: () => api.get<TimeStatus>("/api/v1/admin/time"),
    refetchInterval: 30_000,
  });
  const [stunEnabled, setStunEnabled] = useState(true);
  const [stunServers, setStunServers] = useState(
    "stun.l.google.com:19302\nstun1.l.google.com:19302\nstun.cloudflare.com:3478",
  );
  const [autoSsl, setAutoSsl] = useState(false);
  const [sslEmail, setSslEmail] = useState("");
  const [signInEmail, setSignInEmail] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [qr, setQr] = useState<string | null>(null);
  const [totpSecret, setTotpSecret] = useState<string | null>(null);
  const [otpauth, setOtpauth] = useState<string | null>(null);

  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<Settings>("/api/v1/admin/settings"),
  });
  const audit = useQuery({
    queryKey: ["audit"],
    queryFn: () =>
      api.get<Array<{ id: string; action: string; at: string; objectId?: string }>>(
        "/api/v1/admin/audit-log",
      ),
  });
  const me = useQuery({
    queryKey: ["me"],
    queryFn: () => api.get<{ actor?: { email?: string } }>("/api/v1/auth/me"),
  });
  const totpStatus = useQuery({
    queryKey: ["totp-status"],
    queryFn: () => api.get<{ enabled: boolean }>("/api/v1/admin/auth/totp/status"),
  });
  const moh = useQuery({
    queryKey: ["moh"],
    queryFn: () => api.get<Array<{ id: string; name: string }>>("/api/v1/admin/moh"),
  });
  const prompts = useQuery({
    queryKey: ["prompts"],
    queryFn: () =>
      api.get<Array<{ id: string; name: string; source?: string }>>("/api/v1/admin/prompts"),
  });
  const bans = useQuery({
    queryKey: ["security-bans"],
    queryFn: () =>
      api.get<{ bans: BanRow[]; memoryBans: Array<{ ip: string; expiresAt: string; source: string }> }>(
        "/api/v1/admin/security/bans",
      ),
  });
  const secStatus = useQuery({
    queryKey: ["security-status"],
    queryFn: () =>
      api.get<{ clientIp?: string; fail2banHint?: string }>("/api/v1/admin/security/status"),
  });
  const sslStatus = useQuery({
    queryKey: ["ssl-status"],
    queryFn: () => api.get<SslStatus>("/api/v1/admin/ssl/status"),
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 3000 : 30_000),
  });
  const externalIp = useQuery({
    queryKey: ["external-ip"],
    queryFn: () => api.get<ExternalIpInfo>("/api/v1/admin/network/external-ip"),
    refetchInterval: 60_000,
  });

  useEffect(() => {
    if (settings.data) {
      setCompanyName(settings.data.companyName ?? "MonoSIP");
      setDefaultLocale(settings.data.defaultLocale === "tr" ? "tr" : "en");
      setRetention(settings.data.recordingRetentionMonths ?? 12);
      setKvkk(settings.data.kvkkAnnouncementEnabled ?? true);
      setKvkkPromptId(settings.data.kvkkPromptId ?? "");
      // "kokoro" (removed English model) now plays as the female voice
      setTtsVoice(settings.data.ttsVoice && settings.data.ttsVoice !== "kokoro" ? settings.data.ttsVoice : "female");
      setTtsVoiceApplyAll(settings.data.ttsVoiceApplyAll !== false);
      setTtsCacheRetentionDays(settings.data.ttsCacheRetentionDays ?? 7);
      setHoldMusicClass(settings.data.holdMusicClass ?? "");
      setCountries((settings.data.allowedCountries ?? ["TR"]).join(","));
      setBlockedCountries((settings.data.blockedCountries ?? []).join(","));
      setDaily(settings.data.dailySpendLimitMinutes ?? 1000);
      setMonthly(settings.data.monthlySpendLimitMinutes ?? 20000);
      setSmtpHost(settings.data.smtpHost ?? "");
      setSmtpPort(settings.data.smtpPort ?? 587);
      setSmtpUser(settings.data.smtpUser ?? "");
      setSmtpPassword(settings.data.smtpPassword ?? "");
      setSmtpTo(settings.data.smtpTo ?? "");
      setEmailFrom(settings.data.emailFrom ?? "");
      setArchivePath(settings.data.recordingArchivePath ?? "");
      setArchiveSftp(settings.data.recordingArchiveSftp ?? "");
      setIpAllow((settings.data.adminIpAllowlist ?? []).join(","));
      setPortalIpAllow((settings.data.portalIpAllowlist ?? []).join(","));
      setSipIpAllow((settings.data.sipIpAllowlist ?? []).join(","));
      setSipIpDeny((settings.data.sipIpDenylist ?? []).join(","));
      setLoginMaxRetry(settings.data.securityLoginMaxRetry ?? 8);
      setLoginBanMin(settings.data.securityLoginBanMinutes ?? 15);
      setBlockAnon(settings.data.blockAnonymousInbound ?? true);
      setMaxPerHour(settings.data.maxOutboundPerHour ?? 60);
      setHostname(settings.data.hostname ?? "");
      setTimezone(settings.data.timezone || "Europe/Istanbul");
      setNtpEnabled(settings.data.ntpEnabled !== false);
      setNtpServers((settings.data.ntpServers?.length ? settings.data.ntpServers : DEFAULT_NTP).join("\n"));
      setStunEnabled(settings.data.stunEnabled !== false);
      setStunServers(
        (settings.data.stunServers?.length
          ? settings.data.stunServers
          : ["stun.l.google.com:19302", "stun1.l.google.com:19302", "stun.cloudflare.com:3478"]
        ).join("\n"),
      );
      setAutoSsl(settings.data.autoSsl ?? false);
      setSslEmail(settings.data.sslEmail ?? "");
    }
  }, [settings.data]);

  useEffect(() => {
    const next = me.data?.actor?.email;
    if (next) setSignInEmail((cur) => cur || next);
  }, [me.data?.actor?.email]);

  const splitList = (s: string) =>
    s
      .split(/[,\n]+/)
      .map((x) => x.trim())
      .filter(Boolean);

  const save = useMutation({
    mutationFn: () =>
      api.patch("/api/v1/admin/settings", {
        companyName,
        defaultLocale,
        recordingRetentionMonths: retention,
        kvkkAnnouncementEnabled: kvkk,
        kvkkPromptId: kvkkPromptId || null,
        ttsVoice,
        ttsVoiceApplyAll,
        ttsCacheRetentionDays,
        holdMusicClass: holdMusicClass || null,
        allowedCountries: countries.split(",").map((s) => s.trim()).filter(Boolean),
        blockedCountries: blockedCountries
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        dailySpendLimitMinutes: daily,
        monthlySpendLimitMinutes: monthly,
        smtpHost: smtpHost || null,
        smtpPort: smtpPort || null,
        smtpUser: smtpUser || null,
        smtpPassword: smtpPassword || null,
        smtpTo: smtpTo || null,
        emailFrom: emailFrom || null,
        recordingArchivePath: archivePath || null,
        recordingArchiveSftp: archiveSftp || null,
        adminIpAllowlist: splitList(ipAllow),
        portalIpAllowlist: splitList(portalIpAllow),
        sipIpAllowlist: splitList(sipIpAllow),
        sipIpDenylist: splitList(sipIpDeny),
        securityLoginMaxRetry: loginMaxRetry,
        securityLoginBanMinutes: loginBanMin,
        blockAnonymousInbound: blockAnon,
        maxOutboundPerHour: maxPerHour,
        hostname: hostname.trim() || null,
        timezone,
        ntpEnabled,
        ntpServers: splitList(ntpServers),
        stunEnabled,
        stunServers: splitList(stunServers),
        autoSsl,
        sslEmail: sslEmail.trim() || null,
      }),
    onSuccess: () => {
      toast.success(tr("Saved"));
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: ["admin-time"] });
      void qc.invalidateQueries({ queryKey: ["system-timezone"] });
      void qc.invalidateQueries({ queryKey: ["security-status"] });
      void qc.invalidateQueries({ queryKey: ["ssl-status"] });
      void qc.invalidateQueries({ queryKey: ["external-ip"] });
    },    onError: (e: Error) => toast.error(e.message),
  });

  const emailChanged =
    signInEmail.trim().toLowerCase() !== (me.data?.actor?.email ?? "").trim().toLowerCase();
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(signInEmail.trim());

  const changePassword = useMutation({
    mutationFn: () =>
      api.post("/api/v1/admin/auth/password", {
        currentPassword,
        email: signInEmail.trim().toLowerCase(),
        ...(newPassword ? { newPassword } : {}),
      }),
    onSuccess: () => {
      toast.success(t("settings.passwordChanged"));
      setSignInEmail(signInEmail.trim().toLowerCase());
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      void qc.invalidateQueries({ queryKey: ["me"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const reload = useMutation({
    mutationFn: () => api.post<{ ok: boolean }>("/api/v1/admin/system/reload"),
    onSuccess: (r) => toast.success(r.ok ? tr("Reloaded") : tr("Config written (Asterisk offline)")),    onError: (e: Error) => toast.error(e.message),
  });

  async function setupTotp() {
    const r = await api.post<{ qr: string; secret: string; otpauth: string }>(
      "/api/v1/admin/auth/totp/setup",
    );
    setQr(r.qr);
    setTotpSecret(r.secret);
    setOtpauth(r.otpauth);
    setTotpCode("");
    toast.message(t("settings.totpScanHint"));
  }

  async function enableTotp() {
    await api.post("/api/v1/admin/auth/totp/enable", { code: totpCode });
    toast.success(t("settings.totpEnabled"));
    setQr(null);
    setTotpSecret(null);
    setOtpauth(null);
    setTotpCode("");
    void qc.invalidateQueries({ queryKey: ["totp-status"] });
  }

  async function disableTotp() {
    if (!totpCode.trim()) {
      toast.error(t("settings.totpCodeRequired"));
      return;
    }
    await api.post("/api/v1/admin/auth/totp/disable", { code: totpCode });
    toast.success(t("settings.totpDisabled"));
    setTotpCode("");
    setQr(null);
    setTotpSecret(null);
    setOtpauth(null);
    void qc.invalidateQueries({ queryKey: ["totp-status"] });
  }

  async function downloadBackup() {
    const res = await fetch("/api/v1/admin/backups", { credentials: "include" });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `monosip-backup-${Date.now()}.json`;
    a.click();
  }

  /**
   * Saves the rule set as a file. Opening the URL in a new tab showed the rules
   * as a page of text on browsers that ignore the attachment header there.
   */
  async function downloadFirewall(format: "nftables" | "ufw", fileName: string) {
    const res = await fetch(`/api/v1/admin/security/firewall-export?format=${format}`, { credentials: "include" });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function restoreBackup(file: File) {
    const text = await file.text();
    const data = JSON.parse(text) as Record<string, unknown>;
    await api.post("/api/v1/admin/backups/restore", data);
    toast.success(tr("Restore applied"));
    void qc.invalidateQueries({ queryKey: ["settings"] });
  }

  return (
    <div className="space-y-6">
      <PageHeader icon={Settings} title={t("settings.title")} tone="coral" description={tr("Company, security, mail, system")} />
      <SectionCard title={t("settings.hostnameSection")} icon={Globe} tone="cyan" className="space-y-4">
        <TextField
          label={t("settings.hostname")}
          value={hostname}
          onChange={(e) => setHostname(e.target.value)}
          placeholder="pbx.example.com"
          autoComplete="off"
        />
        <Checkbox checked={autoSsl} onCheckedChange={setAutoSsl} label={t("settings.autoSsl")} />
        <p className="text-xs text-[var(--text-muted)]">{t("settings.autoSslHint")}</p>
        <TextField
          label={t("settings.sslEmail")}
          type="email"
          value={sslEmail}
          onChange={(e) => setSslEmail(e.target.value)}
          placeholder="admin@example.com"
          disabled={!autoSsl}
        />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span
            className={`badge ${
              sslStatus.data?.status === "ok"
                ? "badge-ok"
                : sslStatus.data?.status === "error"
                  ? "badge-err"
                  : sslStatus.data?.status === "pending"
                    ? "badge-warn"
                    : ""
            }`}
          >
            {tr(SSL_STATUS_LABEL[sslStatus.data?.status ?? settings.data?.sslStatus ?? "none"] ?? "No certificate")}
          </span>
          {sslStatus.data?.expiresAt ? (
            <span className="text-[var(--text-muted)]">
              {t("settings.sslExpires")}: {fmtDateTime(sslStatus.data.expiresAt)}
              {sslStatus.data.daysRemaining != null
                ? ` (${sslStatus.data.daysRemaining}d)`
                : ""}
            </span>
          ) : null}
          {sslStatus.data?.lastError ? (
            <span className="text-[var(--danger)] text-xs break-all">{sslStatus.data.lastError}</span>
          ) : null}
          <Button
            type="button"
            className="ssl-renew"
            disabled={!autoSsl || !hostname.trim()}
            pending={actions.isPending("ssl")}
            onClick={() => {
              void actions.run("ssl", async () => {
                try {
                  const r = await api.post<{ ok: boolean; error?: string; expiresAt?: string }>(
                    "/api/v1/admin/ssl/renew",
                    {},
                  );
                  if (r.ok) toast.success(t("settings.sslRenewOk"));
                  else toast.error(r.error ?? tr("SSL failed"));
                  void qc.invalidateQueries({ queryKey: ["ssl-status"] });
                  void qc.invalidateQueries({ queryKey: ["settings"] });
                } catch (e) {
                  toast.error((e as Error).message);
                }
              });
            }}
          >
            {t("settings.sslRenewNow")}
          </Button>
        </div>
      </SectionCard>
      <SectionCard title={t("settings.timeSection")} icon={Clock} tone="cyan" className="space-y-4">
        <p className="text-xs text-[var(--text-muted)]">{t("settings.timeHint")}</p>
        <SelectField
          label={t("settings.timezone")}
          value={timezone}
          onValueChange={setTimezone}
          options={timeZoneOptions(timezone)}
        />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-[var(--text-muted)]">{t("settings.timeNow")}:</span>
          <code className="text-[var(--text)]">
            {timeStatus.data
              ? `${fmtDateTime(timeStatus.data.now)} (${timeStatus.data.timezone}, UTC${timeStatus.data.utcOffset})`
              : "—"}
          </code>
        </div>
        <Checkbox checked={ntpEnabled} onCheckedChange={setNtpEnabled} label={t("settings.ntpEnabled")} />
        <p className="text-xs text-[var(--text-muted)]">{t("settings.ntpHint")}</p>
        <TextAreaField
          label={t("settings.ntpServers")}
          value={ntpServers}
          onChange={(e) => setNtpServers(e.target.value)}
          rows={3}
          placeholder={"pool.ntp.org\ntime.google.com"}
          disabled={!ntpEnabled}
        />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-[var(--text-muted)]">{t("settings.ntpDrift")}:</span>
          <code
            className={
              timeStatus.data?.clock && !timeStatus.data.clock.ok ? "text-[var(--danger,#dc2626)]" : "text-[var(--text)]"
            }
          >
            {(() => {
              const c = timeStatus.data?.clock;
              if (!c) return t("settings.ntpNotChecked");
              if (c.error) return `${t("settings.ntpFailed")}: ${c.error}`;
              if (c.offsetMs === null) return t("settings.ntpOff");
              const sign = c.offsetMs > 0 ? "+" : "";
              return `${sign}${c.offsetMs} ms · ${c.server} · ${fmtDateTime(c.checkedAt)}${c.ok ? "" : ` · ${t("settings.ntpTooFar")}`}`;
            })()}
          </code>
          <Button
            type="button"
            disabled={!ntpEnabled}
            pending={actions.isPending("ntp-check")}
            onClick={() => {
              void actions.run("ntp-check", async () => {
                try {
                  const c = await api.post<TimeStatus["clock"]>("/api/v1/admin/time/check", {
                    servers: splitList(ntpServers),
                  });
                  qc.setQueryData<TimeStatus | undefined>(["admin-time"], (old) => (old ? { ...old, clock: c } : old));
                  if (c?.error) toast.error(`${t("settings.ntpFailed")}: ${c.error}`);
                  else toast.success(t("settings.ntpChecked"));
                } catch (e) {
                  toast.error((e as Error).message);
                }
              });
            }}
          >
            {t("settings.ntpCheck")}
          </Button>
        </div>
      </SectionCard>
      <SectionCard title={t("settings.stunSection")} icon={Globe} tone="cyan" className="space-y-4">
        <Checkbox
          checked={stunEnabled}
          onCheckedChange={setStunEnabled}
          label={t("settings.stunEnabled")}
        />
        <p className="text-xs text-[var(--text-muted)]">{t("settings.stunHint")}</p>
        <TextAreaField
          label={t("settings.stunServers")}
          value={stunServers}
          onChange={(e) => setStunServers(e.target.value)}
          rows={4}
          placeholder={"stun.l.google.com:19302\nstun.cloudflare.com:3478"}
          disabled={!stunEnabled}
        />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-[var(--text-muted)]">{t("settings.stunDiscovered")}:</span>
          <code className="text-[var(--text)]">
            {externalIp.data?.ip || "—"}
            {externalIp.data?.source ? ` (${externalIp.data.source})` : ""}
          </code>
          <Button
            type="button"
            disabled={!stunEnabled}
            pending={actions.isPending("stun-refresh")}
            onClick={() => {
              void actions.run("stun-refresh", async () => {
                try {
                  const info = await api.get<ExternalIpInfo>(
                    "/api/v1/admin/network/external-ip?refresh=1",
                  );
                  qc.setQueryData(["external-ip"], info);
                  toast.success(t("settings.stunRefreshOk"));
                } catch (e) {
                  toast.error((e as Error).message);
                }
              });
            }}
          >
            {t("settings.stunRefresh")}
          </Button>
        </div>
      </SectionCard>
      <SectionCard title={t("settings.company")} icon={Building2} tone="blue" className="space-y-4">
        <TextField label={t("settings.company")} value={companyName} onChange={(e) => setCompanyName(e.target.value)} />
        <SelectField
          label={t("settings.queueLanguage")}
          value={defaultLocale}
          onValueChange={(next) => setDefaultLocale(next === "tr" ? "tr" : "en")}
          hint={t("settings.queueLanguageHint")}
          options={[
            { value: "tr", label: "Türkçe" },
            { value: "en", label: "English" },
          ]}
        />
        <TextField
          label={t("settings.retention")}
          type="number"
          value={retention}
          onChange={(e) => setRetention(Number(e.target.value))}
        />
        <Checkbox checked={kvkk} onCheckedChange={setKvkk} label={tr("KVKK announcement")} />
        <SelectField
          label={tr("KVKK prompt")}
          value={kvkkPromptId}
          onValueChange={setKvkkPromptId}
          options={[
            { value: "", label: tr("Beep (default)") },
            ...(prompts.data ?? [])
              .filter((p) => p.source !== "cache")
              .map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
        {prompts.isSuccess && !(prompts.data ?? []).some((p) => p.source !== "cache") && (
          <p className="text-xs text-[var(--text-muted)]">
            {tr("No saved prompts yet. Create one from text (TTS) or upload a file on the")}{" "}
            <Link to="/prompts" className="font-medium text-[var(--accent)] underline">
              {tr("Prompts")}
            </Link>{" "}
            {tr("page; it then appears in this list.")}
          </p>
        )}
        <SelectField
          label={tr("Hold music")}
          value={holdMusicClass}
          onValueChange={setHoldMusicClass}
          hint={tr("The other party hears this when a phone presses hold.")}
          options={[
            { value: "", label: tr("Built-in tone") },
            ...(moh.data ?? []).map((m) => ({ value: m.name, label: m.name })),
          ]}
        />
        <p className="text-xs text-[var(--text-muted)]">
          {tr("Upload the file on the")}{" "}
          <Link to="/moh" className="font-medium text-[var(--accent)] underline">
            {tr("Hold music files")}
          </Link>{" "}
          {tr("page, then pick that class here.")}
        </p>
        <SelectField
          label={tr("IVR TTS model")}
          icon={AudioLines}
          value={ttsVoice}
          onValueChange={setTtsVoice}
          options={SPEECH_VOICES.map((v) => ({
            value: v.value,
            label: `${v.label}${v.value === "ema-lightning" ? ` — ${tr("Turkish offline")}` : ""}`,
          }))}
        />
        <Checkbox
          checked={ttsVoiceApplyAll}
          onCheckedChange={setTtsVoiceApplyAll}
          label={tr("Use this model for greetings left on system default")}
        />
        <p className="text-xs text-[var(--text-muted)]">
          {tr("A voice chosen on a greeting is what the caller hears. System default uses this model. EMA is Turkish-only.")}
        </p>
        <TextField
          label={tr("TTS cache retention (days)")}
          type="number"
          min={1}
          max={90}
          value={String(ttsCacheRetentionDays)}
          onChange={(e) =>
            setTtsCacheRetentionDays(Math.min(90, Math.max(1, Number(e.target.value) || 7)))
          }
        />
        <p className="text-xs text-[var(--text-muted)]">
          {tr("Dynamic IVR speech (announce/menu) is cached as WAV and listed under Prompts. Entries auto-delete after this many days.")}
        </p>
        <TextField
          label={tr("Allowed countries (ISO, comma — e.g. TR,DE or ALL)")}
          value={countries}
          onChange={(e) => setCountries(e.target.value)}
        />
        <TextField
          label={tr("Blocked countries (ISO, comma — e.g. IR,SY)")}
          value={blockedCountries}
          onChange={(e) => setBlockedCountries(e.target.value)}
        />
        <p className="text-xs text-[var(--text-muted)]">
          {tr("Prefer the chip picker on SIP providers for country allow/block.")}
        </p>
        <div className="grid grid-cols-2 gap-3">
          <TextField
            label={tr("Daily limit (min)")}
            type="number"
            value={daily}
            onChange={(e) => setDaily(Number(e.target.value))}
          />
          <TextField
            label={tr("Monthly limit (min)")}
            type="number"
            value={monthly}
            onChange={(e) => setMonthly(Number(e.target.value))}
          />
        </div>
        <Checkbox checked={blockAnon} onCheckedChange={setBlockAnon} label={tr("Block anonymous inbound")} />
        <TextField
          label={tr("Max outbound calls / hour / extension")}
          type="number"
          value={maxPerHour}
          onChange={(e) => setMaxPerHour(Number(e.target.value))}
        />
        <TextField
          label={tr("Recording archive path (local/NAS mount)")}
          value={archivePath}
          onChange={(e) => setArchivePath(e.target.value)}
          placeholder="/data/archive"
        />
        <TextField
          label={tr("Recording archive SFTP")}
          value={archiveSftp}
          onChange={(e) => setArchiveSftp(e.target.value)}
          placeholder="sftp://user:pass@host:22/recordings"
        />
        <div className="flex flex-wrap gap-2">
          <Button
            variant="solid"
            type="button"
            pending={save.isPending}
            onClick={() => {
              if (!save.isPending) save.mutate();
            }}
          >
            {t("common.save")}
          </Button>
          <Button
            type="button"
            pending={actions.isPending("archive")}
            onClick={() => {
              void actions.run("archive", async () => {
                try {
                  const r = await api.post<{ ok: boolean; archived: number }>("/api/v1/admin/archive/run", {});
                  toast.success(tr("Archived {{v0}} recording(s)", { v0: r.archived }));
                } catch (e) {
                  toast.error((e as Error).message);
                }
              });
            }}
          >
            {tr("Run archive now")}
          </Button>
          <Button
            type="button"
            disabled={!archiveSftp}
            pending={actions.isPending("sftp")}
            onClick={() => {
              void actions.run("sftp", async () => {
                try {
                  const r = await api.post<{ ok: boolean; error?: string }>("/api/v1/admin/archive/test-sftp", {
                    uri: archiveSftp || undefined,
                  });
                  if (r.ok) toast.success(tr("SFTP OK"));
                  else toast.error(r.error ?? tr("SFTP failed"));
                } catch (e) {
                  toast.error((e as Error).message);
                }
              });
            }}
          >
            {tr("Test SFTP")}
          </Button>
        </div>
      </SectionCard>

      <SectionCard title={tr("Security / IP")} icon={Shield} tone="cyan" className="space-y-4">
        <p className="text-xs text-[var(--text-muted)]">
          {tr("Your IP:")} <code className="font-mono">{secStatus.data?.clientIp ?? "…"}</code>
          {" · "}
          {secStatus.data?.fail2banHint}
        </p>
        <TextAreaField
          label={tr("Admin IP allowlist (comma/CIDR, empty=all — applies to all admin API)")}
          className="font-mono text-sm"
          rows={2}
          value={ipAllow}
          onChange={(e) => setIpAllow(e.target.value)}
          placeholder="203.0.113.0/24,192.168.1.10"
        />
        <TextAreaField
          label={tr("Portal IP allowlist (empty=open for remote softphones)")}
          className="font-mono text-sm"
          rows={2}
          value={portalIpAllow}
          onChange={(e) => setPortalIpAllow(e.target.value)}
        />
        <TextAreaField
          label={tr("SIP IP allowlist (empty=open; when set, only these + LOCAL_NETS + trunks may REGISTER)")}
          className="font-mono text-sm"
          rows={2}
          value={sipIpAllow}
          onChange={(e) => setSipIpAllow(e.target.value)}
          placeholder="203.0.113.0/24"
        />
        <TextAreaField
          label={tr("SIP IP denylist")}
          className="font-mono text-sm"
          rows={2}
          value={sipIpDeny}
          onChange={(e) => setSipIpDeny(e.target.value)}
        />
        <div className="grid grid-cols-2 gap-3">
          <TextField
            label={tr("Login max retries")}
            type="number"
            min={3}
            max={50}
            value={loginMaxRetry}
            onChange={(e) => setLoginMaxRetry(Number(e.target.value))}
          />
          <TextField
            label={tr("Login ban (minutes)")}
            type="number"
            min={1}
            max={1440}
            value={loginBanMin}
            onChange={(e) => setLoginBanMin(Number(e.target.value))}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="solid"
            type="button"
            pending={save.isPending}
            onClick={() => {
              if (!save.isPending) save.mutate();
            }}
          >
            {tr("Save security settings")}
          </Button>
          <Button
            type="button"
            pending={actions.isPending("fw-nftables")}
            onClick={() =>
              void actions.run("fw-nftables", () =>
                downloadFirewall("nftables", "monosip-nftables.conf").catch((e) => toast.error((e as Error).message)),
              )
            }
          >
            {tr("Download nftables")}
          </Button>
          <Button
            type="button"
            pending={actions.isPending("fw-ufw")}
            onClick={() =>
              void actions.run("fw-ufw", () =>
                downloadFirewall("ufw", "monosip-ufw.sh").catch((e) => toast.error((e as Error).message)),
              )
            }
          >
            {tr("Download ufw script")}
          </Button>
        </div>

        <h3 className="pt-2 text-sm font-medium">{tr("Active bans")}</h3>
        <div className="toolbar">
          <TextField
            label={tr("IP to ban")}
            className="max-w-[12rem] font-mono text-sm"
            value={banIp}
            onChange={(e) => setBanIp(e.target.value)}
          />
          <TextField
            label={tr("Reason")}
            className="max-w-[14rem] text-sm"
            value={banReason}
            onChange={(e) => setBanReason(e.target.value)}
          />
          <Button
            variant="solid" color="red"
            type="button"
            onClick={() => {
              void api
                .post("/api/v1/admin/security/bans", {
                  ip: banIp.trim(),
                  reason: banReason || undefined,
                  expiresMinutes: loginBanMin,
                })
                .then(() => {
                  setBanIp("");
                  setBanReason("");
                  toast.success(tr("Banned"));
                  void qc.invalidateQueries({ queryKey: ["security-bans"] });
                })
                .catch((e) => toast.error(String(e)));
            }}
          >
            {tr("Ban IP")}
          </Button>
        </div>
        {bans.isError ? (
          <LoadError onRetry={() => void bans.refetch()} />
        ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="text-[var(--text-muted)]">
              <th className="py-1">{tr("IP")}</th>
              <th>{tr("Source")}</th>
              <th>{tr("Expires")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(bans.data?.bans ?? []).map((b) => (
              <tr key={b.id} className="border-t border-[var(--border)]">
                <td className="py-1 font-mono text-xs">{b.ip}</td>
                <td>{b.source}</td>
                <td className="text-xs">
                  {b.expiresAt ? fmtDateTime(b.expiresAt) : tr("permanent")}
                </td>
                <td>
                  <Button
                    className="text-xs"
                    type="button"
                    onClick={() => {
                      void api
                        .delete(`/api/v1/admin/security/bans/${b.id}`)
                        .then(() => {
                          toast.success(tr("Unbanned"));
                          void qc.invalidateQueries({ queryKey: ["security-bans"] });
                        })
                        .catch((e) => toast.error(String(e)));
                    }}
                  >
                    {tr("Remove")}
                  </Button>
                </td>
              </tr>
            ))}
            {(bans.data?.memoryBans ?? []).map((m) => (
              <tr key={`mem-${m.ip}`} className="border-t border-[var(--border)] opacity-80">
                <td className="py-1 font-mono text-xs">{m.ip}</td>
                <td>{m.source} {tr("(memory)")}</td>
                <td className="text-xs">{fmtDateTime(m.expiresAt)}</td>
                <td />
              </tr>
            ))}
            {!bans.data?.bans?.length && !bans.data?.memoryBans?.length && (
              <tr>
                <td colSpan={4} className="py-2 text-[var(--text-muted)]">
                  {tr("No active bans")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
        )}
      </SectionCard>

      <SectionCard title={tr("SMTP / daily reports")} icon={Mail} tone="blue" className="space-y-3">
        {!smtpHost || !smtpTo ? (
          <p className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            {tr("SMTP incomplete: daily and monthly reports are only written to the log until the SMTP server and the report recipient are set.")}
          </p>
        ) : (
          <p className="text-xs text-[var(--text-muted)]">{tr("Reports will be emailed when the nightly job runs.")}</p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label={tr("SMTP server")} value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} />
          <TextField
            label={tr("Port")}
            type="number"
            value={smtpPort}
            onChange={(e) => setSmtpPort(Number(e.target.value))}
          />
          <TextField label={tr("User name")} value={smtpUser} onChange={(e) => setSmtpUser(e.target.value)} />
          <TextField
            label={tr("Password")}
            type="password"
            value={smtpPassword}
            onChange={(e) => setSmtpPassword(e.target.value)}
          />
          <TextField label={tr("Report recipient")} value={smtpTo} onChange={(e) => setSmtpTo(e.target.value)} />
          <TextField label={tr("Sender address")} value={emailFrom} onChange={(e) => setEmailFrom(e.target.value)} />
        </div>
        <Button
          variant="solid"
          type="button"
          pending={save.isPending}
          onClick={() => {
            if (!save.isPending) save.mutate();
          }}
        >
          {t("common.save")}
        </Button>
      </SectionCard>

      <SectionCard title={t("settings.passwordTitle")} icon={KeyRound} tone="coral" className="space-y-3">
        <p className="text-sm text-[var(--text-muted)]">{t("settings.passwordBlurb")}</p>
        <TextField
          label={t("auth.email")}
          type="email"
          autoComplete="username"
          value={signInEmail}
          onChange={(e) => setSignInEmail(e.target.value)}
        />
        <div className="grid gap-3 sm:grid-cols-3">
          <TextField
            label={t("settings.currentPassword")}
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
          />
          <TextField
            label={t("settings.newPassword")}
            type="password"
            autoComplete="new-password"
            hint={t("settings.passwordHint")}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
          <TextField
            label={t("settings.confirmPassword")}
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />
        </div>
        <Button
          variant="solid"
          type="button"
          pending={changePassword.isPending}
          disabled={
            !currentPassword ||
            !emailOk ||
            (!emailChanged && !newPassword) ||
            (!!newPassword && (newPassword.length < 8 || !confirmPassword))
          }
          onClick={() => {
            if (changePassword.isPending) return;
            if (newPassword !== confirmPassword) {
              toast.error(t("settings.passwordMismatch"));
              return;
            }
            changePassword.mutate();
          }}
        >
          {t("settings.saveSignIn")}
        </Button>
      </SectionCard>

      <SectionCard
        title={t("settings.totpTitle")}
        icon={ShieldCheck}
        tone="coral"
        className="space-y-4"
        actions={
          <span className={`badge ${totpStatus.data?.enabled ? "badge-ok" : ""}`}>
            {totpStatus.data?.enabled ? t("settings.totpOn") : t("settings.totpOff")}
          </span>
        }
      >
        <p className="text-sm text-[var(--text-muted)]">{t("settings.totpBlurb")}</p>

        {!qr && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="solid"
              type="button"
              pending={actions.isPending("totp-setup")}
              onClick={() =>
                void actions.run("totp-setup", () => setupTotp().catch((e) => toast.error(String(e))))
              }
            >
              {totpStatus.data?.enabled ? t("settings.totpRotate") : t("settings.totpSetup")}
            </Button>
          </div>
        )}

        {qr && (
          <div className="grid gap-5 sm:grid-cols-[auto_1fr] sm:items-start">
            <div className="flex justify-center rounded-lg border border-[var(--border)] bg-[var(--bg-soft)] p-3">
              <img src={qr} alt="TOTP QR" className="h-44 w-44" />
            </div>
            <div className="space-y-3">
              <ol className="list-decimal space-y-1 pl-5 text-sm text-[var(--text-muted)]">
                <li>{t("settings.totpStepScan")}</li>
                <li>{t("settings.totpStepApple")}</li>
                <li>{t("settings.totpStepCode")}</li>
              </ol>
              {otpauth ? (
                <Button asChild variant="solid">
                  <a href={otpauth} onClick={() => toast.message(t("settings.totpAppleOpened"))}>
                    {t("settings.totpAddApple")}
                  </a>
                </Button>
              ) : null}
              {totpSecret ? (
                <div>
                  <div className="mb-1 text-xs text-[var(--text-muted)]">{t("settings.totpManual")}</div>
                  <code className="block break-all rounded border border-[var(--border)] bg-[var(--bg-soft)] px-3 py-2 font-mono text-sm tracking-wider">
                    {totpSecret}
                  </code>
                  <Button
                    className="mt-2"
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(totpSecret).then(
                        () => toast.success(t("settings.totpCopied")),
                        () => toast.error(tr("Copy failed")),
                      );
                    }}
                  >
                    {t("settings.totpCopy")}
                  </Button>
                </div>
              ) : null}
              <div className="flex flex-wrap items-end gap-2 pt-1">
                <TextField
                  label={t("settings.totpCode")}
                  className="max-w-[10rem] font-mono tracking-widest"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={8}
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\s/g, ""))}
                  placeholder="000000"
                />
                <Button
                  variant="solid"
                  type="button"
                  disabled={totpCode.trim().length < 6}
                  pending={actions.isPending("totp-enable")}
                  onClick={() =>
                    void actions.run("totp-enable", () => enableTotp().catch((e) => toast.error(String(e))))
                  }
                >
                  {t("settings.totpEnable")}
                </Button>
                <Button
                  type="button"
                  onClick={() => {
                    setQr(null);
                    setTotpSecret(null);
                    setOtpauth(null);
                    setTotpCode("");
                  }}
                >
                  {t("common.cancel", { defaultValue: "Cancel" })}
                </Button>
              </div>
            </div>
          </div>
        )}

        {totpStatus.data?.enabled && !qr ? (
          <div className="flex flex-wrap items-end gap-2 border-t border-[var(--border)] pt-4">
            <TextField
              label={t("settings.totpCode")}
              className="max-w-[10rem] font-mono tracking-widest"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={8}
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value.replace(/\s/g, ""))}
              placeholder="000000"
            />
            <Button
              variant="solid" color="red"
              type="button"
              pending={actions.isPending("totp-disable")}
              onClick={() =>
                void actions.run("totp-disable", () => disableTotp().catch((e) => toast.error(String(e))))
              }
            >
              {t("settings.totpDisable")}
            </Button>
          </div>
        ) : null}
      </SectionCard>

      <div className="flex flex-wrap gap-3">
        <Button
          type="button"
          pending={reload.isPending}
          onClick={() => {
            if (!reload.isPending) reload.mutate();
          }}
        >
          <RefreshCw size={16} />
          {t("settings.reload")}
        </Button>
        <Button
          type="button"
          pending={actions.isPending("backup")}
          onClick={() =>
            void actions.run("backup", () => downloadBackup().catch((e) => toast.error(String(e))))
          }
        >
          {t("settings.backup")}
        </Button>
        <Button asChild pending={actions.isPending("restore")}>
          <label>
          {tr("Restore backup")}
          <input
            type="file"
            accept="application/json,.json"
            className="hidden"
            disabled={actions.isPending("restore")}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) {
                void actions.run("restore", () =>
                  restoreBackup(f).catch((err) => toast.error((err as Error).message)),
                );
              }
            }}
          />
          </label>
        </Button>
      </div>

      <SectionCard title={tr("Audit log")} icon={ScrollText} tone="cyan" flush>
        {audit.isError ? (
          <LoadError onRetry={() => void audit.refetch()} />
        ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{tr("When")}</th>
              <th>{tr("Action")}</th>
              <th>{tr("Object")}</th>
            </tr>
          </thead>
          <tbody>
            {(audit.data ?? []).length === 0 ? (
              <tr>
                <td colSpan={3} className="text-[var(--text-muted)]">
                  {tr("No audit events yet.")}
                </td>
              </tr>
            ) : (
              audit.data?.slice(0, 40).map((a) => (
                <tr key={a.id}>
                  <td>{fmtDateTime(a.at)}</td>
                  <td>{a.action}</td>
                  <td className="font-mono text-xs">{a.objectId ?? "—"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        )}
      </SectionCard>
    </div>
  );
}
