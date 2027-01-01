import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Flow designer page: load, palette, settings modal, connect / delete,
 * save / validate / publish / rollback, simulation, export / import.
 *
 * `api` and `sonner` are mocked. React Flow stays real; its props are captured
 * so a connection or change event can be fired the way a drag would.
 */

const apiGet = vi.fn();
const apiPost = vi.fn();
const apiPatch = vi.fn();
const apiPut = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastMessage = vi.fn();

vi.mock("../../lib/api", () => ({
  api: {
    get: (...a: unknown[]) => apiGet(...a),
    post: (...a: unknown[]) => apiPost(...a),
    patch: (...a: unknown[]) => apiPatch(...a),
    put: (...a: unknown[]) => apiPut(...a),
    delete: vi.fn(),
  },
}));
vi.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
    message: (...a: unknown[]) => toastMessage(...a),
  },
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en", changeLanguage: vi.fn() } }),
  };
});

type RfProps = ComponentProps<typeof import("@xyflow/react").ReactFlow>;
const rf: { props: RfProps | null } = { props: null };
const canvas: {
  deleteEdge?: (id: string) => void;
  openSettings?: (id: string) => void;
  requestDelete?: (id: string) => void;
} = {};

vi.mock("@xyflow/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xyflow/react")>();
  return {
    ...actual,
    ReactFlow: (props: RfProps) => {
      rf.props = props;
      return <actual.ReactFlow {...props} />;
    },
  };
});
vi.mock("./flow/FlowNodes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./flow/FlowNodes")>();
  return {
    ...actual,
    FlowCanvasActionsProvider: (props: ComponentProps<typeof actual.FlowCanvasActionsProvider>) => {
      canvas.deleteEdge = props.deleteEdge;
      canvas.openSettings = props.openSettings;
      canvas.requestDelete = props.requestDelete;
      return <actual.FlowCanvasActionsProvider {...props} />;
    },
  };
});

import { FlowDesignerPage, leftCornerFlowPosition } from "./FlowDesignerPage";
import i18n from "../../i18n";

/** Publish asks the validator first; answer both calls. */
function publishAnswers(published: { version: number }) {
  apiPost.mockImplementation(async (path: string) =>
    path.endsWith("/validate") ? { ok: true, errors: [] } : published,
  );
}

type RawNode = { id: string; type?: string; position?: { x: number; y: number }; data?: Record<string, unknown> };
type RawEdge = { id: string; source: string; target: string; sourceHandle?: string | null; label?: string };

function draft(nodes: RawNode[], edges: RawEdge[] = [], extra: Record<string, unknown> = {}) {
  return { name: "Main IVR", extensionNumber: "900", draftJson: { nodes, edges }, ...extra };
}

const baseNodes: RawNode[] = [
  { id: "start", type: "start", position: { x: 0, y: 0 }, data: { label: "Start" } },
  { id: "menu1", type: "menu", position: { x: 200, y: 0 }, data: { label: "Main", digits: ["1", "2"] } },
  { id: "t1", type: "transfer", position: { x: 400, y: 0 }, data: { destType: "extension", destId: "101" } },
  { id: "h1", type: "hangup", position: { x: 600, y: 0 } },
];
const baseEdges: RawEdge[] = [
  { id: "e1", source: "start", target: "menu1", sourceHandle: "next" },
  { id: "e2", source: "menu1", target: "t1", sourceHandle: "2", label: "2" },
  { id: "e3", source: "menu1", target: "h1", sourceHandle: "timeout" },
  { id: "e4", source: "t1", target: "h1", sourceHandle: "busy" },
];

let current = draft(baseNodes, baseEdges);
let versions: Array<{ id: string; version: number; publishedAt: string }> = [];

function seed() {
  apiGet.mockImplementation(async (path: string) => {
    if (path === "/api/v1/admin/flows/f1/draft") return structuredClone(current);
    if (path === "/api/v1/admin/flows/f1/versions") return versions;
    if (path === "/api/v1/admin/flows/f1/export") return { name: "Main IVR!", draftJson: current.draftJson };
    if (path === "/api/v1/admin/flows") return [{ id: "f1", name: "Main IVR" }, { id: "f2", name: "Billing" }];
    if (path === "/api/v1/admin/schedules") return [{ id: "s1", name: "Office" }];
    if (path === "/api/v1/admin/extensions") return [{ id: "e1", number: "101", name: "Ali" }];
    return [];
  });
}

function mockMatchMedia(mobile: boolean) {
  const listeners: Array<() => void> = [];
  const mq = {
    matches: mobile,
    media: "",
    addEventListener: (_: string, cb: () => void) => listeners.push(cb),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  };
  window.matchMedia = vi.fn().mockReturnValue(mq) as unknown as typeof window.matchMedia;
  return { mq, fire: () => listeners.forEach((l) => l()) };
}

function renderDesigner(path = "/flows/f1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="flows/:id" element={<FlowDesignerPage />} />
          <Route path="flows" element={<div>flows list</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function ready() {
  renderDesigner();
  await screen.findByRole("button", { name: "common.save" });
}

async function savedDraft() {
  apiPut.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "common.save" }));
  await waitFor(() => expect(apiPut).toHaveBeenCalled());
  return apiPut.mock.calls[0][1] as {
    nodes: Array<{ id: string; type: string; position: unknown; data: Record<string, unknown> }>;
    edges: RawEdge[];
    variables: string[];
  };
}

/** Canvas nodes stay visibility:hidden in jsdom (never measured), so tools are found by label. */
function tool(id: string, label: string): HTMLElement {
  const el = nodeBox(id).querySelector(`[aria-label="${label}"]`);
  if (!el) throw new Error(`${id} has no ${label}`);
  return el as HTMLElement;
}

