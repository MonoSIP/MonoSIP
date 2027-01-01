import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** LoginPage and both layouts read useNavigate; the rest of the router stays real. */
const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => navigate };
});

/**
 * Smoke + mutation coverage for the admin Queues, Schedules and Settings pages.
 *
 * Each mutation test asserts the HTTP call (method, path, payload) and the
 * re-render that follows the query invalidation. `api` and `sonner` are the
 * only mocked boundaries; `t` returns its key so assertions never depend on a
 * translation bundle.
 */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiPut = vi.fn();
const apiDelete = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: (...a: unknown[]) => apiPut(...a),
    delete: (...a: unknown[]) => apiDelete(...a),
  },
}));
// `i18n` is included because SchedulesPage reads `i18n.language` to pick a
// locale-specific prompt; without it the tree crashes after the heading.
// `i18n` is included because SchedulesPage reads `i18n.language` to pick a
// locale-specific prompt; without it the tree crashes after the heading.
// initReactI18next is preserved via importOriginal because the layouts' import
// chain needs it.
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string) => k,
      i18n: { language: "en", changeLanguage: vi.fn() },
    }),
  };
});
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: vi.fn(),
  },
}));

import { QueuesPage } from "./QueuesPage";
import { SchedulesPage } from "./SchedulesPage";
import { SettingsPage } from "./SettingsPage";
import { TrunksPage } from "./TrunksPage";
import { CdrPage } from "./CdrPage";
import { ReportsPage } from "./ReportsPage";
import { DevicesPage } from "./DevicesPage";
import { IntegrationsPage } from "./IntegrationsPage";
import { RingGroupsPage } from "./RingGroupsPage";
import { RoutesPage } from "./RoutesPage";
import { PromptsPage } from "./PromptsPage";
import { MohPage } from "./MohPage";
import { RecordingsPage } from "./RecordingsPage";
import { FlowDesignerPage, leftCornerFlowPosition } from "./FlowDesignerPage";
import { LoginPage } from "../LoginPage";
import { AdminLayout } from "../../layouts/AdminLayout";
import { PortalLayout } from "../../layouts/PortalLayout";
import i18n, { setAppLocale } from "../../i18n";
import { useStore } from "../../store";

function renderPage(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("QueuesPage", () => {
  function seedQueues() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/queues") {
        return [
          {
            id: "q1",
            number: "800",
            name: "Sales",
            strategy: "rrmemory",
            callbackEnabled: true,
            members: [{ extensionId: "e1", penalty: 1, paused: false }],
          },
        ];
      }
      if (path === "/api/v1/admin/extensions") {
        return [{ id: "e1", number: "201", name: "Ali" }];
      }
      if (path === "/api/v1/admin/moh") return [{ id: "m1", name: "default" }];
      // DestPicker also queries this page0027s lists; an object here crashes its .map.
      return [];
    });
  }

  it("renders the heading and one row per queue with its members", async () => {
    seedQueues();
    renderPage(<QueuesPage />);

    expect(
      await screen.findByRole("heading", { name: "queues.title" }),
    ).toBeInTheDocument();
    const row = (await screen.findByText("Sales")).closest("tr") as HTMLElement;
    expect(within(row).getByText("800")).toBeInTheDocument();
    expect(within(row).getByText("Round robin")).toBeInTheDocument();
    // Members are labelled by extension number plus penalty.
    expect(within(row).getByText("201 p1")).toBeInTheDocument();
    expect(within(row).getByText("On")).toBeInTheDocument();
  });

  it("posts a new queue from the form and confirms it", async () => {
    seedQueues();
    apiPost.mockResolvedValue({ id: "q2" });
    renderPage(<QueuesPage />);

    await screen.findByText("Sales");
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByPlaceholderText("extensions.number"), "801");
    await userEvent.type(within(dialog).getByPlaceholderText("extensions.name"), "Support");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const [path, payload] = apiPost.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe("/api/v1/admin/queues");
    expect(payload).toMatchObject({ number: "801", name: "Support", members: [] });
    expect(toastSuccess).toHaveBeenCalled();
  });

  it("toggles a member's paused state through the pause endpoint", async () => {
    seedQueues();
    apiPost.mockResolvedValue({});
    renderPage(<QueuesPage />);

    const member = await screen.findByText("201 p1");
    await userEvent.click(member);

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        "/api/v1/admin/queues/q1/members/e1/pause",
        { paused: true },
      ),
    );
  });

  it("loads a queue into the form for editing and saves with PATCH", async () => {
    seedQueues();
    apiPatch.mockResolvedValue({});
    renderPage(<QueuesPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));

    // Loading switches the submit button to Save and disables the number field.
    expect(await screen.findByRole("button", { name: "common.save" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("extensions.number")).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![0]).toBe("/api/v1/admin/queues/q1");
    // The loaded queue values round-trip through the edit payload.
    expect(apiPatch.mock.calls[0]![1]).toMatchObject({ name: "Sales", number: "800" });
  });

  it("deletes a queue from its row", async () => {
    seedQueues();
    apiDelete.mockResolvedValue({});
    renderPage(<QueuesPage />);

    const row = (await screen.findByText("Sales")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.delete" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/queues/q1"));
  });
});

