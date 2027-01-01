import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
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

const admin = { type: "admin", id: "a", email: "a@x" };

beforeEach(() => {
  h.failing.clear();
  h.api.get.mockReset();
  useStore.setState({ actor: null });
  sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("stale chunks after a redeploy", () => {
  it("reloads once to pick up the new build", async () => {
    h.failing.add("LoginPage");
    h.api.get.mockRejectedValueOnce(new Error("401"));
    render(
      <MemoryRouter initialEntries={["/login"]}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => expect(Number(sessionStorage.getItem("monosip:chunk-reload"))).toBeGreaterThan(0));
    // The page stays on the loader while the reload happens.
    expect(screen.getByText("Loading page…")).toBeInTheDocument();
  });

  it("shows the error instead of looping when the reload did not help", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Just reloaded for a stale chunk: the layout chunk loads, the page chunk still fails.
    sessionStorage.setItem("monosip:chunk-reload", String(Date.now()));
    h.failing.add("DashboardPage");
    h.api.get.mockResolvedValueOnce({ actor: admin });
    const { Component } = await import("react");
    class Boundary extends Component<{ children: React.ReactNode }, { err?: Error }> {
      state: { err?: Error } = {};
      static getDerivedStateFromError(err: Error) {
        return { err };
      }
      render() {
        return this.state.err ? <p>crashed: {this.state.err.message}</p> : this.props.children;
      }
    }
    render(
      <Boundary>
        <MemoryRouter initialEntries={["/"]}>
          <App />
        </MemoryRouter>
      </Boundary>,
    );
    // vitest wraps a failing mock factory's error; the point is it surfaces instead of reloading.
    expect((await screen.findByText(/crashed/)).textContent).toMatch(/crashed: ./);
  });

  it("reloads again for a stale chunk long after the last reload", async () => {
    sessionStorage.setItem("monosip:chunk-reload", String(Date.now() - 60_000));
    h.failing.add("ExtensionsPage");
    h.api.get.mockResolvedValueOnce({ actor: admin });
    render(
      <MemoryRouter initialEntries={["/extensions"]}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(Number(sessionStorage.getItem("monosip:chunk-reload"))).toBeGreaterThan(Date.now() - 5000),
    );
    expect(screen.getByText("Loading page…")).toBeInTheDocument();
  });
});