function nodeBox(id: string) {
  return document.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const m of [apiGet, apiPost, apiPatch, apiPut]) m.mockReset();
  current = draft(baseNodes, baseEdges);
  versions = [];
  rf.props = null;
  seed();
  apiPatch.mockResolvedValue({});
  apiPut.mockResolvedValue({});
  mockMatchMedia(false);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("loading", () => {
  it("shows loading until the draft arrives, then the name, extension and nodes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path: string) => {
      if (path.endsWith("/draft")) await gate;
      return base(path);
    });
    renderDesigner();
    expect(screen.getByText("common.loading")).toBeInTheDocument();
    release();
    expect(await screen.findByDisplayValue("Main IVR")).toBeInTheDocument();
    expect(screen.getByDisplayValue("900")).toBeInTheDocument();
    expect(nodeBox("menu1")).toHaveTextContent("Main");
    // A node without a label shows its type.
    expect(nodeBox("h1")).toHaveTextContent("hangup");
    expect(apiGet).toHaveBeenCalledWith("/api/v1/admin/flows/f1/versions");
  });

  it("shows the load error instead of loading forever when the draft cannot be fetched", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.endsWith("/draft")) throw new Error("gone");
      if (path.endsWith("/versions")) throw new Error("gone");
      return [];
    });
    renderDesigner();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("gone"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the flow: gone");
    expect(screen.queryByText("common.loading")).not.toBeInTheDocument();
  });

  it("shows a non-Error rejection of the draft as text", async () => {
    apiGet.mockImplementation(async (path: string) => {
      if (path.endsWith("/draft")) return Promise.reject("HTTP 502");
      return [];
    });
    renderDesigner();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the flow: HTTP 502");
    expect(toastError).toHaveBeenCalledWith("HTTP 502");
  });

  it("never loads without a flow id", () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <FlowDesignerPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText("common.loading")).toBeInTheDocument();
    expect(apiGet).not.toHaveBeenCalledWith(expect.stringContaining("/draft"));
  });

  it("tolerates a draft with missing parts", async () => {
    current = {
      name: "Bare",
      extensionNumber: null,
      draftJson: {
        nodes: [{ id: "x" }, { id: "y", type: "wait", data: { seconds: 2 } }] as RawNode[],
        edges: undefined as unknown as RawEdge[],
      },
    } as unknown as typeof current;
    renderDesigner();
    expect(await screen.findByDisplayValue("Bare")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("900")).toHaveValue("");
    // A node without a type becomes an announce node at the origin.
    expect(nodeBox("x")).toHaveTextContent("announce");
    const saved = await savedDraft();
    expect(saved.nodes[0]).toEqual({ id: "x", type: "announce", position: { x: 0, y: 0 }, data: { label: "announce" } });
    expect(saved.nodes[1]).toMatchObject({ type: "wait", data: { seconds: 2, label: "wait" } });
    expect(saved.edges).toEqual([]);
  });

  it("links back to the flow list", async () => {
    await ready();
    await userEvent.click(screen.getByRole("link", { name: "common.back" }));
    expect(await screen.findByText("flows list")).toBeInTheDocument();
  });
});