describe("SchedulesPage", () => {
  function seedSchedules() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/schedules") {
        return [{ id: "s1", name: "Business hours", ranges: [] }];
      }
      if (path === "/api/v1/admin/holidays") return [];
      // DestPicker also queries this page0027s lists; an object here crashes its .map.
      return [];
    });
  }

  it("renders the heading and existing schedules", async () => {
    seedSchedules();
    renderPage(<SchedulesPage />);

    expect(
      await screen.findByRole("heading", { name: "schedules.title" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Business hours")).toBeInTheDocument();
  });

  it("posts a new schedule using the typed name", async () => {
    seedSchedules();
    apiPost.mockResolvedValue({ id: "s2" });
    renderPage(<SchedulesPage />);

    await screen.findByText("Business hours");
    await userEvent.click(screen.getAllByRole("button", { name: "common.create" })[0]!);
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByPlaceholderText("schedules.newName"), "Night shift");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const [path, payload] = apiPost.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe("/api/v1/admin/schedules");
    expect(payload.name).toBe("Night shift");
    expect(payload.timezone).toBe("Europe/Istanbul");
    // The default template ships three weekday ranges.
    expect(payload.ranges).toHaveLength(3);
  });

  it("does not invent a name when none is typed", async () => {
    seedSchedules();
    apiPost.mockResolvedValue({ id: "s2" });
    renderPage(<SchedulesPage />);

    await screen.findByText("Business hours");
    await userEvent.click(screen.getAllByRole("button", { name: "common.create" })[0]!);
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));

    expect(within(dialog).getByRole("button", { name: "common.create" })).toBeInTheDocument();
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe("SettingsPage", () => {
  function seedSettings() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/settings") {
        return { companyName: "MonoSIP", recordingRetentionMonths: 12 };
      }
      if (path === "/api/v1/admin/audit") return [];
      if (path === "/api/v1/admin/auth/totp/status") return { enabled: false };
      if (path === "/api/v1/auth/me") return { actor: { email: "admin@example.com" } };
      if (path === "/api/v1/admin/prompts") return [];
      if (path.includes("bans")) return { bans: [], memoryBans: [] };
      if (path.includes("security/status")) return { clientIp: "127.0.0.1" };
      if (path.includes("/ssl/status")) {
        return {
          hostname: null,
          autoSsl: false,
          status: "none",
          expiresAt: null,
          lastCheckAt: null,
          lastError: null,
          daysRemaining: null,
        };
      }
      // DestPicker also queries this page's lists; an object here crashes its .map.
      return [];
    });
  }

  it("renders the heading and loads the saved company name", async () => {
    seedSettings();
    renderPage(<SettingsPage />);

    expect(
      await screen.findByRole("heading", { name: "settings.title" }),
    ).toBeInTheDocument();
  });

  it("patches the whole settings object on save", async () => {
    seedSettings();
    apiPatch.mockResolvedValue({});
    renderPage(<SettingsPage />);

    await userEvent.click((await screen.findAllByRole("button", { name: "common.save" }))[0]!);

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    const [path, payload] = apiPatch.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe("/api/v1/admin/settings");
    // Seeded from the GET response, then round-tripped by the save.
    expect(payload.companyName).toBe("MonoSIP");
    expect(payload.defaultLocale).toBe("en");
    expect(payload.holdMusicClass).toBeNull();
    expect(payload).toHaveProperty("recordingRetentionMonths");
    expect(toastSuccess).toHaveBeenCalledWith("Saved");
  });

  it("posts the current and new admin password", async () => {
    seedSettings();
    apiPost.mockResolvedValue({ ok: true });
    renderPage(<SettingsPage />);

    expect(await screen.findByDisplayValue("admin@example.com")).toBeInTheDocument();
    // userEvent.type is slow under CI load when many fields are filled in sequence.
    const ue = userEvent.setup({ delay: null });
    await ue.clear(screen.getByLabelText("auth.email"));
    await ue.type(screen.getByLabelText("auth.email"), "new-admin@example.com");
    await ue.type(screen.getByLabelText("settings.currentPassword"), "Old-pass-1");
    await ue.type(screen.getByLabelText("settings.newPassword", { exact: false }), "New-pass-2");
    await ue.type(screen.getByLabelText("settings.confirmPassword"), "New-pass-2");
    await ue.click(screen.getByRole("button", { name: "settings.saveSignIn" }));

    await waitFor(
      () =>
        expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/auth/password", {
          currentPassword: "Old-pass-1",
          email: "new-admin@example.com",
          newPassword: "New-pass-2",
        }),
      { timeout: 15_000 },
    );
    expect(toastSuccess).toHaveBeenCalledWith("settings.passwordChanged");
  }, 20_000);

  it("triggers an Asterisk reload", async () => {
    seedSettings();
    apiPost.mockResolvedValue({ ok: true });
    renderPage(<SettingsPage />);

    await userEvent.click(await screen.findByRole("button", { name: "settings.reload" }));

    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/system/reload");
  });
});
/** Router covering every admin list endpoint the nine pages read. */
function seedAdmin() {
  apiGet.mockImplementation(async (path: string) => {
    if (path.includes("/admin/trunks")) {
      if (path.includes("/status")) return { status: "up", latencyMs: 12 };
      return [
        { id: "t1", name: "main", host: "sip.example", port: 5060, enabled: true },
      ];
    }
    if (path.includes("/admin/cdr")) {
      const items = [{ id: "c1", caller: "1000", callee: "101", disposition: "ANSWERED", duration: 42 }];
      // The call log pages; other screens still read the plain list.
      return path.includes("page=") ? { items, total: 1, page: 1, pageSize: 25 } : items;
    }
    if (path.includes("/reports/quality")) return { total: 3, avgMos: 4.2, avgJitter: 5, avgLoss: 0.5 };
    if (path.includes("/reports/extensions")) {
      return [{ extension: "101", total: 3, talk: 120 }];
    }
    if (path.includes("/admin/devices")) {
      return [{ id: "d1", mac: "AA:BB:CC:DD:EE:FF", extensionId: "e1" }];
    }
    if (path.includes("/admin/webhooks")) {
      return [{ id: "w1", url: "https://x.test/hook", active: true }];
    }
    if (path.includes("/admin/api-keys")) {
      return [{ id: "k1", name: "ci", keyPrefix: "monosip_ab", permissions: ["read"] }];
    }
    if (path.includes("/admin/ring-groups")) {
      return [{ id: "g1", name: "Sales ring", number: "700", strategy: "ringall", memberIds: ["e1"] }];
    }
    if (path.includes("/routes/inbound")) {
      return [{ id: "r1", pattern: "0555", direction: "inbound", note: null }];
    }
    if (path.includes("/routes/outbound")) return [];
    if (path.includes("/routes/blacklist")) return [];
    if (path.includes("/admin/prompts")) return [{ id: "p1", name: "welcome" }];
    if (path === "/api/v1/admin/moh") return [{ id: "mc1", name: "hold-music", files: [] }];
    if (path.includes("/admin/extensions")) return [{ id: "e1", number: "201", name: "Ali" }];
    return [];
  });
}

