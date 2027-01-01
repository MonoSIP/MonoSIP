import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { KeyRound, Languages, LogOut, Mic, Moon, PhoneForwarded, UserCog, Voicemail, Volume2 } from "lucide-react";
import { api } from "../../lib/api";
import { signOut } from "../../components/AppBrand";
import { useNavigate } from "react-router-dom";
import { usePhoneOptional } from "../../lib/phone-context";
import { useStore } from "../../store";
import { setAppLocale, tr } from "../../i18n";
import { Button, PageHeader, SectionCard, Segmented, SelectField, TextAreaField, TextField, usePendingAction } from "../../components/ui";

type Fwd = {
  id?: string;
  condition: string;
  ringSeconds: number;
  destType: string;
  destId: string | null;
};

const DEVICE_KEY = "monosip.audioDevices";
/** The API's answer to a wrong current password; shown in the user's language. */
const WRONG_CURRENT_PASSWORD = "Current password is incorrect";

/** Extension numbers are 2-6 digits; anything else can never be a forward target. */
const EXTENSION_NUMBER = /^\d{2,6}$/;
/** An outside number: optional +, then enough digits to be dialable. */
const EXTERNAL_NUMBER = /^\+?\d{3,20}$/;

/** A rule set by the administrator stores the target's id instead of its number. */
const STORED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The target as it is sent: numbers are often pasted with spaces, dashes or brackets. */
function forwardTarget(rule: Fwd): string | null {
  const raw = (rule.destId ?? "").trim();
  if (STORED_ID.test(raw)) return raw;
  return raw.replace(/[\s\-().]/g, "") || null;
}

function conditionLabel(condition: string): string {
  return condition === "noanswer" ? tr("No answer") : condition === "chanunavail" ? tr("Unavailable") : tr("Busy");
}

/**
 * Why the rules cannot be sent, or null when they can. Checked here so the user
 * is told which rule is wrong instead of saving a forward that goes nowhere.
 */
function forwardingProblem(rules: Fwd[]): string | null {
  for (const rule of rules) {
    const name = conditionLabel(rule.condition);
    const target = forwardTarget(rule) ?? "";
    // An id was picked by the administrator from a list; the server checks it still exists.
    const typed = !STORED_ID.test(target);
    if (typed && rule.destType === "extension" && !EXTENSION_NUMBER.test(target)) {
      return tr("{{rule}}: enter an extension number (2 to 6 digits)", { rule: name });
    }
    if (typed && rule.destType === "external" && !EXTERNAL_NUMBER.test(target)) {
      return tr("{{rule}}: enter a phone number (digits only, at least 3)", { rule: name });
    }
    // Only the no-answer rule shows its ring time, so only that one can be corrected here.
    if (
      rule.condition === "noanswer" &&
      (!Number.isInteger(rule.ringSeconds) || rule.ringSeconds < 5 || rule.ringSeconds > 120)
    ) {
      return tr("{{rule}}: ring seconds must be between 5 and 120", { rule: name });
    }
  }
  return null;
}

/** The API refuses a rule in English; the refusals it is known to give are shown in the user's language. */
function forwardingError(message: string): string {
  const known: Record<string, string> = {
    "Forward number is required": tr("Forward number is required"),
    "Forward target extension does not exist": tr("Forward target extension does not exist"),
    "Cannot forward calls to your own extension": tr("Cannot forward calls to your own extension"),
    "Mobile/external forward not allowed for this extension": tr("Mobile/external forward not allowed for this extension"),
  };
  return known[message] ?? message;
}