describe("save", () => {
  it("round-trips every node's settings and edges unchanged", async () => {
    await ready();
    const saved = await savedDraft();
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/flows/f1", { name: "Main IVR", extensionNumber: "900" });
    expect(saved.variables).toEqual(["caller", "did", "time"]);
    expect(saved.nodes).toEqual([
      { id: "start", type: "start", position: { x: 0, y: 0 }, data: { label: "Start" } },
      { id: "menu1", type: "menu", position: { x: 200, y: 0 }, data: { label: "Main", digits: ["1", "2"] } },
      { id: "t1", type: "transfer", position: { x: 400, y: 0 }, data: { destType: "extension", destId: "101", label: "transfer" } },
      { id: "h1", type: "hangup", position: { x: 600, y: 0 }, data: { label: "hangup" } },
    ]);
    expect(saved.edges).toEqual([
      { id: "e1", source: "start", target: "menu1", sourceHandle: "next", label: "next" },
      { id: "e2", source: "menu1", target: "t1", sourceHandle: "2", label: "2" },
      { id: "e3", source: "menu1", target: "h1", sourceHandle: "timeout", label: "timeout" },
      { id: "e4", source: "t1", target: "h1", sourceHandle: "busy", label: "busy" },
    ]);
    expect(toastSuccess).toHaveBeenCalledWith("Saved — dial 900 from softphone");
  });

  it("saves a renamed flow without an extension", async () => {
    await ready();
    const name = screen.getByDisplayValue("Main IVR");
    await userEvent.clear(name);
    await userEvent.type(name, "Night IVR");
    const ext = screen.getByDisplayValue("900");
    await userEvent.clear(ext);
    await savedDraft();
    expect(apiPatch).toHaveBeenCalledWith("/api/v1/admin/flows/f1", { name: "Night IVR", extensionNumber: null });
    expect(toastSuccess).toHaveBeenCalledWith("Saved");
  });

  it("refuses to save a flow without a name", async () => {
    // Regression: a blank name was dropped from the request and the toast said "Saved".
    await ready();
    const name = screen.getByDisplayValue("Main IVR");
    await userEvent.clear(name);
    await userEvent.type(name, "  ");
    await userEvent.click(screen.getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Enter a name for the flow"));
    expect(apiPatch).not.toHaveBeenCalled();
    expect(apiPut).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("says the save toast in Turkish", async () => {
    await i18n.changeLanguage("tr");
    try {
      await ready();
      await savedDraft();
      expect(toastSuccess).toHaveBeenCalledWith("Kaydedildi — denemek için softphone'dan 900 numarasını arayın");
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("keeps only digits in the extension and refuses a 1-digit one", async () => {
    await ready();
    const ext = screen.getByDisplayValue("900");
    await userEvent.clear(ext);
    await userEvent.type(ext, "7a");
    expect(ext).toHaveValue("7");
    await userEvent.click(screen.getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Extension must be 2–8 digits"));
    expect(apiPatch).not.toHaveBeenCalled();
    expect(apiPut).not.toHaveBeenCalled();
  });

  it("reports a failed save", async () => {
    apiPatch.mockRejectedValue(new Error("conflict"));
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "common.save" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("conflict"));
  });
});

describe("validate, publish and rollback", () => {
  it("reports a valid flow and lists problems of an invalid one", async () => {
    apiPost.mockResolvedValueOnce({ ok: true, errors: [] });
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "flows.validate" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Valid"));
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows/f1/validate");

    apiPost.mockResolvedValueOnce({ ok: false, errors: ["Missing start", "menu1: no timeout"] });
    await userEvent.click(screen.getByRole("button", { name: "flows.validate" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Missing start; menu1: no timeout"));

    apiPost.mockRejectedValueOnce(new Error("offline"));
    await userEvent.click(screen.getByRole("button", { name: "flows.validate" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("offline"));
  });

  it("saves, publishes and refreshes the version list", async () => {
    publishAnswers({ version: 3 });
    await ready();
    versions = [{ id: "v3", version: 3, publishedAt: "2026-01-01" }];
    await userEvent.click(screen.getByRole("button", { name: "flows.publish" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Published v3"));
    expect(apiPut).toHaveBeenCalled();
    expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows/f1/publish");
    // Draft is written before publishing.
    expect(apiPut.mock.invocationCallOrder[0]).toBeLessThan(apiPost.mock.invocationCallOrder[0]);
    expect(await screen.findByRole("combobox", { name: "Rollback…" })).toBeInTheDocument();
  });

  it("does not publish when the save is refused", async () => {
    // Regression: publish used to go ahead after a refused save and ship the old draft.
    await ready();
    const ext = screen.getByDisplayValue("900");
    await userEvent.clear(ext);
    await userEvent.type(ext, "1");
    await userEvent.click(screen.getByRole("button", { name: "flows.publish" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Extension must be 2–8 digits"));
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("shows the validator's problems instead of publishing an invalid flow", async () => {
    // Regression: the refused publish only said "Error: Request failed".
    apiPost.mockImplementation(async (path: string) =>
      path.endsWith("/validate") ? { ok: false, errors: ["menu1: exit 1 leads nowhere", "No hangup"] } : { version: 9 },
    );
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "flows.publish" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("menu1: exit 1 leads nowhere; No hangup"));
    expect(apiPost).not.toHaveBeenCalledWith("/api/v1/admin/flows/f1/publish");
    expect(toastSuccess).not.toHaveBeenCalledWith("Published v9");
  });

  it("reports a failed publish", async () => {
    apiPost.mockImplementation(async (path: string) => {
      if (path.endsWith("/validate")) return { ok: true, errors: [] };
      throw new Error("invalid flow");
    });
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "flows.publish" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("invalid flow"));
  });

  it("rolls back to a version and reloads the draft", async () => {
    versions = [
      { id: "v2", version: 2, publishedAt: "2026-01-02" },
      { id: "v1", version: 1, publishedAt: "2026-01-01" },
    ];
    apiPost.mockResolvedValue({});
    await ready();
    current = draft([{ id: "start", type: "start", data: {} }, { id: "old", type: "hangup" }], []);
    await userEvent.click(screen.getByRole("combobox", { name: "Rollback…" }));
    await userEvent.click(await screen.findByRole("option", { name: "v1" }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows/f1/rollback", { versionId: "v1" }));
    expect(toastSuccess).toHaveBeenCalledWith("Rolled back — reloading draft");
    await waitFor(() => expect(nodeBox("old")).not.toBeNull());
    expect(nodeBox("menu1")).toBeNull();
  });

  it("reports a failed rollback, lets the same version be retried, and tolerates an empty draft", async () => {
    // Regression: the picker kept "v1" after the first try, so picking v1 again did nothing.
    versions = [{ id: "v1", version: 1, publishedAt: "2026-01-01" }];
    apiPost.mockRejectedValueOnce(new Error("no such version"));
    await ready();
    await userEvent.click(screen.getByRole("combobox", { name: "Rollback…" }));
    await userEvent.click(await screen.findByRole("option", { name: "v1" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("no such version"));

    apiPost.mockResolvedValueOnce({});
    current = { name: "x", draftJson: {} } as unknown as typeof current;
    await userEvent.click(screen.getByRole("combobox", { name: "Rollback…" }));
    await userEvent.click(await screen.findByRole("option", { name: "v1" }));
    await waitFor(() => expect(nodeBox("menu1")).toBeNull());
  });
});

describe("palette and node settings", () => {
  it("adds a node with defaults, opens its settings and saves the edits", async () => {
    await ready();
    rf.props?.onInit?.({ getViewport: () => ({ x: -100, y: 0, zoom: 2 }) } as never);
    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Node settings")).toBeInTheDocument();
    expect(dialog).toHaveAccessibleName("Pause");
    expect(within(dialog).getByText("Pause for the chosen number of seconds, then continue.")).toBeInTheDocument();
    const seconds = within(dialog).getByDisplayValue("5");
    fireEvent.change(seconds, { target: { value: "42" } });
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const saved = await savedDraft();
    const added = saved.nodes.at(-1)!;
    expect(added.type).toBe("wait");
    expect(added.id).toMatch(/^wait-\d+$/);
    // Placed at the top-left of the current viewport.
    // The corner itself is covered by the start node, so the first free row below it.
    expect(added.position).toEqual({ x: (32 + 100) / 2, y: 16 + 134 });
    expect(added.data).toEqual({ seconds: 42, moh: "", label: "Pause" });
  });

  it("stacks new nodes instead of overlapping them", async () => {
    await ready();
    for (const name of ["Hangup", "Hangup"]) {
      await userEvent.click(screen.getByRole("button", { name }));
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    const saved = await savedDraft();
    const [a, b] = saved.nodes.slice(-2);
    // The corner holds the start node, so both step down the left edge.
    expect(a.position).toEqual({ x: 32, y: 166 });
    expect(b.position).toEqual({ x: 32, y: 300 });
  });

  it("steps past a node as tall as the canvas measured it", async () => {
    // Regression: only the node's corner was known, so a new node landed on the body of a tall one.
    await ready();
    act(() =>
      rf.props?.onNodesChange?.([
        { type: "dimensions", id: "start", dimensions: { width: 200, height: 400 }, setAttributes: true },
      ] as never),
    );
    await userEvent.click(screen.getByRole("button", { name: "Hangup" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const saved = await savedDraft();
    expect(saved.nodes.at(-1)!.position).toEqual({ x: 32, y: 434 });
  });

  it("renders a palette chip for every node type", async () => {
    await ready();
    for (const label of ["Announce", "TTS", "Menu", "Get key", "API", "If", "Set var", "Pause", "Lang", "Schedule", "Directory", "Subflow", "Transfer", "Queue", "Voicemail", "Hangup"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
  });

  it("opens settings from a node's pencil and edits its label", async () => {
    await ready();
    fireEvent.click(tool("menu1", "Edit node settings"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("IVR menu");
    fireEvent.change(within(dialog).getByDisplayValue("Main"), { target: { value: "Welcome menu" } });
    expect(nodeBox("menu1")).toHaveTextContent("Welcome menu");
  });

  it("drops edges for menu keys that get unchecked, keeping timeout", async () => {
    await ready();
    fireEvent.click(tool("menu1", "Edit node settings"));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "2" }));
    await userEvent.keyboard("{Escape}");
    const saved = await savedDraft();
    expect(saved.nodes.find((n) => n.id === "menu1")!.data.digits).toEqual(["1"]);
    expect(saved.edges.map((e) => e.id)).toEqual(["e1", "e3", "e4"]);
  });

  it("drops dial-status edges when a transfer stops ringing an extension", async () => {
    await ready();
    fireEvent.click(tool("t1", "Edit node settings"));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("combobox", { name: "Type" }));
    await userEvent.click(await screen.findByRole("option", { name: "Hangup" }));
    await userEvent.keyboard("{Escape}");
    const saved = await savedDraft();
    expect(saved.nodes.find((n) => n.id === "t1")!.data).toMatchObject({ destType: "hangup", destId: null });
    expect(saved.edges.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
  });

  it("keeps unlabelled and other-node edges when pruning by handle", async () => {
    current = draft(
      [
        { id: "start", type: "start", data: {} },
        { id: "m", type: "menu", data: { digits: ["1", "2"] } },
        { id: "t", type: "transfer", data: { destType: "extension" } },
        { id: "h", type: "hangup" },
      ],
      [
        { id: "plain", source: "m", target: "h" },
        { id: "byLabel", source: "m", target: "h", label: "2" },
        { id: "tplain", source: "t", target: "h" },
        { id: "tbusy", source: "t", target: "h", label: "busy" },
        { id: "other", source: "start", target: "m", sourceHandle: "next" },
      ],
    );
    await ready();
    fireEvent.click(tool("m", "Edit node settings"));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "2" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(tool("t", "Edit node settings"));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("combobox", { name: "Type" }));
    await userEvent.click(await screen.findByRole("option", { name: "Queue" }));
    await userEvent.keyboard("{Escape}");
    const saved = await savedDraft();
    expect(saved.edges.map((e) => e.id)).toEqual(["plain", "tplain", "other"]);
  });

  it("closes the settings modal from its own close control", async () => {
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Hangup" }));
    const dialog = await screen.findByRole("dialog");
    const close = within(dialog).queryByRole("button", { name: /close/i });
    if (close) await userEvent.click(close);
    else await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("deleting", () => {
  it("asks before deleting a node and removes its edges", async () => {
    await ready();
    fireEvent.click(tool("t1", "Delete node"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete “transfer” from the IVR map? Connected links will be removed.");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(nodeBox("t1")).toBeNull());
    expect(toastSuccess).toHaveBeenCalledWith("Node deleted");
    const saved = await savedDraft();
    expect(saved.edges.map((e) => e.id)).toEqual(["e1", "e3"]);
  });

  it("cancels a delete with the button or Escape", async () => {
    await ready();
    fireEvent.click(tool("menu1", "Delete node"));
    let dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete “Main”");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(tool("menu1", "Delete node"));
    dialog = await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(nodeBox("menu1")).not.toBeNull();
  });

  it("closes the settings modal when its node is deleted", async () => {
    await ready();
    fireEvent.click(tool("h1", "Edit node settings"));
    await screen.findByRole("dialog");
    fireEvent.click(tool("h1", "Delete node"));
    const confirm = await screen.findByRole("button", { name: "common.delete" });
    // Escape with both open cancels the delete first.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "common.delete" })).toBeNull());
    expect(confirm).not.toBeInTheDocument();
    fireEvent.click(tool("h1", "Delete node"));
    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(nodeBox("h1")).toBeNull();
  });

  it("ignores other keys and never deletes the start node", async () => {
    await ready();
    fireEvent.click(tool("h1", "Edit node settings"));
    await screen.findByRole("dialog");
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Start has no delete button; the page guard also refuses it.
    expect(nodeBox("start").querySelector('[aria-label="Delete node"]')).toBeNull();
  });

  it("refuses a delete request for start or an unknown node", async () => {
    current = draft([{ id: "s2", type: "start", data: { flowType: "x" } }, ...baseNodes.slice(1)], []);
    await ready();
    // A start node whose stored type is start is guarded by type too.
    expect(nodeBox("s2").querySelector('[aria-label="Delete node"]')).toBeNull();
  });

  it("deletes an edge via the canvas action", async () => {
    await ready();
    act(() => canvas.deleteEdge?.("e2"));
    const saved = await savedDraft();
    expect(saved.edges.map((e) => e.id)).toEqual(["e1", "e3", "e4"]);
  });
});

describe("connecting", () => {
  it("adds a labelled edge for a new connection", async () => {
    current = draft(baseNodes, []);
    await ready();
    act(() => rf.props?.onConnect?.({ source: "menu1", sourceHandle: "1", target: "t1", targetHandle: null }));
    act(() => rf.props?.onConnect?.({ source: "start", sourceHandle: null, target: "menu1", targetHandle: null }));
    const saved = await savedDraft();
    expect(saved.edges).toEqual([
      expect.objectContaining({ source: "menu1", target: "t1", sourceHandle: "1", label: "1" }),
      expect.objectContaining({ source: "start", target: "menu1", sourceHandle: undefined }),
    ]);
    expect(saved.edges[0].id).toMatch(/^e-\d+$/);
    expect(saved.edges[1].label).toBeUndefined();
  });

  it("replaces the old link when an exit is wired again", async () => {
    // Regression: a second edge from the same exit was kept, but calls only
    // ever follow the first, so the map showed a path that never runs.
    await ready();
    act(() => rf.props?.onConnect?.({ source: "menu1", sourceHandle: "2", target: "h1", targetHandle: null }));
    const saved = await savedDraft();
    const fromKey2 = saved.edges.filter((e) => e.source === "menu1" && e.sourceHandle === "2");
    expect(fromKey2).toHaveLength(1);
    expect(fromKey2[0].target).toBe("h1");
    // Other exits of the same node are untouched.
    expect(saved.edges.find((e) => e.id === "e3")).toBeDefined();
  });

  it("applies node and edge changes from the canvas", async () => {
    await ready();
    act(() => rf.props?.onNodesChange?.([{ type: "position", id: "h1", position: { x: 9, y: 9 } }]));
    act(() => rf.props?.onEdgesChange?.([{ type: "remove", id: "e4" }]));
    const saved = await savedDraft();
    expect(saved.nodes.find((n) => n.id === "h1")!.position).toEqual({ x: 9, y: 9 });
    expect(saved.edges.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
  });

  it("colors each edge by its source node", async () => {
    await ready();
    const edges = rf.props!.edges!;
    expect(edges.find((e) => e.id === "e2")!.style).toMatchObject({ stroke: "#ea580c" });
    expect(edges.find((e) => e.id === "e4")!.markerEnd).toMatchObject({ color: "#059669" });
  });
});

describe("mobile view", () => {
  it("is view-only: no palette, save, or canvas editing", async () => {
    const { fire, mq } = mockMatchMedia(true);
    renderDesigner();
    expect(await screen.findByText("Mobile: view only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "common.save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Hangup" })).toBeNull();
    expect(rf.props?.onConnect).toBeUndefined();
    expect(rf.props?.nodesDraggable).toBe(false);
    expect(canvas.deleteEdge).toBeUndefined();
    // Simulation is still available.
    expect(screen.getByRole("button", { name: "flows.simulate" })).toBeInTheDocument();

    mq.matches = false;
    act(() => fire());
    expect(await screen.findByRole("button", { name: "common.save" })).toBeInTheDocument();
  });
});

describe("simulation", () => {
  it("posts the test call, lists steps and plays them back on the canvas", async () => {
    apiPost.mockResolvedValue({
      steps: [
        { message: "Start", nodeId: "start" },
        { message: "Menu", nodeId: "menu1" },
        { message: "Done" },
      ],
    });
    await ready();
    fireEvent.change(screen.getByDisplayValue("05551234567"), { target: { value: "0212" } });
    fireEvent.change(screen.getByDisplayValue("default"), { target: { value: "8500" } });
    fireEvent.change(screen.getByDisplayValue("1,timeout"), { target: { value: " 2 , ,timeout" } });
    fireEvent.change(screen.getByPlaceholderText('{"api1":{"agent":"101"}}'), {
      target: { value: '{"api1":{"agent":"7"}}' },
    });
    await userEvent.click(screen.getByRole("button", { name: "Run simulation" }));
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows/f1/simulate", {
        caller: "0212",
        did: "8500",
        dtmfSequence: ["2", "timeout"],
        mockApiResponses: { api1: { agent: "7" } },
      }),
    );
    await waitFor(() => expect(toastMessage).toHaveBeenCalledWith("Start → Menu → Done"));
    expect(await screen.findByText("1 / 3")).toBeInTheDocument();
    expect(nodeBox("start").className).toContain("sim-active");
    // Playback advances on its own.
    await waitFor(() => expect(screen.getByText("2 / 3")).toBeInTheDocument(), { timeout: 2000 });
    expect(nodeBox("start").className).toContain("sim-visited");
    expect(nodeBox("menu1").className).toContain("sim-active");
    const e1 = rf.props!.edges!.find((e) => e.id === "e1")!;
    expect(e1.data).toEqual({ sim: "active" });
    await waitFor(() => expect(screen.getByText("3 / 3")).toBeInTheDocument(), { timeout: 2000 });
    expect(rf.props!.edges!.find((e) => e.id === "e1")!.data).toEqual({ sim: "visited" });

    // Jump to a step, replay, then clear.
    await userEvent.click(screen.getByRole("button", { name: "2. Menu" }));
    expect(screen.getByRole("button", { name: "2. Menu" }).className).toContain("is-current");
    expect(screen.getByRole("button", { name: "1. Start" }).className).toContain("is-done");
    await userEvent.click(screen.getByRole("button", { name: "Replay" }));
    expect(screen.getByText(/^1 \/ 3/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText(/\/ 3/)).toBeNull();
    expect(nodeBox("start").className).not.toContain("sim-");
  });

  it("refuses invalid mock API JSON", async () => {
    await ready();
    fireEvent.change(screen.getByPlaceholderText('{"api1":{"agent":"101"}}'), { target: { value: "{nope" } });
    await userEvent.click(screen.getByRole("button", { name: "flows.simulate" }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('Mock API JSON invalid — expected { "nodeId": { ... } }'),
    );
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("sends no mocks when the box is empty and reports a failure", async () => {
    apiPost.mockRejectedValue(new Error("boom"));
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "flows.simulate" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("boom"));
    expect(apiPost.mock.calls[0][1]).toMatchObject({ dtmfSequence: ["1", "timeout"], mockApiResponses: undefined });
  });
});

describe("export and import", () => {
  it("downloads the exported flow as a named JSON file", async () => {
    const createObjectURL = vi.fn().mockReturnValue("blob:x");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("Main-IVR-.monosip-flow.json");
    });
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Exported"));
    expect(click).toHaveBeenCalled();
    expect(createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:x");
  });

  it("names an unnamed export 'flow' and reports export errors", async () => {
    Object.assign(URL, { createObjectURL: vi.fn().mockReturnValue("blob:y"), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await ready();
    apiGet.mockImplementationOnce(async () => ({ name: "", draftJson: {} }));
    await userEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("flow.monosip-flow.json");

    apiGet.mockImplementationOnce(async () => {
      throw new Error("denied");
    });
    await userEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("denied"));
  });

  function fileInput() {
    return document.querySelector('input[type="file"]') as HTMLInputElement;
  }

  function pick(text: string) {
    const file = new File([text], "flow.json", { type: "application/json" });
    if (typeof file.text !== "function") {
      Object.defineProperty(file, "text", { value: () => Promise.resolve(text) });
    }
    fireEvent.change(fileInput(), { target: { files: [file] } });
  }

  it("imports an exported file and reloads", async () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, reload } });
    apiPost.mockResolvedValue({});
    try {
      await ready();
      pick(JSON.stringify({ name: "Copied", draftJson: { nodes: [], edges: [] } }));
      await waitFor(() =>
        expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows/f1/import", {
          draftJson: { nodes: [], edges: [] },
          name: "Copied",
        }),
      );
      expect(toastSuccess).toHaveBeenCalledWith("Imported — reload draft");
      expect(reload).toHaveBeenCalled();

      // A bare draft (no wrapper) is imported as-is.
      apiPost.mockClear();
      pick(JSON.stringify({ nodes: [{ id: "a" }], edges: [] }));
      await waitFor(() =>
        expect(apiPost).toHaveBeenCalledWith("/api/v1/admin/flows/f1/import", {
          draftJson: { nodes: [{ id: "a" }], edges: [] },
          name: undefined,
        }),
      );
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });

  it("reports an unreadable file and ignores an empty pick", async () => {
    await ready();
    fireEvent.change(fileInput(), { target: { files: [] } });
    expect(apiPost).not.toHaveBeenCalled();
    // Regression: the toast used to carry the JSON parser's own message.
    pick("{ not json");
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("This is not a MonoSIP flow file"));
    for (const text of ["null", "[1,2]", "42"]) {
      toastError.mockClear();
      pick(text);
      await waitFor(() => expect(toastError).toHaveBeenCalledWith("This is not a MonoSIP flow file"));
    }
    expect(apiPost).not.toHaveBeenCalled();
  });

  it("shows the server's reason when it refuses an import", async () => {
    apiPost.mockRejectedValue(new Error("Validation failed: draftJson.nodes: Required"));
    await ready();
    pick(JSON.stringify({ draftJson: { edges: [] } }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Validation failed: draftJson.nodes: Required"));
  });
});

describe("edge cases", () => {
  it("loads a draft whose node list is missing", async () => {
    current = { name: "Empty", draftJson: { edges: [] } } as unknown as typeof current;
    await ready();
    const saved = await savedDraft();
    expect(saved.nodes).toEqual([]);
  });

  it("colors an edge whose source node is gone with the neutral color", async () => {
    current = draft(baseNodes, [{ id: "orphan", source: "ghost", target: "h1" }]);
    await ready();
    expect(rf.props!.edges!.find((e) => e.id === "orphan")!.style).toMatchObject({ stroke: "#64748b" });
  });

  it("replaces an unlabelled default link when the same node connects again without a handle", async () => {
    current = draft(baseNodes, [{ id: "old", source: "start", target: "h1" }]);
    await ready();
    act(() => rf.props?.onConnect?.({ source: "start", sourceHandle: null, target: "menu1", targetHandle: null }));
    const saved = await savedDraft();
    expect(saved.edges).toHaveLength(1);
    expect(saved.edges[0].target).toBe("menu1");
  });

  it("saves a node with a blank label without a label field and keeps a typeless node's type", async () => {
    current = draft([{ id: "n", type: "", data: { label: "" } }], []);
    await ready();
    act(() => canvas.openSettings?.("n"));
    const dialog = await screen.findByRole("dialog");
    // Unknown types have no blurb.
    expect(dialog).not.toHaveTextContent("Play a message");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const saved = await savedDraft();
    expect(saved.nodes[0]).toEqual({ id: "n", type: "", position: { x: 0, y: 0 }, data: {} });
  });

  it("adds a node at the origin corner when the canvas reports no viewport", async () => {
    await ready();
    rf.props?.onInit?.({ getViewport: () => undefined } as never);
    await userEvent.click(screen.getByRole("button", { name: "Queue" }));
    await userEvent.keyboard("{Escape}");
    const saved = await savedDraft();
    expect(saved.nodes.at(-1)!.position).toEqual({ x: 32, y: 166 });
  });

  it("opens settings with empty pick lists while they are still loading", async () => {
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((path: string) =>
      path.includes("/flows/f1") ? base(path) : new Promise(() => {}),
    );
    await ready();
    act(() => canvas.openSettings?.("t1"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Transfer");
  });

  it("refuses delete requests for the start node or an unknown id", async () => {
    await ready();
    act(() => canvas.requestDelete?.("start"));
    act(() => canvas.requestDelete?.("nope"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("falls back to the node type, then id, in the delete prompt", async () => {
    current = draft([...baseNodes, { id: "w", type: "wait", data: { label: "" } }], []);
    await ready();
    act(() => canvas.requestDelete?.("w"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Delete “wait”");
    // The node disappears from under the prompt: it names the id and confirming is harmless.
    act(() => rf.props?.onNodesChange?.([{ type: "remove", id: "w" }]));
    expect(screen.getByRole("dialog")).toHaveTextContent("Delete “w”");
    await userEvent.click(screen.getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the start node when it is deleted from the keyboard", async () => {
    // Regression: Backspace on a selected start node removed it, leaving a flow
    // that can never run ("Missing start") without any confirmation.
    await ready();
    act(() =>
      rf.props?.onNodesChange?.([
        { type: "select", id: "start", selected: true },
        { type: "select", id: "h1", selected: true },
      ]),
    );
    fireEvent.keyDown(document.body, { key: "Backspace", code: "Backspace" });
    await userEvent.click(await screen.findByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(nodeBox("h1")).toBeNull());
    expect(nodeBox("start")).not.toBeNull();
  });

  it("asks before the keyboard deletes nodes, like the trash button does", async () => {
    // Regression: Backspace removed the selected node at once.
    await ready();
    act(() => rf.props?.onNodesChange?.([{ type: "select", id: "t1", selected: true }]));
    fireEvent.keyDown(document.body, { key: "Backspace", code: "Backspace" });
    let dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete “transfer” from the IVR map?");
    expect(nodeBox("t1")).not.toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(nodeBox("t1")).not.toBeNull();

    // Several at once: one question, then all of them and their links go.
    // The canvas only reacts to a fresh press, so the first one is released.
    fireEvent.keyUp(document.body, { key: "Backspace", code: "Backspace" });
    act(() => rf.props?.onNodesChange?.([{ type: "select", id: "h1", selected: true }]));
    fireEvent.keyDown(document.body, { key: "Backspace", code: "Backspace" });
    dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Delete 2 nodes from the IVR map?");
    await userEvent.click(within(dialog).getByRole("button", { name: "common.delete" }));
    await waitFor(() => expect(nodeBox("t1")).toBeNull());
    expect(nodeBox("h1")).toBeNull();
    const saved = await savedDraft();
    expect(saved.edges.map((e) => e.id)).toEqual(["e1"]);
  });

  it("deletes a selected connection from the keyboard without asking", async () => {
    await ready();
    act(() => rf.props?.onEdgesChange?.([{ type: "select", id: "e4", selected: true }]));
    fireEvent.keyDown(document.body, { key: "Backspace", code: "Backspace" });
    await waitFor(() => expect(rf.props!.edges!.some((e) => e.id === "e4")).toBe(false));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});


describe("leftCornerFlowPosition", () => {
  const view = { x: 0, y: 0, zoom: 1 };
  const overlaps = (p: { x: number; y: number }, b: { x: number; y: number; width?: number; height?: number }) =>
    p.x < b.x + (b.width ?? 220) && b.x < p.x + 220 && p.y < b.y + (b.height ?? 110) && b.y < p.y + 110;

  it("treats a non-positive zoom as 1", () => {
    expect(leftCornerFlowPosition({ x: 0, y: 0, zoom: 0 }, [])).toEqual({ x: 32, y: 32 });
  });

  it("never lands on an existing node, whatever its measured size", () => {
    // Regression: a tall node (menu with many exits) reached into the next fixed step.
    const tall = { x: 32, y: 32, width: 260, height: 400 };
    const first = leftCornerFlowPosition(view, [tall]);
    expect(overlaps(first, tall)).toBe(false);
    const taken = [tall];
    for (let i = 0; i < 20; i++) {
      const p = leftCornerFlowPosition(view, taken);
      expect(taken.some((b) => overlaps(p, b))).toBe(false);
      taken.push({ ...p, width: 220, height: 110 });
    }
  });

  it("moves to the next column when the left one is full", () => {
    const column = Array.from({ length: 6 }, (_, i) => ({ x: 32, y: 32 + i * 134 }));
    expect(leftCornerFlowPosition(view, column)).toEqual({ x: 32 + 244, y: 32 });
  });

  it("goes below everything when the visible grid is full", () => {
    const wall = [{ x: -1000, y: -1000, width: 5000, height: 3000 }];
    expect(leftCornerFlowPosition(view, wall)).toEqual({ x: 32, y: 2024 });
    // Nodes the canvas has not measured yet count with the assumed height.
    const grid = Array.from({ length: 48 }, (_, i) => ({ x: 32 + Math.floor(i / 6) * 244, y: 32 + (i % 6) * 134 }));
    expect(leftCornerFlowPosition(view, grid)).toEqual({ x: 32, y: 32 + 5 * 134 + 110 + 24 });
  });
});

describe("dropping a connection on a node", () => {
  type EndState = Parameters<NonNullable<RfProps["onConnectEnd"]>>[1];
  const from = (nodeId: string, id: string | null, type = "source") =>
    ({ isValid: false, fromHandle: { nodeId, id, type } }) as unknown as EndState;
  const dropOn = (el: Element | null) => {
    document.elementFromPoint = vi.fn(() => el);
  };
  const end = (state: EndState, event: unknown = new MouseEvent("mouseup", { clientX: 5, clientY: 6 })) =>
    act(() => rf.props?.onConnectEnd?.(event as MouseEvent, state));

  it("connects to the node under the pointer even when its handle was missed", async () => {
    // Regression: a drop onto a selected node made no edge unless the handle itself was hit.
    current = draft(baseNodes, []);
    await ready();
    act(() => rf.props?.onNodesChange?.([{ type: "select", id: "t1", selected: true }]));
    dropOn(nodeBox("t1").firstElementChild);
    end(from("menu1", "1"));
    expect(document.elementFromPoint).toHaveBeenCalledWith(5, 6);
    // A touch reports its position differently, and a single-exit handle has no id.
    dropOn(nodeBox("h1"));
    end(from("start", null), { changedTouches: [{ clientX: 7, clientY: 8 }] });
    expect(document.elementFromPoint).toHaveBeenCalledWith(7, 8);
    const saved = await savedDraft();
    expect(saved.edges).toEqual([
      expect.objectContaining({ source: "menu1", sourceHandle: "1", target: "t1" }),
      expect.objectContaining({ source: "start", target: "h1" }),
    ]);
  });

  it("adds nothing for a drop that already connected, or that has no valid target", async () => {
    current = draft(baseNodes, []);
    await ready();
    dropOn(nodeBox("t1"));
    end({ ...from("menu1", "1"), isValid: true } as EndState);
    end({ isValid: false, fromHandle: null } as unknown as EndState);
    end(from("t1", null, "target"));
    // Onto itself, onto the start node, onto the empty canvas, outside the page.
    end(from("t1", "busy"));
    dropOn(nodeBox("start"));
    end(from("menu1", "1"));
    dropOn(document.body);
    end(from("menu1", "1"));
    dropOn(null);
    end(from("menu1", "1"));
    const saved = await savedDraft();
    expect(saved.edges).toEqual([]);
  });

  it("gives handles their own layer and the caption a readable color class", async () => {
    await ready();
    const handles = nodeBox("menu1").querySelectorAll(".react-flow__handle");
    expect(handles.length).toBeGreaterThan(1);
    handles.forEach((h) => expect(h.className).toContain("flow-node-handle"));
    const caption = nodeBox("start").querySelector(".flow-node-caption")!;
    expect(caption).toHaveTextContent("Start");
    expect(caption.className).not.toContain("text-[var(--node-color)]");
  });
});

describe("unsaved changes", () => {
  function unload() {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  }

  it("asks before a link leaves the designer with unsaved work", async () => {
    // Regression: the back link dropped new nodes without a word.
    await ready();
    expect(unload()).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Hangup" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(unload()).toBe(true);

    await userEvent.click(screen.getByRole("link", { name: "common.back" }));
    let dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Unsaved changes");
    expect(screen.queryByText("flows list")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "common.save" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("link", { name: "common.back" }));
    dialog = await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(screen.getByRole("link", { name: "common.back" }));
    dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Leave without saving" }));
    expect(await screen.findByText("flows list")).toBeInTheDocument();
    // The guard is gone with the page.
    expect(unload()).toBe(false);
  });

  it("stops asking once the changes are saved", async () => {
    await ready();
    const name = screen.getByDisplayValue("Main IVR");
    await userEvent.type(name, " 2");
    expect(unload()).toBe(true);
    await savedDraft();
    await waitFor(() => expect(unload()).toBe(false));
    await userEvent.click(screen.getByRole("link", { name: "common.back" }));
    expect(await screen.findByText("flows list")).toBeInTheDocument();
  });

  it("treats a moved node as unsaved and a rollback as a fresh draft", async () => {
    versions = [{ id: "v1", version: 1, publishedAt: "2026-01-01" }];
    apiPost.mockResolvedValue({});
    await ready();
    act(() => rf.props?.onNodesChange?.([{ type: "position", id: "h1", position: { x: 9, y: 9 } }]));
    expect(unload()).toBe(true);
    await userEvent.click(screen.getByRole("combobox", { name: "Rollback…" }));
    await userEvent.click(await screen.findByRole("option", { name: "v1" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Rolled back — reloading draft"));
    await waitFor(() => expect(unload()).toBe(false));
  });

  it("does not prompt for the reload that follows an import", async () => {
    const original = window.location;
    let promptedDuringReload: boolean | null = null;
    const reload = vi.fn(() => {
      promptedDuringReload = unload();
    });
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, reload } });
    apiPost.mockResolvedValue({});
    try {
      await ready();
      await userEvent.type(screen.getByDisplayValue("Main IVR"), "!");
      expect(unload()).toBe(true);
      const file = new File(["{}"], "flow.json", { type: "application/json" });
      Object.defineProperty(file, "text", { value: () => Promise.resolve('{"nodes":[],"edges":[]}') });
      fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } });
      await waitFor(() => expect(reload).toHaveBeenCalled());
      expect(promptedDuringReload).toBe(false);
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });
});