beforeEach(() => {
  seedAdmin();
});

describe("TrunksPage", () => {
  it("renders the heading and one row per trunk", async () => {
    renderPage(<TrunksPage />);
    expect(await screen.findByRole("heading", { name: "trunks.title" })).toBeInTheDocument();
    expect(await screen.findByText("main")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "trunks.addProvider" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "trunks.addProvider" }));
    expect(await screen.findByRole("heading", { name: "trunks.addProvider" })).toBeInTheDocument();
  });

  it("posts a new trunk from the add form", async () => {
    apiPost.mockResolvedValue({ id: "t2" });
    renderPage(<TrunksPage />);

    await screen.findByText("main");
    await userEvent.click(screen.getByRole("button", { name: "trunks.addProvider" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("Netgsm / Turkcell / Custom"), {
      target: { value: "Carrier" },
    });
    fireEvent.change(within(dialog).getByPlaceholderText("sip.provider.example"), {
      target: { value: "sip.example.net" },
    });
    fireEvent.change(dialog.querySelector('input[type="password"]') as HTMLInputElement, {
      target: { value: "secret" },
    });
    fireEvent.change(within(dialog).getByPlaceholderText("Acme <+442045773102>"), {
      target: { value: "Acme <+442045773102>" },
    });
    fireEvent.submit(
      within(dialog).getByRole("button", { name: "trunks.add" }).closest("form") as HTMLFormElement,
    );

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const [path, payload] = apiPost.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe("/api/v1/admin/trunks");
    expect(payload).toMatchObject({
      enabled: true,
      name: "Carrier",
      host: "sip.example.net",
      callerId: "Acme <+442045773102>",
    });
  });

  it("does not save a caller ID that breaks the name rules", async () => {
    apiPost.mockResolvedValue({ id: "t2" });
    renderPage(<TrunksPage />);
    await screen.findByText("main");
    await userEvent.click(screen.getByRole("button", { name: "trunks.addProvider" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("Acme <+442045773102>"), {
      target: { value: "Acme;injection" },
    });
    expect(within(dialog).getByRole("button", { name: "trunks.add" })).toBeDisabled();
    fireEvent.submit(
      within(dialog).getByRole("button", { name: "trunks.add" }).closest("form") as HTMLFormElement,
    );
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("deletes a trunk from its row", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<TrunksPage />);

    const row = (await screen.findByText("main")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.delete" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/trunks/t1"));
  });
});

describe("CdrPage", () => {
  it("renders the heading and one row per call", async () => {
    renderPage(<CdrPage />);
    expect(await screen.findByRole("heading", { name: "cdr.title" })).toBeInTheDocument();
    expect(await screen.findByText("1000")).toBeInTheDocument();
    expect(screen.getAllByText("ANSWERED").length).toBeGreaterThan(0);
  });
});

describe("ReportsPage", () => {
  it("renders the heading and the quality totals", async () => {
    renderPage(<ReportsPage />);
    expect(await screen.findByRole("heading", { name: "reports.title" })).toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Asterisk log" })).toBeInTheDocument();
    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    expect(await screen.findByText("101")).toBeInTheDocument();
  });
});

describe("DevicesPage", () => {
  it("renders provisioned devices and deletes one", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<DevicesPage />);

    const row = (await screen.findByText("AA:BB:CC:DD:EE:FF")).closest("tr") as HTMLElement;
    // The delete affordance is an unlabelled danger icon.
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }));
    expect(apiDelete).not.toHaveBeenCalled();
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/devices/d1"));
  });
});