export function MySettingsPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const setActor = useStore((s) => s.setActor);
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);
  const phoneState = usePhoneOptional();
  const actions = usePendingAction();
  const qc = useQueryClient();
  const [lang, setLangState] = useState(() => (i18n?.language || "en").slice(0, 2));
  const [password, setPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [greet, setGreet] = useState("");
  const [greetVoice, setGreetVoice] = useState("female");
  const [greetLang, setGreetLang] = useState<"en" | "tr">("tr");
  const [fwds, setFwds] = useState<Fwd[]>([
    { condition: "noanswer", ringSeconds: 20, destType: "voicemail", destId: null },
    { condition: "busy", ringSeconds: 5, destType: "voicemail", destId: null },
    { condition: "chanunavail", ringSeconds: 5, destType: "voicemail", destId: null },
  ]);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState("");
  const [speakerId, setSpeakerId] = useState("");
  const [ringId, setRingId] = useState("");

  const forwarding = useQuery({
    queryKey: ["forwarding"],
    queryFn: () => api.get<Fwd[]>("/api/v1/me/forwarding"),
  });
  const me = useQuery({
    queryKey: ["me"],
    queryFn: () =>
      api.get<{
        dnd: boolean;
        mobileForwardAllowed?: boolean;
        voicemailGreeting?: string;
        voicemailGreetingVoice?: string;
        voicemailGreetingLang?: string;
      }>("/api/v1/me"),
  });

  useEffect(() => {
    if (!forwarding.data?.length) return;
    const byCond = new Map(forwarding.data.map((f) => [f.condition, f]));
    setFwds((prev) =>
      prev.map((p) => {
        const hit = byCond.get(p.condition);
        return hit
          ? {
              condition: hit.condition,
              ringSeconds: hit.ringSeconds,
              destType: hit.destType,
              destId: hit.destId,
            }
          : p;
      }),
    );
  }, [forwarding.data]);

  useEffect(() => {
    if (!me.data) return;
    setGreet(me.data.voicemailGreeting ?? "");
    setGreetVoice(me.data.voicemailGreetingVoice || "female");
    setGreetLang(me.data.voicemailGreetingLang === "en" ? "en" : "tr");
  }, [me.data]);

  useEffect(() => {
    void (async () => {
      let saved: { mic?: string; speaker?: string; ring?: string } = {};
      try {
        saved = JSON.parse(localStorage.getItem(DEVICE_KEY) ?? "{}") as typeof saved;
      } catch {
        /* ignore */
      }
      try {
        // Only needed to unlock device labels; release the mic right away so the
        // browser's recording indicator does not stay on while this page is open.
        const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
        probe.getTracks().forEach((track) => track.stop());
        const all = await navigator.mediaDevices.enumerateDevices();
        const inDevs = all.filter((d) => d.kind === "audioinput");
        const outDevs = all.filter((d) => d.kind === "audiooutput");
        setInputs(inDevs);
        setOutputs(outDevs);
        const mic = saved.mic && inDevs.some((d) => d.deviceId === saved.mic) ? saved.mic : "";
        const speaker =
          saved.speaker && outDevs.some((d) => d.deviceId === saved.speaker) ? saved.speaker : "";
        const ring = saved.ring && outDevs.some((d) => d.deviceId === saved.ring) ? saved.ring : "";
        setMicId(mic);
        setSpeakerId(speaker);
        setRingId(ring);
        if (mic !== saved.mic || speaker !== saved.speaker || ring !== saved.ring) {
          localStorage.setItem(DEVICE_KEY, JSON.stringify({ mic, speaker, ring }));
        }
      } catch {
        toast.error(t("portal.micPermission"));
      }
    })();
  }, []);

  function saveDevices() {
    // Every ID here is already one of the listed devices (or "" for the default):
    // the load effect drops saved IDs that vanished, and the selects only offer
    // listed devices, so nothing stale can reach the softphone.
    const next = { mic: micId, speaker: speakerId, ring: ringId };
    localStorage.setItem(DEVICE_KEY, JSON.stringify(next));
    void phoneState?.phone.loadPreferredDevices();
    toast.success(t("portal.devicesSaved"));
  }

  const savePass = useMutation({
    mutationFn: () => api.patch("/api/v1/me/password", { currentPassword, password }),
    onSuccess: () => {
      toast.success(tr("Password changed"));
      setPassword("");
      setCurrentPassword("");
      const live = phoneState?.phone;
      if (!live || phoneState?.inCall) return;
      void api
        .get<{
          extension: string;
          password: string;
          domain: string;
          websocketUrl?: string;
          displayName: string;
        }>("/api/v1/me/sip-credentials")
        .then((creds) => live.connect(creds))
        .catch((e: Error) => toast.error(e.message));
    },
    onError: (e: Error) =>
      toast.error(e.message === WRONG_CURRENT_PASSWORD ? tr("Current password is incorrect") : e.message),
  });

  const saveGreet = useMutation({
    mutationFn: () =>
      api.put("/api/v1/me/voicemail-greeting", {
        text: greet,
        voice: greetVoice,
        language: greetVoice === "ema-lightning" ? "tr" : greetLang,
      }),
    onSuccess: () => {
      toast.success(t("portal.greetingSaved"));
      void qc.invalidateQueries({ queryKey: ["me"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const saveFwd = useMutation({
    mutationFn: () =>
      api.put(
        "/api/v1/me/forwarding",
        fwds.map((f) => ({
          condition: f.condition,
          ringSeconds: f.ringSeconds,
          destType: f.destType,
          destId: forwardTarget(f),
        })),
      ),
    onSuccess: () => {
      toast.success(tr("Forwarding saved"));
      void qc.invalidateQueries({ queryKey: ["forwarding"] });
    },
    onError: (e: Error) => toast.error(forwardingError(e.message)),
  });

  function submitFwd() {
    const problem = forwardingProblem(fwds);
    if (problem) {
      toast.error(problem);
      return;
    }
    saveFwd.mutate();
  }

  function patchFwd(condition: string, patch: Partial<Fwd>) {
    setFwds((prev) => prev.map((f) => (f.condition === condition ? { ...f, ...patch } : f)));
  }

  function setLang(next: "en" | "tr") {
    setAppLocale(next);
    setLangState(next);
  }

  return (
    <div className="space-y-4">
      <PageHeader icon={UserCog} title={t("nav.mySettings")} tone="cyan" />
      <div className="settings-columns">
      <div className="settings-columns-side">
      <div className="space-y-4 md:hidden">
      <SectionCard title={t("common.language")} icon={Languages} tone="cyan">
        <div className="grid grid-cols-2 gap-2">
          <Button
            variant={lang === "tr" ? "solid" : "soft"}
            type="button"
            onClick={() => setLang("tr")}
          >
            Türkçe
          </Button>
          <Button
            variant={lang === "en" ? "solid" : "soft"}
            type="button"
            onClick={() => setLang("en")}
          >
            English
          </Button>
        </div>
      </SectionCard>
      <SectionCard title={t("portal.darkMode")} icon={Moon} tone="cyan">
        <Button
          variant={theme === "dark" ? "solid" : "soft"}
          type="button"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        >
          {t("portal.darkMode")}: {theme === "dark" ? t("common.enabled") : t("common.disabled")}
        </Button>
      </SectionCard>
      <SectionCard title={t("common.logout")} icon={LogOut} tone="cyan">
        <Button
          type="button"
          variant="solid"
          pending={actions.isPending("logout")}
          onClick={() => void actions.run("logout", () => signOut(navigate, setActor))}
        >
          <LogOut size={16} aria-hidden />
          {t("common.logout")}
        </Button>
      </SectionCard>
      </div>
      <SectionCard title={t("auth.password")} icon={KeyRound} tone="cyan">
        <TextField
          label={tr("Current password")}
          icon={KeyRound}
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
        />
        <TextField
          label={tr("New password")}
          icon={KeyRound}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <div className="settings-save">
          <Button
            variant="solid"
            type="button"
            pending={savePass.isPending}
            disabled={password.length < 8 || !currentPassword}
            // disabled/pending above already block a short or in-flight save.
            onClick={() => savePass.mutate()}
          >
            {t("common.save")}
          </Button>
        </div>
      </SectionCard>
      <SectionCard title={tr("Call forwarding")} icon={PhoneForwarded} tone="cyan">
        <div className="space-y-3">
        {fwds.map((fwd) => (
          <div key={fwd.condition} className="space-y-2 rounded border border-[var(--border)] p-3">
            <div className="text-sm font-medium">{conditionLabel(fwd.condition)}</div>
            <SelectField
              label={tr("Destination")}
              value={fwd.destType}
              onValueChange={(next) =>
                patchFwd(fwd.condition, {
                  destType: next,
                  destId: next === "voicemail" || next === "hangup" ? null : fwd.destId,
                })
              }
              options={[
                { value: "voicemail", label: tr("Voicemail") },
                { value: "extension", label: tr("Extension") },
                { value: "hangup", label: tr("Hangup") },
                ...(me.data?.mobileForwardAllowed ? [{ value: "external", label: tr("Mobile / external") }] : []),
              ]}
            />
            {(fwd.destType === "extension" || fwd.destType === "external") && (
              <TextField
                label={fwd.destType === "external" ? tr("Mobile number") : tr("Extension number")}
                placeholder={fwd.destType === "external" ? tr("Mobile number") : tr("Extension number")}
                inputMode="tel"
                value={fwd.destId ?? ""}
                onChange={(e) => patchFwd(fwd.condition, { destId: e.target.value })}
              />
            )}
            {fwd.condition === "noanswer" && (
              <TextField
                label={tr("Ring seconds")}
                type="number"
                value={String(fwd.ringSeconds)}
                onChange={(e) => patchFwd(fwd.condition, { ringSeconds: Number(e.target.value) })}
              />
            )}
          </div>
        ))}
        </div>
        {/* The rule cards carry no bottom margin of their own, unlike plain fields. */}
        <div className="settings-save mt-3">
          <Button
            variant="solid"
            type="button"
            pending={saveFwd.isPending}
            // pending disables the button, so a second save cannot start.
            onClick={submitFwd}
          >
            {tr("Save forwarding")}
          </Button>
        </div>
      </SectionCard>
      </div>
      <div className="settings-columns-side">
      <SectionCard title={t("portal.voicemailGreeting")} icon={Voicemail} tone="cyan">
        <p className="text-xs text-[var(--text-muted)]">{t("portal.greetingHint")}</p>
        <TextAreaField
          label={t("portal.greetingText")}
          rows={3}
          maxLength={500}
          value={greet}
          onChange={(e) => setGreet(e.target.value)}
        />
        <SelectField
          label={t("portal.greetingVoice")}
          value={greetVoice}
          onValueChange={(next) => {
            setGreetVoice(next);
            if (next === "ema-lightning") setGreetLang("tr");
          }}
          options={[
            { value: "female", label: t("portal.voiceFemale") },
            { value: "male", label: t("portal.voiceMale") },
            { value: "ema-lightning", label: t("portal.voiceEma") },
          ]}
        />
        <div className="space-y-1">
          <span className="field-label">{t("portal.greetingLang")}</span>
          <Segmented
            aria-label={t("portal.greetingLang")}
            value={greetLang}
            onValueChange={setGreetLang}
            options={[
              { value: "tr", label: "Türkçe" },
              { value: "en", label: "English", disabled: greetVoice === "ema-lightning" },
            ]}
          />
        </div>
        {saveGreet.isPending ? (
          // Speech synthesis takes several seconds; say so, or the page looks stuck.
          <p role="status" className="text-xs text-[var(--text-muted)]">
            {t("portal.greetingGenerating")}
          </p>
        ) : null}
        <div className="settings-save">
          <Button
            variant="solid"
            type="button"
            pending={saveGreet.isPending}
            // pending disables the button, so the greeting is not generated twice.
            onClick={() => saveGreet.mutate()}
          >
            {saveGreet.isPending ? t("portal.greetingSaving") : t("common.save")}
          </Button>
        </div>
      </SectionCard>
      <SectionCard title={t("portal.audioDevices")} icon={Mic} tone="cyan">
        <SelectField
          label={t("portal.microphone")}
          icon={Mic}
          value={micId}
          onValueChange={setMicId}
          options={[
            { value: "", label: t("portal.systemDefault") },
            ...inputs.map((d) => ({ value: d.deviceId, label: d.label || d.deviceId.slice(0, 8) })),
          ]}
        />
        <SelectField
          label={t("portal.speaker")}
          icon={Volume2}
          value={speakerId}
          onValueChange={setSpeakerId}
          options={[
            { value: "", label: t("portal.systemDefault") },
            ...outputs.map((d) => ({ value: d.deviceId, label: d.label || d.deviceId.slice(0, 8) })),
          ]}
        />
        <SelectField
          label={t("portal.ringtoneOutput")}
          icon={Volume2}
          value={ringId}
          onValueChange={setRingId}
          options={[
            { value: "", label: t("portal.sameAsSpeaker") },
            ...outputs.map((d) => ({ value: d.deviceId, label: d.label || d.deviceId.slice(0, 8) })),
          ]}
        />
        <div className="settings-save">
          <Button variant="solid" type="button" onClick={saveDevices}>
            {t("common.save")}
          </Button>
        </div>
      </SectionCard>
      </div>
      </div>
    </div>
  );
}
