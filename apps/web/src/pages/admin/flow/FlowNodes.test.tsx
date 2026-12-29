import { act, fireEvent, render, screen } from "@testing-library/react";
import { ReactFlow, ReactFlowProvider, type Edge, type Node } from "@xyflow/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FlowCanvasActionsProvider, flowEdgeTypes, flowNodeTypes, type FlowNodeData } from "./FlowNodes";

/**
 * Renders the custom node and edge components inside a real React Flow canvas.
 * jsdom has no layout, so element sizes are stubbed: nodes then get an SVG
 * outline and edges get endpoints (from the explicit `handles`).
 */

const W = 180;
const H = 60;
let widthSpy: PropertyDescriptor | undefined;
let heightSpy: PropertyDescriptor | undefined;

beforeAll(() => {
  // Edge labels measure their text box.
  (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () =>
    ({ x: 0, y: 0, width: 30, height: 12 }) as DOMRect;
  widthSpy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  heightSpy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => W });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => H });
});

afterAll(() => {
  if (widthSpy) Object.defineProperty(HTMLElement.prototype, "offsetWidth", widthSpy);
  if (heightSpy) Object.defineProperty(HTMLElement.prototype, "offsetHeight", heightSpy);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function node(id: string, data: Partial<FlowNodeData> & { flowType: string }, extra: Partial<Node> = {}): Node {
  return {
    id,
    type: data.flowType,
    position: { x: 0, y: 0 },
    width: W,
    height: H,
    handles: [
      { id: null, type: "target", position: "left" as never, x: 0, y: 30, width: 8, height: 8 },
      ...["next", "1", "2", "success", "error", "true", "false"].map((h) => ({
        id: h,
        type: "source" as const,
        position: "right" as never,
        x: W,
        y: 30,
        width: 8,
        height: 8,
      })),
    ],
    data,
    ...extra,
  };
}

function renderCanvas(
  nodes: Node[],
  edges: Edge[] = [],
  actions?: { openSettings?: (id: string) => void; requestDelete?: (id: string) => void; deleteEdge?: (id: string) => void },
) {
  const canvas = (
    <div style={{ width: 800, height: 600 }}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={flowNodeTypes} edgeTypes={flowEdgeTypes} />
    </div>
  );
  return render(
    <ReactFlowProvider>
      {actions ? (
        <FlowCanvasActionsProvider
          openSettings={actions.openSettings ?? vi.fn()}
          requestDelete={actions.requestDelete ?? vi.fn()}
          deleteEdge={actions.deleteEdge}
        >
          {canvas}
        </FlowCanvasActionsProvider>
      ) : (
        canvas
      )}
    </ReactFlowProvider>,
  );
}

function nodeEl(container: HTMLElement, id: string): HTMLElement {
  return container.querySelector(`.react-flow__node[data-id="${id}"] .flow-node`) as HTMLElement;
}

describe("FlowNode", () => {
  it("shows the type badge, label, detail line and one handle per exit", () => {
    const { container } = renderCanvas([
      node("m1", { flowType: "menu", label: "Main menu", language: "tr", digits: ["1", "2"], prompt: "Press" }),
    ]);
    const el = nodeEl(container, "m1");
    expect(el).toHaveAttribute("data-shape", "input");
    expect(el).toHaveTextContent("Menu");
    expect(el).toHaveTextContent("Main menu");
    expect(el).toHaveTextContent("tr · [1,2] · Press");
    // Exit labels are drawn when there is more than one exit.
    const exits = [...el.querySelectorAll(".flow-node-exit")].map((e) => e.textContent);
    expect(exits).toEqual(["1", "2", "timeout", "invalid"]);
    expect(el.querySelectorAll(".react-flow__handle.source")).toHaveLength(4);
    expect(el.querySelectorAll(".react-flow__handle.target")).toHaveLength(1);
    // Measured box → SVG outline.
    expect(el.querySelector("svg.flow-node-shape")).toHaveAttribute("viewBox", `0 0 ${W} ${H}`);
  });

  it("gives start no target handle and no delete button", () => {
    const openSettings = vi.fn();
    const requestDelete = vi.fn();
    const { container } = renderCanvas([node("s", { flowType: "start" })], [], { openSettings, requestDelete });
    const el = nodeEl(container, "s");
    expect(el.querySelector(".react-flow__handle.target")).toBeNull();
    expect(el.querySelectorAll(".react-flow__handle.source")).toHaveLength(1);
    // Single exit → no exit label column.
    expect(el.querySelector(".flow-node-exit")).toBeNull();
    // Falls back to the type as its label.
    expect(el).toHaveTextContent("start");
    expect(screen.queryByRole("button", { name: "Delete node" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit node settings" }));
    expect(openSettings).toHaveBeenCalledWith("s");
  });

  it("asks the page to open settings or delete for an ordinary node", () => {
    const openSettings = vi.fn();
    const requestDelete = vi.fn();
    renderCanvas([node("h1", { flowType: "hangup", label: "Bye" })], [], { openSettings, requestDelete });
    fireEvent.click(screen.getByRole("button", { name: "Delete node" }));
    expect(requestDelete).toHaveBeenCalledWith("h1");
    fireEvent.click(screen.getByRole("button", { name: "Edit node settings" }));
    expect(openSettings).toHaveBeenCalledWith("h1");
  });

  it("renders without canvas actions (no delete, edit is a no-op)", () => {
    const { container } = renderCanvas([node("h1", { flowType: "hangup" })]);
    expect(screen.queryByRole("button", { name: "Delete node" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit node settings" }));
    expect(nodeEl(container, "h1")).toHaveAttribute("data-shape", "octagon");
  });

  it("defaults to an announce node when the data has no type", () => {
    const { container } = renderCanvas([
      { ...node("x", { flowType: "" }), type: "announce" },
    ]);
    expect(nodeEl(container, "x")).toHaveAttribute("data-shape", "bubble");
  });

  it("marks the selected node", () => {
    const { container } = renderCanvas([node("a", { flowType: "announce" }, { selected: true })]);
    expect(nodeEl(container, "a").className).toContain("is-selected");
  });

  it.each([
    [{ flowType: "announce", language: "en", text: "Hello" }, "en · Hello"],
    [{ flowType: "tts", prompt: "Hi there" }, "Hi there"],
    [{ flowType: "announce", promptId: "p1" }, "p1"],
    [{ flowType: "menu" }, "[1,2,3,4,5,0] · DTMF menu"],
    [{ flowType: "menu", text: "Choose" }, "[1,2,3,4,5,0] · Choose"],
    [{ flowType: "transfer", destType: "extension", destId: "101" }, "extension 101"],
    [{ flowType: "queue", queueNumber: "800" }, "800"],
    [{ flowType: "queue", queueId: "q1" }, "q1"],
    [{ flowType: "api", method: "post", url: "https://x" }, "POST https://x"],
    [{ flowType: "api" }, "GET"],
    [{ flowType: "condition", variable: "caller", op: "!=", value: "1" }, "caller != 1"],
    [{ flowType: "condition" }, "? ="],
    [{ flowType: "set_var", name: "a", value: "b" }, "a=b"],
    [{ flowType: "set_var" }, "="],
    [{ flowType: "wait", seconds: 3, moh: "default" }, "3 sec · ♪"],
    [{ flowType: "wait" }, "5 sec"],
    [{ flowType: "get_key", name: "pin", maxDigits: 6 }, "$pin · max 6"],
    [{ flowType: "get_key", variable: "code" }, "$code · max 4"],
    [{ flowType: "get_key" }, "$digits · max 4"],
    [{ flowType: "language", language: "tr" }, "tr"],
    [{ flowType: "language" }, "en"],
    [{ flowType: "time_condition", scheduleId: "s1" }, "schedule set"],
    [{ flowType: "time_condition" }, "no schedule"],
    [{ flowType: "voicemail", extension: "201" }, "201"],
    [{ flowType: "voicemail", extensionId: "e9" }, "e9"],
    [{ flowType: "subflow", flowId: "f2" }, "subflow"],
    [{ flowType: "subflow" }, "pick flow"],
    [{ flowType: "directory", language: "tr" }, "tr"],
    [{ flowType: "directory" }, "en"],
  ])("summarises %o as %s", (data, detail) => {
    const { container } = renderCanvas([node("n", data as FlowNodeData)]);
    const line = nodeEl(container, "n").querySelector(".truncate");
    expect(line?.textContent).toBe(detail);
  });

  it("omits the detail line when there is nothing to summarise", () => {
    const { container } = renderCanvas([
      node("t", { flowType: "transfer" }),
      node("h", { flowType: "hangup" }),
      node("v", { flowType: "voicemail" }),
      node("q0", { flowType: "queue" }),
    ]);
    for (const id of ["t", "h", "v", "q0"]) {
      expect(nodeEl(container, id).querySelector(".truncate")).toBeNull();
    }
    // A non-extension transfer has no dial-status exits at all.
    const { container: c2 } = renderCanvas([node("q", { flowType: "transfer", destType: "queue", destId: "800" })]);
    expect(nodeEl(c2, "q").querySelectorAll(".react-flow__handle.source")).toHaveLength(0);
  });

  it("skips the outline until the box has a size", () => {
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 0 });
    try {
      const { container } = renderCanvas([node("a", { flowType: "announce" })]);
      expect(nodeEl(container, "a").querySelector("svg.flow-node-shape")).toBeNull();
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => W });
    }
  });

  it("re-measures when the box resizes and disconnects on unmount", () => {
    const callbacks: Array<() => void> = [];
    const disconnect = vi.fn();
    const Original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnect();
      }
    } as unknown as typeof ResizeObserver;
    try {
      const { container, unmount } = renderCanvas([node("a", { flowType: "announce" })]);
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 240 });
      act(() => {
        for (const cb of callbacks) {
          try {
            cb();
          } catch {
            // React Flow's own observers expect entries; only the node's matters here.
          }
        }
      });
      expect(nodeEl(container, "a").querySelector("svg.flow-node-shape")).toHaveAttribute("width", "240");
      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = Original;
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => W });
    }
  });
});