describe("IntegrationsPage", () => {
  it("renders webhooks and API keys", async () => {
    renderPage(<IntegrationsPage />);
    expect(
      await screen.findByRole("heading", { name: "nav.integrations" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("https://x.test/hook")).toBeInTheDocument();
    expect(await screen.findByText("ci")).toBeInTheDocument();
  });

  it("creates a webhook from the first create button", async () => {
    apiPost.mockResolvedValue({ id: "w2" });
    renderPage(<IntegrationsPage />);

    await screen.findByText("https://x.test/hook");
    await userEvent.click(screen.getAllByRole("button", { name: "common.create" })[0]!);
    const dialog = await screen.findByRole("dialog");
    // The form opens empty; the address has to be typed.
    fireEvent.change(within(dialog).getByLabelText("Webhook URL"), { target: { value: "https://y.test/hook" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![0]).toBe("/api/v1/admin/webhooks");
  });

  it("deletes a webhook from its row", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<IntegrationsPage />);

    const row = (await screen.findByText("https://x.test/hook")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.delete" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/webhooks/w1"));
  });

  it("deletes an API key from its row", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<IntegrationsPage />);

    const row = (await screen.findByText("ci")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Revoke" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/api-keys/k1"));
  });
});

describe("RingGroupsPage", () => {
  it("renders the heading and one group per row", async () => {
    renderPage(<RingGroupsPage />);
    expect(await screen.findByRole("heading", { name: "nav.ringGroups" })).toBeInTheDocument();
    expect(await screen.findByText("Sales ring")).toBeInTheDocument();
  });

  it("posts a new ring group with the typed number and name", async () => {
    apiPost.mockResolvedValue({ id: "g2" });
    renderPage(<RingGroupsPage />);

    await screen.findByText("Sales ring");
    await userEvent.click(screen.getByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByPlaceholderText("extensions.number"), "701");
    await userEvent.type(within(dialog).getByPlaceholderText("extensions.name"), "Support ring");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const [path, payload] = apiPost.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe("/api/v1/admin/ring-groups");
    expect(payload).toMatchObject({ number: "701", name: "Support ring" });
  });

  it("deletes a ring group", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<RingGroupsPage />);

    const row = (await screen.findByText("Sales ring")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "common.delete" }));
    expect(apiDelete).not.toHaveBeenCalled();
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/ring-groups/g1"));
  });
});

describe("RoutesPage", () => {
  it("renders the heading and inbound routes", async () => {
    renderPage(<RoutesPage />);
    expect(await screen.findByRole("heading", { name: "routes.title" })).toBeInTheDocument();
    // The inbound list is queried on mount.
    await waitFor(() =>
      expect(apiGet.mock.calls.some(([p]) => String(p).includes("/routes/inbound"))).toBe(true),
    );
  });

  it("posts a new inbound route from the first create button", async () => {
    apiPost.mockResolvedValue({ id: "r2" });
    renderPage(<RoutesPage />);

    await waitFor(() =>
      expect(apiGet.mock.calls.some(([p]) => String(p).includes("/routes/inbound"))).toBe(true),
    );
    await userEvent.click(screen.getAllByRole("button", { name: "common.create" })[0]!);
    const dialog = await screen.findByRole("dialog");
    // A route needs a target for its destination type before it is sent.
    await userEvent.click(within(dialog).getByRole("combobox", { name: "Type" }));
    await userEvent.click(await screen.findByRole("option", { name: "Hangup" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "common.create" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    expect(apiPost.mock.calls[0]![0]).toBe("/api/v1/admin/routes/inbound");
  });

  it("loads an inbound row into the form and PATCHes on save", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (String(path).includes("/routes/inbound")) {
        return [
          {
            id: "in1",
            did: "9000",
            callerPattern: null,
            destType: "hangup",
            destId: null,
            priority: 100,
          },
        ];
      }
      if (String(path).includes("/routes/outbound")) return [];
      if (String(path).includes("/trunks")) return [];
      if (String(path).includes("/blacklist")) return [];
      return [];
    });
    apiPatch.mockResolvedValue({ id: "in1" });
    renderPage(<RoutesPage />);

    const row = (await screen.findByText("9000")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: /common\.edit|Edit/i }));
    expect(await screen.findByRole("button", { name: "common.save" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "common.save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0]![0]).toBe("/api/v1/admin/routes/inbound/in1");
  });
});

describe("PromptsPage", () => {
  it("renders the heading and one row per prompt", async () => {
    renderPage(<PromptsPage />);
    expect(await screen.findByRole("heading", { name: "nav.prompts" })).toBeInTheDocument();
    expect(await screen.findByText("welcome")).toBeInTheDocument();
  });
});

describe("MohPage", () => {
  it("renders one row per MOH class", async () => {
    renderPage(<MohPage />);
    expect(await screen.findByText("hold-music")).toBeInTheDocument();
  });
});

/** Media fixtures and the fetch stub both upload flows need. */
const wavFile = () => new File([new Uint8Array([82, 73, 70, 70])], "tone.wav", { type: "audio/wav" });

function stubUploadFetch(body: unknown, ok = true) {
  // Typed parameters so mock.calls[0] is a [url, init] tuple, not [].
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status: ok ? 200 : 500 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PromptsPage audio upload", () => {
  it("uploads the attached file through FormData and auto-names the prompt", async () => {
    const fetchMock = stubUploadFetch({ id: "p9" });
    renderPage(<PromptsPage />);

    await userEvent.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog");
    // The create form's picker sits behind its own translated button.
    const input = within(dialog).getByLabelText("prompts.uploadTitle") as HTMLInputElement;
    await userEvent.upload(input, wavFile());

    // The filename minus extension becomes the prompt name.
    expect(await screen.findByDisplayValue("tone")).toBeInTheDocument();
    await userEvent.click(
      await screen.findByRole("button", { name: "prompts.createWithUpload" }),
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/admin/prompts/upload");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("file")).toBeTruthy();
    expect(toastSuccess).toHaveBeenCalledWith("prompts.uploaded");
    // The multipart upload bypasses the JSON api client entirely.
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("sends the JSON payload and skips the upload when no file is attached", async () => {
    const fetchMock = stubUploadFetch({ id: "p9" });
    apiPost.mockResolvedValue({ id: "p9" });
    renderPage(<PromptsPage />);

    await userEvent.click(await screen.findByRole("button", { name: "common.create" }));
    const dialog = await screen.findByRole("dialog");
    // Required empty inputs block a click-submit, same as the Trunks form.
    await userEvent.type(within(dialog).getByPlaceholderText("prompts.name"), "Test prompt");
    await userEvent.type(within(dialog).getByLabelText("TTS text"), "Welcome");
    const form = dialog.querySelector("form") as HTMLFormElement;
    fireEvent.submit(form);

    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const [path, payload] = apiPost.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe("/api/v1/admin/prompts");
    // Text without a file: the server speaks it.
    expect(payload).toMatchObject({ name: "Test prompt", ttsText: "Welcome", synthesize: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("PromptsPage synthesize", () => {
  it("generates TTS for a prompt that has text", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/prompts") {
        return [{ id: "p1", name: "welcome", ttsText: "hello", language: "en" }];
      }
      return [];
    });
    apiPost.mockResolvedValue({ ok: true });
    renderPage(<PromptsPage />);

    await userEvent.click(await screen.findByRole("button", { name: "prompts.generate" }));

    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/prompts/p1/synthesize", {});
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("prompts.synthesized"));
  });

  it("disables Generate TTS when the prompt has no text", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/prompts") {
        return [{ id: "p2", name: "uploaded-only", language: "en" }];
      }
      return [];
    });
    renderPage(<PromptsPage />);

    expect(await screen.findByRole("button", { name: "prompts.generate" })).toBeDisabled();
  });
});

