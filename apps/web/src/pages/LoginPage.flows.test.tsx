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

import { LoginPage } from "./LoginPage";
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

  it("asks for the authenticator code when the error message mentions TOTP", async () => {
    post.mockRejectedValue(new Error("Invalid TOTP code"));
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
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Invalid credentials"));
    expect(navigate).not.toHaveBeenCalled();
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