describe("FlowEdge", () => {
  const two = [node("a", { flowType: "announce" }), node("b", { flowType: "hangup" }, { position: { x: 400, y: 0 } })];

  function edge(extra: Partial<Edge> = {}): Edge {
    return { id: "e1", source: "a", sourceHandle: "next", target: "b", style: { stroke: "#f00" }, ...extra };
  }

  it("draws a plain path with no flow overlay when idle", () => {
    const { container } = renderCanvas(two, [edge()]);
    const path = container.querySelector(".react-flow__edge path.react-flow__edge-path");
    expect(path).not.toBeNull();
    expect(path).toHaveStyle({ strokeWidth: "1.5" });
    expect(container.querySelector(".flow-edge-flow")).toBeNull();
    expect(container.querySelector(".flow-edge-dot")).toBeNull();
  });

  it("animates the active simulation hop and shows a label", () => {
    const { container } = renderCanvas(two, [edge({ data: { sim: "active" }, label: "next" })]);
    expect(container.querySelector(".flow-edge-flow.is-live")).not.toBeNull();
    expect(container.querySelector("circle.flow-edge-dot")).toHaveStyle({ fill: "#f00" });
    expect(container.querySelector(".react-flow__edge-text")?.textContent).toBe("next");
  });

  it("traces visited hops without the moving dot", () => {
    const { container } = renderCanvas(two, [edge({ data: { sim: "visited" } })]);
    const overlay = container.querySelector(".flow-edge-flow");
    expect(overlay).not.toBeNull();
    expect(overlay?.className.baseVal ?? overlay?.getAttribute("class")).not.toContain("is-live");
    expect(container.querySelector(".flow-edge-dot")).toBeNull();
  });

  it("offers a remove button on a selected edge when the canvas is editable", () => {
    const deleteEdge = vi.fn();
    renderCanvas(two, [edge({ selected: true, label: "next" })], { deleteEdge });
    const btn = screen.getByRole("button", { name: "Remove connection" });
    // Pushed below a label so the digit stays readable.
    expect(btn.style.transform).toContain("px)");
    fireEvent.click(btn);
    expect(deleteEdge).toHaveBeenCalledWith("e1");
  });

  it("centers the remove button on an unlabelled edge", () => {
    renderCanvas(two, [edge({ selected: true })], { deleteEdge: vi.fn() });
    expect(screen.getByRole("button", { name: "Remove connection" })).toBeInTheDocument();
  });

  it("hides the remove button on a read-only canvas", () => {
    const { container } = renderCanvas(two, [edge({ selected: true })], {});
    expect(screen.queryByRole("button", { name: "Remove connection" })).toBeNull();
    // Selected edges still animate.
    expect(container.querySelector(".flow-edge-flow.is-live")).not.toBeNull();
  });

  it("drops the moving dot when the user prefers reduced motion", async () => {
    vi.resetModules();
    const original = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    try {
      const mod = await import("./FlowNodes");
      const { container } = render(
        <ReactFlowProvider>
          <div style={{ width: 800, height: 600 }}>
            <ReactFlow
              nodes={two}
              edges={[edge({ data: { sim: "active" } })]}
              nodeTypes={mod.flowNodeTypes}
              edgeTypes={mod.flowEdgeTypes}
            />
          </div>
        </ReactFlowProvider>,
      );
      expect(container.querySelector(".flow-edge-flow.is-live")).not.toBeNull();
      expect(container.querySelector(".flow-edge-dot")).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });
});