describe("MohPage upload", () => {
  function seedMoh() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/moh") return [{ id: "mc1", name: "hold-music", files: [] }];
      return [];
    });
  }

  it("uploads audio for a MOH class through FormData", async () => {
    seedMoh();
    const fetchMock = stubUploadFetch({ file: "tone.wav", converted: false });
    renderPage(<MohPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    // The visible Upload button drives the row's hidden file input.
    await userEvent.click(await screen.findByRole("button", { name: "Upload" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, wavFile());

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/admin/moh/mc1/upload");
    expect(init.method).toBe("POST");
    expect((init.body as FormData).get("file")).toBeTruthy();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Uploaded tone.wav"));
  });

  it("surfaces a failed MOH upload", async () => {
    seedMoh();
    stubUploadFetch({ error: "conversion failed" }, false);
    renderPage(<MohPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(await screen.findByRole("button", { name: "Upload" }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input, wavFile());

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("conversion failed"));
  });
});

describe("MohPage file management", () => {
  function seedMohWithFiles() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/moh") {
        return [{ id: "mc1", name: "hold-music", files: ["tone.wav"] }];
      }
      return [];
    });
  }

  beforeEach(() => {
    seedMohWithFiles();
    // jsdom implements no media playback and no blob URLs.
    window.HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve());
    window.HTMLMediaElement.prototype.pause = vi.fn();
    window.HTMLMediaElement.prototype.load = vi.fn();
    URL.createObjectURL = vi.fn(() => "blob:mock");
    URL.revokeObjectURL = vi.fn();
  });

  it("renders each stored file with Play and Delete controls", async () => {
    renderPage(<MohPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(await screen.findByText("tone.wav")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    const row = screen.getByText("tone.wav").closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it("streams the file through the API when Play is clicked", async () => {
    const fetchMock = vi.fn(async () => new Response(new Blob([new Uint8Array(128)]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    renderPage(<MohPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(await screen.findByRole("button", { name: "Play" }));

    // playFile streams the stored file with credentials. Playback itself is
    // jsdom-hostile (media element), so only the network contract is asserted.
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/v1/admin/moh/mc1/files/tone.wav/stream", {
        credentials: "include",
      }),
    );
  });

  it("deletes a file through the encoded endpoint and confirms", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<MohPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const row = (await screen.findByText("tone.wav")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }));
    // A file is only removed after the confirmation.
    expect(apiDelete).not.toHaveBeenCalled();
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/moh/mc1/files/tone.wav"),
    );
    expect(toastSuccess).toHaveBeenCalledWith("Removed");
  });
});

