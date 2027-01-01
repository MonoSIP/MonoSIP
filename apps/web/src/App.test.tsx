import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet } from "react-router-dom";

const h = vi.hoisted(() => {
  const failing = new Set<string>();
  return {
    failing,
    api: { get: vi.fn(async (_p: string): Promise<unknown> => ({})) },
    lost: { fn: null as (() => void) | null },
  };
});

/** Every lazy page is a stub that names itself; a layout stub also renders its children. */
async function stub(name: string) {
  if (h.failing.has(name)) throw new Error(`Failed to fetch dynamically imported module: ${name}`);
  const { createElement } = await import("react");
  const { Outlet: Out } = await import("react-router-dom");
  const Comp = () =>
    name.endsWith("Layout")
      ? createElement("div", { "data-layout": name }, createElement(Out))
      : createElement("p", null, `page:${name}`);
  return { [name]: Comp };
}

vi.mock("./lib/api", () => ({ api: h.api, onSessionLost: (fn: (() => void) | null) => (h.lost.fn = fn) }));
vi.mock("./pages/LoginPage", async () => stub("LoginPage"));
vi.mock("./layouts/AdminLayout", async () => stub("AdminLayout"));
vi.mock("./layouts/PortalLayout", async () => stub("PortalLayout"));
vi.mock("./pages/admin/DashboardPage", async () => stub("DashboardPage"));
vi.mock("./pages/admin/ExtensionsPage", async () => stub("ExtensionsPage"));
vi.mock("./pages/admin/TrunksPage", async () => stub("TrunksPage"));
vi.mock("./pages/admin/RoutesPage", async () => stub("RoutesPage"));
vi.mock("./pages/admin/BlacklistPage", async () => stub("BlacklistPage"));
vi.mock("./pages/admin/QueuesPage", async () => stub("QueuesPage"));
vi.mock("./pages/admin/RingGroupsPage", async () => stub("RingGroupsPage"));
vi.mock("./pages/admin/SchedulesPage", async () => stub("SchedulesPage"));
vi.mock("./pages/admin/FlowsPage", async () => stub("FlowsPage"));
vi.mock("./pages/admin/FlowDesignerPage", async () => stub("FlowDesignerPage"));
vi.mock("./pages/admin/CdrPage", async () => stub("CdrPage"));
vi.mock("./pages/admin/RecordingsPage", async () => stub("RecordingsPage"));
vi.mock("./pages/admin/MissedPage", async () => stub("MissedPage"));
vi.mock("./pages/admin/ReportsPage", async () => stub("ReportsPage"));
vi.mock("./pages/admin/IntegrationsPage", async () => stub("IntegrationsPage"));
vi.mock("./pages/admin/SettingsPage", async () => stub("SettingsPage"));
vi.mock("./pages/admin/PromptsPage", async () => stub("PromptsPage"));
vi.mock("./pages/admin/DevicesPage", async () => stub("DevicesPage"));
vi.mock("./pages/admin/MohPage", async () => stub("MohPage"));
vi.mock("./pages/portal/PhonePage", async () => stub("PhonePage"));
vi.mock("./pages/portal/DirectoryPage", async () => stub("DirectoryPage"));
vi.mock("./pages/portal/MyCallsPage", async () => stub("MyCallsPage"));
vi.mock("./pages/portal/MyRecordingsPage", async () => stub("MyRecordingsPage"));
vi.mock("./pages/portal/MyVoicemailPage", async () => stub("MyVoicemailPage"));
vi.mock("./pages/portal/MySettingsPage", async () => stub("MySettingsPage"));

import App from "./App";
import { useStore } from "./store";

void Outlet;

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

const admin = { type: "admin", id: "a", email: "a@x" };
const ext = { type: "extension", id: "e", number: "101", name: "Ali" };

