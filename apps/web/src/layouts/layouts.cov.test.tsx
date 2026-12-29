import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";

/**
 * Before i18next has resolved a language, `i18n.language` is empty: the
 * locale chips in the admin brand menu and the portal user card fall back to EN.
 */

const { SoftphoneMock } = vi.hoisted(() => {
  class SoftphoneMock {
    static requestNotifyPermission = vi.fn(async () => "default");
    status = "idle";
    connect = vi.fn(async () => {});
    disconnect = vi.fn(async () => {});
    loadPreferredDevices = vi.fn(async () => {});
    setMute = vi.fn();
  }
  return { SoftphoneMock };
});
vi.mock("../lib/softphone", () => ({ Softphone: SoftphoneMock }));
vi.mock("../lib/api", () => ({
  api: {
    get: vi.fn(async (path: string) => {
      if (path === "/api/v1/me/sip-credentials") return { extension: "101", password: "pw", domain: "d", displayName: "Ali" };
      if (path === "/api/v1/admin/time" || path === "/api/v1/me") return { timezone: "UTC" };
      if (path === "/api/v1/admin/updates") return null;
      return [];
    }),
    post: vi.fn(async () => ({})),
  },
}));
vi.mock("sonner", () => ({ toast: { message: vi.fn(), error: vi.fn() } }));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k, i18n: { language: "", changeLanguage: vi.fn() } }),
  };
});

import { useStore } from "../store";
import { AdminLayout } from "./AdminLayout";
import { PortalLayout } from "./PortalLayout";

function shell(element: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={element}>
            <Route index element={<p>home</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
});

describe("locale chip without a resolved language", () => {
  it("shows EN in the admin brand menu", async () => {
    useStore.setState({ actor: { type: "admin", id: "a", email: "a@x" } as never });
    shell(<AdminLayout />);
    await userEvent.click(await screen.findByRole("button", { name: "app.name" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /EN/ })).toBeInTheDocument();
  });

  it("shows EN in the portal user card menu", async () => {
    useStore.setState({ actor: { type: "extension", id: "e", number: "101", name: "Ali" } as never });
    shell(<PortalLayout />);
    await userEvent.click(await screen.findByRole("button", { name: /Ali/ }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /EN/ })).toBeInTheDocument();
  });
});