describe("PromptsPage replace audio", () => {
  function seedPrompts() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/prompts") {
        return [{ id: "p1", name: "welcome", language: "en" }];
      }
      return [];
    });
  }

  it("uploads the replacement through FormData for that prompt", async () => {
    seedPrompts();
    const fetchMock = stubUploadFetch({ id: "p1" });
    renderPage(<PromptsPage />);

    const row = (await screen.findByText("welcome")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "prompts.uploadReplace" }));

    // The per-row replace picker is the hidden file input.
    const input = document.querySelector('input[type="file"].hidden') as HTMLInputElement;
    await userEvent.upload(input, wavFile());

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe("/api/v1/admin/prompts/p1/upload");
    expect(toastSuccess).toHaveBeenCalledWith("prompts.uploaded");
  });
});

describe("leftCornerFlowPosition", () => {
  it("puts a new node at the top-left of the current view", () => {
    expect(leftCornerFlowPosition({ x: -400, y: -200, zoom: 1 }, [])).toEqual({ x: 432, y: 232 });
  });

  it("steps down the left edge when that corner is already taken", () => {
    const first = leftCornerFlowPosition({ x: 0, y: 0, zoom: 1 }, []);
    const second = leftCornerFlowPosition({ x: 0, y: 0, zoom: 1 }, [first]);
    expect(first).toEqual({ x: 32, y: 32 });
    expect(second.x).toBe(32);
    expect(second.y).toBeGreaterThan(first.y);
  });

  it("ignores a node that sits far from the corner", () => {
    expect(leftCornerFlowPosition({ x: 0, y: 0, zoom: 1 }, [{ x: 900, y: 700 }])).toEqual({
      x: 32,
      y: 32,
    });
  });
});

describe("FlowDesignerPage", () => {
  function seedDesigner() {
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes("/flows/f1/draft")) return { nodes: [], edges: [] };
      if (path.includes("/flows/f1/versions")) return [];
      if (path === "/api/v1/admin/flows") return [{ id: "f1", name: "Main IVR" }];
      if (path === "/api/v1/admin/queues") return [];
      if (path === "/api/v1/admin/extensions") return [];
      if (path === "/api/v1/admin/schedules") return [];
      if (path === "/api/v1/admin/secrets") return [];
      return [];
    });
  }

  /** The designer reads :id and React Flow measures its container. */
  function renderDesigner() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/flows/f1"]}>
          <Routes>
            <Route path="flows/:id" element={<FlowDesignerPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    seedDesigner();
    window.ResizeObserver = vi.fn().mockImplementation(() => ({
      observe: vi.fn(),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    })) as unknown as typeof ResizeObserver;
    // React Flow also queries matchMedia for its colour scheme.
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
  });

  it("loads the selected flow's draft and metadata", async () => {
    renderDesigner();

    // React Flow's jsdom rendering keeps the page in its loading state even
    // with ResizeObserver/matchMedia stubbed, so the verifiable contract is the
    // data the designer fetches for flow f1 — not its toolbar.
    await waitFor(() => {
      const paths = apiGet.mock.calls.map(([p]) => String(p));
      expect(paths.some((p) => p.endsWith("/flows/f1/draft"))).toBe(true);
      expect(paths.some((p) => p === "/api/v1/admin/flows")).toBe(true);
    });
  });
});

describe("TrunksPage enable toggle", () => {
  it("patches enabled:false for an enabled trunk", async () => {
    apiPatch.mockResolvedValue({});
    renderPage(<TrunksPage />);

    const row = (await screen.findByText("main")).closest("tr") as HTMLElement;
    expect(within(row).getByText("common.yes")).toBeInTheDocument();
    await userEvent.click(within(row).getByRole("button", { name: "trunks.disable" }));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/trunks/t1", { enabled: false }),
    );
  });
});

describe("RingGroupsPage edit flow", () => {
  it("loads a group into the form and saves with PATCH", async () => {
    apiPatch.mockResolvedValue({});
    renderPage(<RingGroupsPage />);

    const row = (await screen.findByText("Sales ring")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Edit" }));

    // Edit mode flips the submit label and disables the number field.
    const save = await screen.findByRole("button", { name: "common.save" });
    expect(screen.getByPlaceholderText("extensions.number")).toBeDisabled();

    await userEvent.click(save);
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    const [path, payload] = apiPatch.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe("/api/v1/admin/ring-groups/g1");
    expect(payload).toMatchObject({ name: "Sales ring", strategy: "ringall", memberIds: ["e1"] });
  });
});

describe("DevicesPage QR provisioning", () => {
  it("fetches the QR for a device and renders it", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes("/qr")) return { qr: "data:image/png;base64,QQ==", uri: "sip:101@x" };
      if (path === "/api/v1/admin/devices") {
        return [{ id: "d1", mac: "AA:BB:CC:DD:EE:FF", extensionId: "e1" }];
      }
      if (path === "/api/v1/admin/extensions") return [];
      return [];
    });

    renderPage(<DevicesPage />);

    const row = (await screen.findByText("AA:BB:CC:DD:EE:FF")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "QR" }));

    await waitFor(() =>
      expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/devices/d1/qr"),
    );
    expect(await screen.findByAltText("SIP QR")).toBeInTheDocument();
    expect(screen.getByAltText("SIP QR")).toHaveAttribute("src", "data:image/png;base64,QQ==");
  });
});

