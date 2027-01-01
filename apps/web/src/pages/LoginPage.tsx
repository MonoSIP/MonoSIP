import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { KeyRound, Languages, Mail, Moon, Phone, Shield, Smartphone, Sun } from "lucide-react";
import { api } from "../lib/api";
import { useStore } from "../store";
import { toggleAppLocale } from "../i18n";
import { AmbientBackground } from "../components/AmbientBackground";
import { AppBrand, ProductSiteLink } from "../components/AppBrand";
import { Button, Segmented, Surface, TextField } from "../components/ui";

/**
 * The server answers in English whatever the user's language is. Its known login
 * answers, and the browser's own "no connection" texts, map to translated
 * messages; anything else is shown as it came.
 */
const LOGIN_ERRORS: Array<[RegExp, string, string]> = [
  [/^invalid credentials$/i, "auth.invalid", "Invalid credentials"],
  [/^too many failed logins/i, "auth.tooManyAttempts", "Too many failed sign-in attempts. Try again later."],
  [/login not allowed from this ip$/i, "auth.ipNotAllowed", "Sign-in is not allowed from this network address."],
  [/^invalid totp code$/i, "auth.totpInvalid", "The authenticator code is wrong. Try the current code."],
  [/^totp required$/i, "auth.totpRequired", "Enter authenticator code"],
  [
    /^(failed to fetch|load failed|networkerror when attempting to fetch resource\.?)$/i,
    "auth.network",
    "Could not reach the server. Check the connection and try again.",
  ],
];

export function loginErrorText(message: string, t: (key: string, options: { defaultValue: string }) => string): string {
  const known = LOGIN_ERRORS.find(([pattern]) => pattern.test(message.trim()));
  return known ? t(known[1], { defaultValue: known[2] }) : message;
}

export function LoginPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const setActor = useStore((s) => s.setActor);
  const theme = useStore((s) => s.theme);
  const toggleTheme = useStore((s) => s.toggleTheme);
  const [mode, setMode] = useState<"admin" | "portal">("admin");
  const [email, setEmail] = useState("admin@example.com");
  const [extension, setExtension] = useState("101");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [loading, setLoading] = useState(false);
  const submitting = useRef(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setLoading(true);
    try {
      if (mode === "admin") {
        try {
          await api.post("/api/v1/admin/auth/login", {
            email,
            password,
            totpCode: totpCode || undefined,
          });
        } catch (err) {
          const e = err as Error & { needTotp?: boolean };
          const said = e.message || "";
          if (e.needTotp || said.toLowerCase().includes("totp")) {
            setNeedTotp(true);
            // A wrong code is told apart from "a code is needed": the field is already on screen.
            toast.error(
              /invalid/i.test(said)
                ? loginErrorText("Invalid TOTP code", t)
                : t("auth.totpRequired", { defaultValue: "Enter authenticator code" }),
            );
            return;
          }
          throw err;
        }
      } else {
        await api.post("/api/v1/auth/login", { extension, password });
      }
      const me = await api.get<{ actor: Parameters<typeof setActor>[0] }>("/api/v1/auth/me");
      setActor(me.actor);
      navigate("/");
    } catch (err) {
      const message = (err as Error).message;
      toast.error(message ? loginErrorText(message, t) : t("auth.invalid"));
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  }

  return (
    <div className="login-shell">
      <AmbientBackground />
      <div className="login-tools">
        <Button
          type="button"
          aria-label={t("common.language")}
          onClick={() => toggleAppLocale()}
        >
          <Languages size={16} aria-hidden />
          {(i18n.language || "en").slice(0, 2).toUpperCase()}
        </Button>
        <Button type="button" aria-label={t("portal.darkMode")} onClick={toggleTheme}>
          <span className="icon-swap" aria-hidden>
            <Moon size={16} className={theme === "dark" ? "is-on" : undefined} />
            <Sun size={16} className={theme === "light" ? "is-on" : undefined} />
          </span>
        </Button>
      </div>
      <Surface className="login-card relative z-10 w-full max-w-md">
      <form onSubmit={submit}>
        <AppBrand lockup asHeading className="mb-6" />
        <Segmented
          className="mb-5"
          aria-label={t("auth.adminLogin")}
          value={mode}
          onValueChange={(next) => {
            setMode(next);
            setPassword("");
            setNeedTotp(false);
          }}
          options={[
            {
              value: "admin",
              label: (
                <>
                  <Shield size={16} />
                  {t("auth.adminLogin")}
                </>
              ),
            },
            {
              value: "portal",
              label: (
                <>
                  <Phone size={16} />
                  {t("auth.portalLogin")}
                </>
              ),
            },
          ]}
        />
        {mode === "admin" ? (
          <TextField
            label={t("auth.email")}
            icon={Mail}
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        ) : (
          <TextField
            label={t("auth.extension")}
            icon={Smartphone}
            inputMode="numeric"
            autoComplete="username"
            value={extension}
            onChange={(e) => setExtension(e.target.value)}
          />
        )}
        <TextField
          label={t("auth.password")}
          icon={KeyRound}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {(needTotp || mode === "admin") && (
          <TextField
            label={t("auth.totp", { defaultValue: "Authenticator code (if enabled)" })}
            icon={Shield}
            inputMode="numeric"
            autoComplete="one-time-code"
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value)}
            placeholder="000000"
          />
        )}
        <Button variant="solid" className="mt-2 w-full justify-center" pending={loading}>
          {loading ? t("common.loading") : t("auth.signIn")}
        </Button>
      </form>
      </Surface>
      <ProductSiteLink />
    </div>
  );
}