beforeEach(() => {
  h.failing.clear();
  h.api.get.mockReset();
  useStore.setState({ actor: null });
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("App routing", () => {
  it("shows the boot screen, then sends a signed-out visitor to login", async () => {
    h.api.get.mockRejectedValueOnce(new Error("401"));
    renderAt("/cdr");
    expect(screen.getByText("Loading MonoSIP…")).toBeInTheDocument();
    expect(await screen.findByText("page:LoginPage")).toBeInTheDocument();
    expect(h.api.get).toHaveBeenCalledWith("/api/v1/auth/me");
    expect(useStore.getState().actor).toBeNull();
  });

  it.each([
    ["/", "DashboardPage"],
    ["/extensions", "ExtensionsPage"],
    ["/ring-groups", "RingGroupsPage"],
    ["/queues", "QueuesPage"],
    ["/schedules", "SchedulesPage"],
    ["/flows", "FlowsPage"],
    ["/flows/abc", "FlowDesignerPage"],
    ["/trunks", "TrunksPage"],
    ["/routes", "RoutesPage"],
    ["/blacklist", "BlacklistPage"],
    ["/prompts", "PromptsPage"],
    ["/moh", "MohPage"],
    ["/recordings", "RecordingsPage"],
    ["/cdr", "CdrPage"],
    ["/missed", "MissedPage"],
    ["/reports", "ReportsPage"],
    ["/integrations", "IntegrationsPage"],
    ["/devices", "DevicesPage"],
    ["/settings", "SettingsPage"],
  ])("routes an admin at %s to %s inside the admin shell", async (path, page) => {
    h.api.get.mockResolvedValueOnce({ actor: admin });
    const { container } = renderAt(path);
    expect(await screen.findByText(`page:${page}`)).toBeInTheDocument();
    expect(container.querySelector('[data-layout="AdminLayout"]')).not.toBeNull();
  });

  it.each([
    ["/", "PhonePage"],
    ["/directory", "DirectoryPage"],
    ["/calls", "MyCallsPage"],
    ["/recordings", "MyRecordingsPage"],
    ["/voicemail", "MyVoicemailPage"],
    ["/settings", "MySettingsPage"],
  ])("routes an extension at %s to %s inside the portal", async (path, page) => {
    h.api.get.mockResolvedValueOnce({ actor: ext });
    const { container } = renderAt(path);
    expect(await screen.findByText(`page:${page}`)).toBeInTheDocument();
    expect(container.querySelector('[data-layout="PortalLayout"]')).not.toBeNull();
  });

  it("keeps portal users out of admin pages and sends unknown paths home", async () => {
    h.api.get.mockResolvedValueOnce({ actor: ext });
    renderAt("/trunks");
    expect(await screen.findByText("page:PhonePage")).toBeInTheDocument();
  });

  it("sends an admin on an unknown path to the dashboard", async () => {
    h.api.get.mockResolvedValueOnce({ actor: admin });
    renderAt("/voicemail");
    expect(await screen.findByText("page:DashboardPage")).toBeInTheDocument();
  });

  it("sends the user to login when the session ends under an open page", async () => {
    h.api.get.mockResolvedValueOnce({ actor: admin });
    const view = renderAt("/");
    expect(await screen.findByText("page:DashboardPage")).toBeInTheDocument();
    act(() => h.lost.fn!());
    expect(await screen.findByText("page:LoginPage")).toBeInTheDocument();
    view.unmount();
    expect(h.lost.fn).toBeNull();
  });

  it("still serves the login page to a signed-in user", async () => {
    h.api.get.mockResolvedValueOnce({ actor: admin });
    renderAt("/login");
    expect(await screen.findByText("page:LoginPage")).toBeInTheDocument();
  });

  it("signs in a preview admin when the API is down in update-preview mode", async () => {
    vi.stubEnv("VITE_UPDATE_PREVIEW", "true");
    h.api.get.mockRejectedValueOnce(new Error("offline"));
    renderAt("/");
    expect(await screen.findByText("page:DashboardPage")).toBeInTheDocument();
    expect(useStore.getState().actor).toEqual({ type: "admin", id: "preview", email: "preview@localhost" });
  });

  it("previews with VITE_UPDATE_PREVIEW=1 too", async () => {
    vi.stubEnv("VITE_UPDATE_PREVIEW", "1");
    h.api.get.mockRejectedValueOnce(new Error("offline"));
    renderAt("/");
    expect(await screen.findByText("page:DashboardPage")).toBeInTheDocument();
  });
});