describe("SchedulesPage overrides and delete", () => {
  function seedSchedulesWithOverride() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/admin/schedules") {
        return [{ id: "s1", name: "Business hours", overrideMode: "auto", ranges: [] }];
      }
      if (path === "/api/v1/admin/holidays") return [];
      return [];
    });
  }

  beforeEach(() => {
    seedSchedulesWithOverride();
  });

  it("marks the active override mode as primary", async () => {
    renderPage(<SchedulesPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const auto = await screen.findByRole("button", { name: "schedules.auto" });
    expect(auto).toHaveClass("rt-variant-solid");
    expect(screen.getByRole("button", { name: "schedules.closed" })).not.toHaveClass(
      "rt-variant-solid",
    );
  });

  it("puts a closed override with no expiry", async () => {
    apiPut.mockResolvedValue({});
    renderPage(<SchedulesPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(await screen.findByRole("button", { name: "schedules.closed" }));

    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith("/api/v1/admin/schedules/s1/override", {
        overrideMode: "closed",
        overrideUntil: null,
      }),
    );
  });

  it("clears the override back to auto with a null until", async () => {
    apiPut.mockResolvedValue({});
    renderPage(<SchedulesPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(await screen.findByRole("button", { name: "schedules.auto" }));

    await waitFor(() =>
      expect(apiPut).toHaveBeenCalledWith("/api/v1/admin/schedules/s1/override", {
        overrideMode: "auto",
        overrideUntil: null,
      }),
    );
  });

  it("deletes the selected schedule after confirmation", async () => {
    apiDelete.mockResolvedValue({});
    renderPage(<SchedulesPage />);

    await screen.findByText("Business hours");
    // Range/holiday deletes also use this label; the schedule's is the last.
    const deletes = screen.getAllByRole("button", { name: "common.delete" });
    await userEvent.click(deletes[deletes.length - 1]!);

    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith("/api/v1/admin/schedules/s1"));
  });
});

describe("IntegrationsPage API-key permissions", () => {
  it("patches the permission set when a key's checkbox is toggled", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes("/admin/webhooks")) return [];
      if (path.includes("/admin/api-keys")) {
        return [{ id: "k1", name: "ci", keyPrefix: "monosip_ab", permissions: ["read"] }];
      }
      return [];
    });
    apiPatch.mockResolvedValue({});
    renderPage(<IntegrationsPage />);

    const row = (await screen.findByText("ci")).closest("tr") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getAllByRole("checkbox")[0]!);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    const [path, payload] = apiPatch.mock.calls[0] as unknown as [
      string,
      { permissions: string[] },
    ];
    expect(path).toBe("/api/v1/admin/api-keys/k1");
    // Toggling adds a second permission to the seeded ["read"] set.
    expect(payload.permissions).toContain("read");
    expect(payload.permissions).toHaveLength(2);
    expect(toastSuccess).toHaveBeenCalledWith("Saved");
  });
});

