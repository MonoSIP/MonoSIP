import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, lang } = vi.hoisted(() => ({ navigate: vi.fn(), lang: { current: "en" } }));

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => navigate };
});

const post = vi.fn();
const get = vi.fn();
const toastError = vi.fn();

vi.mock("../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string) => k,
      i18n: { language: lang.current, changeLanguage: vi.fn() },
    }),
  };
});
vi.mock("sonner", () => ({
  toast: { error: (...a: unknown[]) => toastError(...a), success: vi.fn(), message: vi.fn() },
}));

import { LoginPage, loginErrorText } from "./LoginPage";
import i18n from "../i18n";
import { useStore } from "../store";

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  lang.current = "en";
  useStore.setState({ actor: null });
  get.mockResolvedValue({ actor: { type: "admin", id: "a1", email: "admin@example.com" } });
});

describe("LoginPage flows", () => {
  it("signs an admin in with the authenticator code and stores the actor", async () => {
    post.mockResolvedValue({});
    renderPage();
    await userEvent.clear(screen.getByLabelText("auth.email"));
    await userEvent.type(screen.getByLabelText("auth.email"), "boss@example.com");
    await userEvent.type(screen.getByLabelText("auth.password"), "secret");
    await userEvent.type(screen.getByPlaceholderText("000000"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    expect(post).toHaveBeenCalledWith("/api/v1/admin/auth/login", {
      email: "boss@example.com",
      password: "secret",
      totpCode: "123456",
    });
    expect(useStore.getState().actor).toMatchObject({ type: "admin", id: "a1" });
  });

  it("says the authenticator code is wrong, in the user's language, and keeps asking for it", async () => {
    post.mockRejectedValue(new Error("Invalid TOTP code"));
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth.totpInvalid"));
    expect(toastError).not.toHaveBeenCalledWith("Invalid TOTP code");
  });

  it("asks for the authenticator code when the server flags it without a message", async () => {
    post.mockRejectedValue(Object.assign(new Error(""), { needTotp: true }));
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth.totpRequired"));
  });

  it("asks for the authenticator code when the error message mentions TOTP", async () => {
    post.mockRejectedValue(new Error("TOTP required"));
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth.totpRequired"));
    expect(get).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    // The button recovers for a second attempt.
    expect(screen.getByRole("button", { name: "auth.signIn" })).toBeEnabled();
  });

  it("falls back to the generic message when the error has none", async () => {
    post.mockRejectedValue(new Error(""));
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth.invalid"));
  });

  it("signs an extension into the portal", async () => {
    post.mockResolvedValue({});
    get.mockResolvedValue({ actor: { type: "extension", id: "e1", number: "205", name: "Ayse" } });
    renderPage();
    await userEvent.click(screen.getByRole("radio", { name: "auth.portalLogin" }));
    await userEvent.clear(screen.getByLabelText("auth.extension"));
    await userEvent.type(screen.getByLabelText("auth.extension"), "205");
    await userEvent.type(screen.getByLabelText("auth.password"), "pw");
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    expect(post).toHaveBeenCalledWith("/api/v1/auth/login", { extension: "205", password: "pw" });
    expect(useStore.getState().actor).toMatchObject({ type: "extension", number: "205" });
  });

  it("reports a portal login failure", async () => {
    post.mockRejectedValue(new Error("Invalid credentials"));
    renderPage();
    await userEvent.click(screen.getByRole("radio", { name: "auth.portalLogin" }));
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    // Regression: the server's English sentence was shown whatever the language.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth.invalid"));
    expect(toastError).not.toHaveBeenCalledWith("Invalid credentials");
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    ["Too many failed logins — try later", "auth.tooManyAttempts"],
    ["Admin login not allowed from this IP", "auth.ipNotAllowed"],
    ["Portal login not allowed from this IP", "auth.ipNotAllowed"],
    ["Failed to fetch", "auth.network"],
    ["Load failed", "auth.network"],
    ["NetworkError when attempting to fetch resource.", "auth.network"],
  ])("translates the known sign-in failure %j", async (said, key) => {
    post.mockRejectedValue(new Error(said));
    renderPage();
    await userEvent.click(screen.getByRole("radio", { name: "auth.portalLogin" }));
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(key));
  });

  it("has a Turkish sentence for every known sign-in failure", () => {
    const en = (k: string) => i18n.t(k, { lng: "en" });
    const tr = (k: string) => i18n.t(k, { lng: "tr" });
    for (const said of ["Invalid credentials", "Too many failed logins — try later", "Admin login not allowed from this IP", "Invalid TOTP code", "TOTP required", "Failed to fetch"]) {
      const key = loginErrorText(said, (k) => k);
      expect(key).toMatch(/^auth\./);
      expect(en(key)).not.toBe(key);
      expect(tr(key)).not.toBe(key);
      expect(tr(key)).not.toBe(en(key));
    }
    // An answer the page does not know is shown as it came.
    expect(loginErrorText("Disk full", (k) => k)).toBe("Disk full");
  });

  it("reports a failure loading the session after login", async () => {
    post.mockResolvedValue({});
    get.mockRejectedValue(new Error("session lost"));
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("session lost"));
    expect(navigate).not.toHaveBeenCalled();
  });

  it("ignores a second submit while the first is in flight", async () => {
    let release!: () => void;
    post.mockImplementation(() => new Promise<void>((r) => (release = r)));
    renderPage();
    const form = screen.getByRole("button", { name: "auth.signIn" }).closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(post).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
  });

  it("toggles the theme", async () => {
    useStore.setState({ theme: "dark" });
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: "portal.darkMode" }));
    expect(useStore.getState().theme).toBe("light");
  });

  it("shows EN when the language is not yet known", () => {
    lang.current = "";
    renderPage();
    expect(screen.getByRole("button", { name: "common.language" })).toHaveTextContent("EN");
  });
});