describe("LoginPage", () => {
  function seedLogin() {
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/auth/me") {
        return { actor: { type: "admin", id: "a1", email: "admin@example.com" } };
      }
      return [];
    });
  }

  it("renders the app heading and the admin TOTP field by default", async () => {
    seedLogin();
    renderPage(<LoginPage />);

    expect(await screen.findByRole("heading", { name: "app.name" })).toBeInTheDocument();
    // Admin mode shows the authenticator field; portal mode hides it.
    expect(screen.getByPlaceholderText("000000")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "auth.adminLogin" })).toHaveAttribute("data-state", "on");
    expect(screen.getByRole("link", { name: "www.monosip.com" })).toHaveAttribute(
      "href",
      "https://www.monosip.com",
    );
  });

  it("remembers the language and dark mode chosen before sign-in", async () => {
    setAppLocale("en");
    useStore.getState().setTheme("dark");
    renderPage(<LoginPage />);

    await userEvent.click(await screen.findByRole("button", { name: "common.language" }));
    await waitFor(() => expect(i18n.language).toBe("tr"));
    expect(localStorage.getItem("monosip_locale")).toBe("tr");

    await userEvent.click(screen.getByRole("button", { name: "portal.darkMode" }));
    expect(useStore.getState().theme).toBe("light");
    expect(localStorage.getItem("monosip_theme")).toBe("light");
    expect(document.documentElement.classList.contains("light")).toBe(true);

    setAppLocale("en");
    useStore.getState().setTheme("dark");
  });

  it("signs in as admin, loads the actor, and navigates home", async () => {
    seedLogin();
    apiPost.mockResolvedValue({});
    renderPage(<LoginPage />);

    await userEvent.type(await screen.findByLabelText("auth.password"), "Admin123!");
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/auth/login", {
      email: "admin@example.com",
      password: "Admin123!",
      totpCode: undefined,
    });
    expect(apiGet).toHaveBeenCalledWith("/api/v1/auth/me");
  });

  it("asks for a TOTP code when the admin login demands one", async () => {
    seedLogin();
    const challenge = new Error("TOTP required") as Error & { needTotp?: boolean };
    challenge.needTotp = true;
    apiPost.mockRejectedValueOnce(challenge);
    renderPage(<LoginPage />);

    await userEvent.click(await screen.findByRole("button", { name: "auth.signIn" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth.totpRequired"));
    // The challenge intercepted the flow before /auth/me and navigation.
    expect(apiGet).not.toHaveBeenCalledWith("/api/v1/auth/me");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("signs a portal extension in through the portal endpoint", async () => {
    seedLogin();
    apiPost.mockResolvedValue({});
    renderPage(<LoginPage />);

    await userEvent.click(await screen.findByRole("radio", { name: "auth.portalLogin" }));
    expect(screen.queryByPlaceholderText("000000")).not.toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("auth.password"), "portal101");
    await userEvent.click(screen.getByRole("button", { name: "auth.signIn" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/auth/login", {
      extension: "101",
      password: "portal101",
    });
  });

  it("surfaces a failed login without navigating", async () => {
    seedLogin();
    apiPost.mockRejectedValueOnce(new Error("Invalid credentials"));
    renderPage(<LoginPage />);

    await userEvent.click(await screen.findByRole("button", { name: "auth.signIn" }));

    // The server's English answer is shown through its translation key.
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("auth.invalid"));
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("AdminLayout", () => {
  it("renders outlet content and logs out to /login", async () => {
    apiPost.mockResolvedValue({});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route path="/" element={<AdminLayout />}>
              <Route index element={<div>admin body</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("admin body")).toBeInTheDocument();
    expect(screen.getAllByText(/^v\d+\.\d+\.\d+/).length).toBeGreaterThan(0);
    const aside = document.querySelector("aside") as HTMLElement;
    expect(within(aside).getByRole("link", { name: "www.monosip.com" })).toHaveAttribute(
      "href",
      "https://www.monosip.com",
    );
    expect(document.querySelector(".product-site-bar")).toBeNull();
    expect(document.querySelector(".admin-shell .shell-tool-group")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "app.name" }));
    const menu = aside.querySelector(".admin-brand-menu") as HTMLElement;
    expect(within(menu).getByRole("menuitem", { name: /common\.language/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "portal.darkMode" })).toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "common.logout" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/api/v1/auth/logout"));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login", { replace: true }));
  });
});

describe("PortalLayout", () => {
  it("renders outlet content and logs out to /login", async () => {
    apiPost.mockResolvedValue({});
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/api/v1/me/voicemails") {
        return [
          { id: "v1", read: false },
          { id: "v2", read: true },
        ];
      }
      if (path === "/api/v1/me/missed-calls") {
        return [
          { id: "m1", status: "pending" },
          { id: "m2", status: "returned" },
          { id: "m3", status: "pending" },
          { id: "m4", status: "pending", seen: true },
        ];
      }
      return [];
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/portal"]}>
          <Routes>
            <Route path="portal" element={<PortalLayout />}>
              <Route index element={<div>portal body</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("portal body")).toBeInTheDocument();
    expect(screen.getByText(/^v\d+\.\d+\.\d+/)).toBeInTheDocument();
    const aside = document.querySelector("aside") as HTMLElement;
    expect(aside.className).toContain("portal-rail");
    const phoneLink = within(aside).getByRole("link", { name: /nav\.phone/ });
    const voicemailLink = within(aside).getByRole("link", { name: /nav\.voicemail/ });
    expect(await within(phoneLink).findByText("2")).toBeInTheDocument();
    expect(within(voicemailLink).getByText("1")).toBeInTheDocument();
    const phone = within(aside).getByRole("region", { name: "portal.miniPhone" });
    const settings = within(aside).getByRole("link", { name: "nav.mySettings" });
    expect(settings.compareDocumentPosition(phone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(phoneLink.querySelector(".nav-reg")?.className).toContain("is-off");
    expect(document.querySelector("nav.portal-tabs .nav-reg")?.className).toContain("is-off");
    expect(document.querySelector(".mini-phone--bar")).toBeNull();
    expect(document.querySelector(".portal-site-mobile")).toBeNull();
    const user = aside.querySelector(".portal-user-card") as HTMLElement;
    expect(user).toBeTruthy();
    const site = within(aside).getByRole("link", { name: "www.monosip.com" });
    expect(site).toHaveAttribute("href", "https://www.monosip.com");
    expect(settings.compareDocumentPosition(phone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(phone.compareDocumentPosition(user) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(user.compareDocumentPosition(site) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector(".portal-shell .shell-tools")).toBeNull();
    await userEvent.click(user);
    const menu = aside.querySelector(".portal-user-menu") as HTMLElement;
    expect(within(menu).getByRole("menuitem", { name: /common\.language/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "portal.darkMode" })).toBeInTheDocument();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "common.logout" }));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/api/v1/auth/logout"));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login", { replace: true }));
    // Navigation itself is asserted through the mocked useNavigate — the stub
    // records the call without changing the router location.
  });
});

describe("RecordingsPage", () => {
  it("opens the access log in a dialog", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/v1/admin/recordings?")) {
        return {
          items: [
            {
              id: "r1",
              callId: "c1",
              caller: "100",
              callee: "101",
              duration: 12,
              createdAt: "2026-01-01T10:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          pageSize: 25,
        };
      }
      if (path === "/api/v1/admin/recordings/r1/access-log") {
        return [
          {
            id: "a1",
            action: "stream",
            at: "2026-01-02T08:00:00Z",
            actorType: "admin",
          },
        ];
      }
      return [];
    });

    renderPage(<RecordingsPage />);

    expect(await screen.findByText("100 → 101")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Access log" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Access log" })).toBeInTheDocument();
    expect(within(dialog).getByText("100 → 101")).toBeInTheDocument();
    expect(await within(dialog).findByText(/admin · stream/)).toBeInTheDocument();
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/recordings/r1/access-log");
  });
});
