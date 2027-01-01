import { useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link, UNSAFE_NavigationContext, useParams } from "react-router-dom";
import {
  ReactFlow,
  Background,
  Controls,
  addEdge,
  useEdgesState,
  useNodesState,
  MarkerType,
  type Connection,
  type FinalConnectionState,
  type Node,
  type Edge,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { api } from "../../lib/api";
import { Button, Modal, SelectInput, usePendingAction } from "../../components/ui";
import {
  FlowCanvasActionsProvider,
  flowEdgeTypes,
  flowNodeTypes,
  type FlowEdgeData,
  type FlowNodeData,
} from "./flow/FlowNodes";
import { NodeIcon } from "./flow/nodeShapes";
import { NodeSettings } from "./flow/NodeSettings";
import {
  defaultDataForType,
  menuDigits,
  modalMaxWidth,
  nodeBlurb,
  nodeColor,
  nodeShortTitle,
  nodeTitle,
} from "./flow/nodeMeta";
import { tr } from "../../i18n";

const palette = [
  "announce",
  "tts",
  "menu",
  "get_key",
  "api",
  "condition",
  "set_var",
  "wait",
  "language",
  "time_condition",
  "directory",
  "subflow",
  "transfer",
  "queue",
  "voicemail",
  "hangup",
] as const;

/** Size assumed for a node the canvas has not measured yet, and for the one being added. */
const NODE_W = 220;
const NODE_H = 110;
const NODE_GAP = 24;

type NodeBox = { x: number; y: number; width?: number; height?: number };

/**
 * A free spot for a new node, as close as possible to the top-left of the canvas
 * the user is looking at, in flow coordinates. Candidates are tested against the
 * real boxes of the existing nodes: a fixed step alone lands on tall nodes (a menu
 * with many exits) and on the start node, whose toolbar and handles then cannot be
 * reached until the new node is dragged away.
 */
export function leftCornerFlowPosition(
  viewport: { x: number; y: number; zoom: number },
  taken: NodeBox[],
): { x: number; y: number } {
  const zoom = viewport.zoom > 0 ? viewport.zoom : 1;
  const x0 = (32 - viewport.x) / zoom;
  const y0 = (32 - viewport.y) / zoom;
  const isFree = (x: number, y: number) =>
    !taken.some(
      (b) =>
        x < b.x + (b.width ?? NODE_W) + NODE_GAP &&
        b.x < x + NODE_W + NODE_GAP &&
        y < b.y + (b.height ?? NODE_H) + NODE_GAP &&
        b.y < y + NODE_H + NODE_GAP,
    );
  // Down the left edge first, then the next column: new nodes stay in view.
  for (let col = 0; col < 8; col++) {
    for (let row = 0; row < 6; row++) {
      const x = x0 + col * (NODE_W + NODE_GAP);
      const y = y0 + row * (NODE_H + NODE_GAP);
      if (isFree(x, y)) return { x, y };
    }
  }
  // A crowded canvas: below everything is always free.
  return { x: x0, y: Math.max(...taken.map((b) => b.y + (b.height ?? NODE_H))) + NODE_GAP };
}

/** What a failed request says, without the "Error:" prefix `String(error)` adds. */
function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The draft exactly as it is sent to the server; also what "unsaved" is measured against. */
function draftBody(nodes: Node<FlowNodeData>[], edges: Edge[]) {
  return {
    nodes: nodes.map((n) => {
      const flowType = n.data.flowType || String(n.type);
      const { label: _l, flowType: _f, ...rest } = n.data;
      return {
        id: n.id,
        type: flowType,
        position: n.position,
        data: { ...rest, ...(n.data.label ? { label: n.data.label } : {}) },
      };
    }),
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle,
      label: typeof e.label === "string" ? e.label : e.sourceHandle ?? undefined,
    })),
  };
}

function toRfNodes(raw: Array<Record<string, unknown>>): Node<FlowNodeData>[] {
  return raw.map((n) => {
    const type = String(n.type ?? "announce");
    const data = (n.data ?? {}) as Record<string, unknown>;
    return {
      id: String(n.id),
      type,
      position: (n.position as { x: number; y: number }) ?? { x: 0, y: 0 },
      // Every flow needs its entry point: keep keyboard delete (Backspace) off it too.
      ...(type === "start" ? { deletable: false } : {}),
      data: {
        ...data,
        flowType: type,
        label: String(data.label ?? type),
      },
    };
  });
}

function toRfEdges(raw: Array<Record<string, unknown>>): Edge[] {
  return raw.map((e) => ({
    id: String(e.id),
    source: String(e.source),
    target: String(e.target),
    sourceHandle: (e.sourceHandle as string | null | undefined) ?? undefined,
    label: typeof e.label === "string" ? e.label : (e.sourceHandle as string | undefined),
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    style: { stroke: "var(--accent)", strokeWidth: 1.5 },
  }));
}

export function FlowDesignerPage() {
  const { id } = useParams();
  const { t } = useTranslation();
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<FlowNodeData>>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Node whose settings modal is open (pencil / add) — not the same as RF selection. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [simSteps, setSimSteps] = useState<string[]>([]);
  /** Node ids visited by the last simulation, replayed on the canvas step by step. */
  const [simTrace, setSimTrace] = useState<string[]>([]);
  const [simIndex, setSimIndex] = useState(-1);
  const [simCaller, setSimCaller] = useState("05551234567");
  const [simDid, setSimDid] = useState("default");
  const [simDtmf, setSimDtmf] = useState("1,timeout");
  const [simMockApi, setSimMockApi] = useState("");
  const [versions, setVersions] = useState<Array<{ id: string; version: number; publishedAt: string }>>([]);
  const [flowName, setFlowName] = useState("");
  const [extensionNumber, setExtensionNumber] = useState("");
  const [mobileView, setMobileView] = useState(false);
  /** Nodes waiting for the delete confirmation (toolbar button or Backspace/Delete key). */
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[]>([]);
  /** Name + extension and draft as last loaded or saved; anything else on screen is unsaved. */
  const [savedMeta, setSavedMeta] = useState("");
  const [savedBody, setSavedBody] = useState("");
  /** The navigation the user asked for while changes were unsaved, held until they decide. */
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  /** Set right before a reload the page asks for itself, which must not prompt. */
  const reloadingRef = useRef(false);
  const { navigator } = useContext(UNSAFE_NavigationContext);
  /**
   * Remounts the rollback picker after each choice. Its value "" is not an option,
   * so the select runs uncontrolled and would keep the last pick: choosing the same
   * version again (e.g. a retry after a failed rollback) would then do nothing.
   */
  const [rollbackPick, setRollbackPick] = useState(0);
  const server = usePendingAction();
  const flowBusy = server.isPending("flow");
  const flowRef = useRef<{ getViewport: () => { x: number; y: number; zoom: number } } | null>(null);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 768px)");
    const apply = () => setMobileView(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  const queues = useQuery({
    queryKey: ["queues"],
    queryFn: () => api.get<Array<{ id: string; number: string; name: string }>>("/api/v1/admin/queues"),
  });
  const exts = useQuery({
    queryKey: ["extensions"],
    queryFn: () =>
      api.get<Array<{ id: string; number: string; name: string }>>("/api/v1/admin/extensions"),
  });
  const schedules = useQuery({
    queryKey: ["schedules"],
    queryFn: () => api.get<Array<{ id: string; name: string }>>("/api/v1/admin/schedules"),
  });
  const allFlows = useQuery({
    queryKey: ["flows"],
    queryFn: () => api.get<Array<{ id: string; name: string }>>("/api/v1/admin/flows"),
  });
  const prompts = useQuery({
    queryKey: ["prompts"],
    queryFn: () => api.get<Array<{ id: string; name: string }>>("/api/v1/admin/prompts"),
  });
  const mohClasses = useQuery({
    queryKey: ["moh"],
    queryFn: () => api.get<Array<{ id: string; name: string }>>("/api/v1/admin/moh"),
  });
  useEffect(() => {
    if (!id) return;
    void api
      .get<{
        name: string;
        extensionNumber?: string | null;
        draftJson: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };
      }>(`/api/v1/admin/flows/${id}/draft`)
      .then((f) => {
        const rfNodes = toRfNodes(f.draftJson.nodes ?? []);
        const rfEdges = toRfEdges(f.draftJson.edges ?? []);
        setFlowName(f.name);
        setExtensionNumber(f.extensionNumber ?? "");
        setNodes(rfNodes);
        setEdges(rfEdges);
        setSavedMeta(JSON.stringify([f.name, f.extensionNumber ?? ""]));
        setSavedBody(JSON.stringify(draftBody(rfNodes, rfEdges)));
        setLoaded(true);
      })
      .catch((e) => {
        // Without this the page would sit on "Loading…" forever after the toast.
        setLoadError(errorText(e));
        toast.error(errorText(e));
      });
    void api
      .get<Array<{ id: string; version: number; publishedAt: string }>>(`/api/v1/admin/flows/${id}/versions`)
      .then(setVersions)
      .catch(() => setVersions([]));
  }, [id, setNodes, setEdges]);

  // Advance simulation playback one step at a time.
  useEffect(() => {
    if (simIndex < 0 || simIndex >= simTrace.length - 1) return;
    const t = window.setTimeout(() => setSimIndex((i) => i + 1), 750);
    return () => window.clearTimeout(t);
  }, [simIndex, simTrace.length]);

  const viewNodes = useMemo(() => {
    if (simIndex < 0) return nodes;
    const active = simTrace[simIndex];
    const visited = new Set(simTrace.slice(0, simIndex));
    return nodes.map((n) =>
      n.id === active
        ? { ...n, className: "sim-active" }
        : visited.has(n.id)
          ? { ...n, className: "sim-visited" }
          : n,
    );
  }, [nodes, simTrace, simIndex]);

  // Edges take their source node's color; only re-derive when node types change, not on drag.
  const nodeTypeKey = nodes.map((n) => `${n.id}:${n.data.flowType}`).join("|");
  const viewEdges = useMemo(() => {
    const typeById = new Map(nodeTypeKey.split("|").map((p) => p.split(":") as [string, string]));
    const hops = new Map<string, "visited" | "active">();
    for (let i = 1; i <= simIndex && i < simTrace.length; i++) {
      hops.set(`${simTrace[i - 1]}>${simTrace[i]}`, i === simIndex ? "active" : "visited");
    }
    return edges.map((e) => {
      const stroke = nodeColor(typeById.get(e.source) ?? "");
      const sim = hops.get(`${e.source}>${e.target}`);
      return {
        ...e,
        style: { ...e.style, stroke },
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: stroke },
        labelStyle: { fill: stroke, fontSize: 10, fontWeight: 600 },
        labelBgStyle: { fill: "var(--bg-elevated)" },
        labelBgPadding: [4, 2] as [number, number],
        labelBgBorderRadius: 4,
        data: { ...e.data, sim } satisfies FlowEdgeData,
      };
    });
  }, [edges, nodeTypeKey, simTrace, simIndex]);

  const selected = useMemo(
    () => nodes.find((n) => n.id === editingId) ?? null,
    [nodes, editingId],
  );

  const onConnect = useCallback(
    (c: Connection) =>
      setEdges((eds) =>
        addEdge(
          {
            ...c,
            id: `e-${Date.now()}`,
            label: c.sourceHandle ?? undefined,
            markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
            style: { stroke: "var(--accent)", strokeWidth: 1.5 },
          },
          // One exit leads to one place: the runtime follows only the first edge
          // of a handle, so a new link from the same exit replaces the old one.
          eds.filter(
            (e) => !(e.source === c.source && (e.sourceHandle ?? null) === (c.sourceHandle ?? null)),
          ),
        ),
      ),
    [setEdges],
  );

  /**
   * A connection released on a node's body, not exactly on its small input handle,
   * still means "connect to this node". Without this the drop is lost whenever the
   * handle itself is not what sits under the pointer.
   */
  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      const from = state.fromHandle;
      // A valid drop already went through onConnect.
      if (state.isValid || !from || from.type !== "source") return;
      const point = "changedTouches" in event ? event.changedTouches[0] : event;
      const under = document.elementFromPoint(point.clientX, point.clientY);
      const targetId = under?.closest<HTMLElement>(".react-flow__node")?.dataset.id;
      const target = nodes.find((n) => n.id === targetId);
      // The start node has no input, and a node cannot lead to itself.
      if (!target || target.id === from.nodeId || target.data.flowType === "start") return;
      onConnect({ source: from.nodeId, sourceHandle: from.id ?? null, target: target.id, targetHandle: null });
    },
    [nodes, onConnect],
  );

  const metaSignature = JSON.stringify([flowName, extensionNumber]);
  const bodySignature = useMemo(() => JSON.stringify(draftBody(nodes, edges)), [nodes, edges]);
  const dirty = loaded && (metaSignature !== savedMeta || bodySignature !== savedBody);

  // Unsaved work must not vanish on a stray click: ask before the tab closes or
  // reloads, and before a link inside the app takes the user away.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (reloadingRef.current) return;
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    // The app's router is not a data router, so it has no blocker API. Links and
    // navigate() all end in `navigator.push`; holding that one call is enough.
    // Redirects (`replace`, e.g. to the login page) stay untouched.
    const push = navigator.push;
    navigator.push = (...args: Parameters<typeof push>) => {
      setPendingLeave(() => () => push.apply(navigator, args));
    };
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      navigator.push = push;
    };
  }, [dirty, navigator]);

  const openSettings = useCallback((nodeId: string) => {
    setEditingId(nodeId);
  }, []);

  /** Writes name, extension and draft; false when the form was not valid enough to save. */
  async function save(): Promise<boolean> {
    const num = extensionNumber.trim();
    if (num && !/^\d{2,8}$/.test(num)) {
      toast.error(tr("Extension must be 2–8 digits"));
      return false;
    }
    if (!flowName.trim()) {
      toast.error(tr("Enter a name for the flow"));
      return false;
    }
    await api.patch(`/api/v1/admin/flows/${id}`, {
      name: flowName,
      extensionNumber: num || null,
    });
    await api.put(`/api/v1/admin/flows/${id}/draft`, {
      ...draftBody(nodes, edges),
      variables: ["caller", "did", "time"],
    });
    setSavedMeta(metaSignature);
    setSavedBody(bodySignature);
    toast.success(num ? tr("Saved — dial {{v0}} from softphone", { v0: num }) : tr("Saved"));
    return true;
  }

  async function validate() {
    const r = await api.post<{ ok: boolean; errors: string[] }>(`/api/v1/admin/flows/${id}/validate`);
    if (r.ok) toast.success(tr("Valid"));
    else toast.error(r.errors.join("; "));
  }

  async function publish() {
    // Publishing after a refused save would ship the previous draft.
    if (!(await save())) return;
    // A refused publish answers without a readable reason; the validator names each problem.
    const check = await api.post<{ ok: boolean; errors: string[] }>(`/api/v1/admin/flows/${id}/validate`);
    if (!check.ok) {
      toast.error(check.errors.join("; "));
      return;
    }
    const r = await api.post<{ version: number }>(`/api/v1/admin/flows/${id}/publish`);
    toast.success(tr("Published v{{v0}}", { v0: r.version }));
    const vers = await api.get<Array<{ id: string; version: number; publishedAt: string }>>(
      `/api/v1/admin/flows/${id}/versions`,
    );
    setVersions(vers);
  }

  async function rollback(versionId: string) {
    await api.post(`/api/v1/admin/flows/${id}/rollback`, { versionId });
    toast.success(tr("Rolled back — reloading draft"));
    const f = await api.get<{
      draftJson: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> };
    }>(`/api/v1/admin/flows/${id}/draft`);
    const rfNodes = toRfNodes(f.draftJson.nodes ?? []);
    const rfEdges = toRfEdges(f.draftJson.edges ?? []);
    setNodes(rfNodes);
    setEdges(rfEdges);
    setSavedBody(JSON.stringify(draftBody(rfNodes, rfEdges)));
  }

  async function simulate() {
    const dtmfSequence = simDtmf
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let mockApiResponses: Record<string, unknown> | undefined;
    if (simMockApi.trim()) {
      try {
        mockApiResponses = JSON.parse(simMockApi) as Record<string, unknown>;
      } catch {
        toast.error(tr("Mock API JSON invalid — expected { \"nodeId\": { ... } }"));
        return;
      }
    }
    const r = await api.post<{ steps: Array<{ message: string; nodeId?: string }> }>(`/api/v1/admin/flows/${id}/simulate`, {
      caller: simCaller,
      did: simDid,
      dtmfSequence,
      mockApiResponses,
    });
    const msgs = r.steps.map((s) => s.message);
    setSimSteps(msgs);
    setSimTrace(r.steps.map((s) => s.nodeId ?? ""));
    setSimIndex(0);
    toast.message(msgs.join(" → "));
  }

  function addNode(type: string) {
    const nid = `${type}-${Date.now()}`;
    setNodes((ns) => {
      const position = leftCornerFlowPosition(
        flowRef.current?.getViewport() ?? { x: 0, y: 0, zoom: 1 },
        ns.map((n) => ({ ...n.position, width: n.measured?.width, height: n.measured?.height })),
      );
      return [
        ...ns.map((n) => ({ ...n, selected: false })),
        {
          id: nid,
          type,
          position,
          selected: true,
          data: {
            flowType: type,
            label: nodeTitle(type),
            ...defaultDataForType(type),
          },
        },
      ];
    });
    setEditingId(nid);
  }

  /** Only reachable from the open settings modal, so `editingId` is set. */
  function patchSelected(patch: Partial<FlowNodeData>) {
    const sid = editingId;
    setNodes((ns) =>
      ns.map((n) => (n.id === sid ? { ...n, data: { ...n.data, ...patch } } : n)),
    );
    // Drop edges for menu digits that were unchecked
    if (Array.isArray(patch.digits)) {
      const keep = new Set([...menuDigits({ digits: patch.digits }), "timeout", "invalid"]);
      setEdges((es) =>
        es.filter((e) => {
          if (e.source !== sid) return true;
          const h = e.sourceHandle ?? (typeof e.label === "string" ? e.label : undefined);
          if (!h) return true;
          return keep.has(String(h));
        }),
      );
    }
    // Transfer to non-extension: remove dial-status edges
    if (patch.destType && patch.destType !== "extension") {
      const dial = new Set(["noanswer", "busy", "chanunavail"]);
      setEdges((es) =>
        es.filter((e) => {
          if (e.source !== sid) return true;
          const h = e.sourceHandle ?? (typeof e.label === "string" ? e.label : undefined);
          return !h || !dial.has(String(h));
        }),
      );
    }
  }

  function closeInspector() {
    setEditingId(null);
  }

  const requestDeleteNode = useCallback((nodeId: string) => {
    const n = nodes.find((x) => x.id === nodeId);
    if (!n || n.data.flowType === "start") return;
    setPendingDeleteIds([nodeId]);
  }, [nodes]);

  /** Only reachable from the open confirm modal, so `pendingDeleteIds` is not empty. */
  function confirmDeleteNodes(idsToRemove: string[]) {
    const gone = new Set(idsToRemove);
    setPendingDeleteIds([]);
    setNodes((ns) => ns.filter((n) => !gone.has(n.id)));
    setEdges((es) => es.filter((e) => !gone.has(e.source) && !gone.has(e.target)));
    if (editingId && gone.has(editingId)) {
      setEditingId(null);
    }
    toast.success(tr("Node deleted"));
  }

  const deletePending = pendingDeleteIds.length > 0;
  useEffect(() => {
    if (!editingId && !deletePending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (deletePending) {
        setPendingDeleteIds([]);
        return;
      }
      setEditingId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingId, deletePending]);

  if (loadError) {
    return (
      <div className="p-4" role="alert">
        {tr("Could not load the flow")}: {loadError}
      </div>
    );
  }
  if (!loaded) return <div className="p-4">{t("common.loading")}</div>;

  return (
    <div className="flex h-full min-h-[480px] flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 px-4 pt-4 md:px-8 md:pt-6">
        <Button asChild variant="soft">
<Link to="/flows" >
          {t("common.back")}
        </Link>
</Button>
        <input
          className="input min-w-[12rem] max-w-[28rem] flex-1 font-medium"
          value={flowName}
          onChange={(e) => setFlowName(e.target.value)}
          placeholder={tr("Flow name")}
          title={tr("Flow name")}
        />
        <label className="flex items-center gap-1 text-sm text-[var(--text-muted)]">
          {tr("Ext")}
          <input
            className="input w-[5.5rem] text-center font-mono"
            inputMode="numeric"
            maxLength={8}
            value={extensionNumber}
            onChange={(e) => setExtensionNumber(e.target.value.replace(/\D/g, "").slice(0, 8))}
            placeholder="900"
            title={tr("Dial this number from softphone to test the published flow")}
          />
        </label>
        {mobileView && (
          <span className="badge text-xs">{tr("Mobile: view only")}</span>
        )}
        {!mobileView && (
          <>
        <Button
          type="button"
          pending={flowBusy}
          onClick={() => void server.run("flow", () => save().catch((e) => toast.error(errorText(e))))}
        >
          {t("common.save")}
        </Button>
        <Button
          type="button"
          pending={flowBusy}
          onClick={() => void server.run("flow", () => validate().catch((e) => toast.error(errorText(e))))}
        >
          {t("flows.validate")}
        </Button>
        <Button
          variant="solid"
          type="button"
          pending={flowBusy}
          onClick={() => void server.run("flow", () => publish().catch((e) => toast.error(errorText(e))))}
        >
          {t("flows.publish")}
        </Button>
          </>
        )}
        <Button
          type="button"
          pending={flowBusy}
          onClick={() => void server.run("flow", () => simulate().catch((e) => toast.error(errorText(e))))}
        >
          {t("flows.simulate")}
        </Button>
        <Button
          type="button"
          pending={flowBusy}
          onClick={() =>
            void server.run("flow", async () => {
              try {
                const data = await api.get<{
                  name: string;
                  draftJson: unknown;
                }>(`/api/v1/admin/flows/${id}/export`);
                const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
                const a = document.createElement("a");
                a.href = URL.createObjectURL(blob);
                a.download = `${(data.name || "flow").replace(/\W+/g, "-")}.monosip-flow.json`;
                a.click();
                URL.revokeObjectURL(a.href);
                toast.success(tr("Exported"));
              } catch (e) {
                toast.error(errorText(e));
              }
            })
          }
        >
          {tr("Export")}
        </Button>
        <Button asChild pending={flowBusy}>
          <label>
          {tr("Import")}
          <input
            type="file"
            accept="application/json,.json"
            className="hidden"
            disabled={flowBusy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              void server.run("flow", () =>
                file
                  .text()
                  .then(async (text) => {
                    let parsed: { draftJson?: unknown; name?: string } | null = null;
                    try {
                      parsed = JSON.parse(text) as { draftJson?: unknown; name?: string } | null;
                    } catch {
                      // Not JSON at all: handled below, the parser's own wording helps nobody.
                    }
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                      toast.error(tr("This is not a MonoSIP flow file"));
                      return;
                    }
                    const draftJson = parsed.draftJson ?? parsed;
                    await api.post(`/api/v1/admin/flows/${id}/import`, {
                      draftJson,
                      name: parsed.name,
                    });
                    toast.success(tr("Imported — reload draft"));
                    // The import replaced the draft on purpose: no "unsaved changes" prompt.
                    reloadingRef.current = true;
                    window.location.reload();
                  })
                  .catch((err) => toast.error((err as Error).message)),
              );
            }}
          />
          </label>
        </Button>
        {versions[0] && (
          <SelectInput
            key={rollbackPick}
            className="w-auto max-w-[12rem]"
            aria-label={tr("Rollback…")}
            placeholder={tr("Rollback…")}
            value=""
            disabled={flowBusy}
            onValueChange={(vid) => {
              setRollbackPick((n) => n + 1);
              void server.run("flow", () =>
                rollback(vid).catch((err) => toast.error((err as Error).message)),
              );
            }}
            options={versions.map((v) => ({ value: v.id, label: `v${v.version}` }))}
          />
        )}
      </div>

      <div className="flex min-h-0 flex-1 gap-3 px-4 pb-4 md:px-8 md:pb-6">
        {!mobileView && (
        <div className="card w-44 shrink-0 overflow-hidden p-2.5">
          <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
            {tr("Nodes")}
          </div>
          <div className="flex flex-col gap-1">
            {palette.map((p) => {
              const color = nodeColor(p);
              return (
                <button
                  key={p}
                  type="button"
                  title={nodeTitle(p)}
                  onClick={() => addNode(p)}
                  className="flow-palette-chip"
                  style={{ ["--chip-color" as string]: color } as CSSProperties}
                >
                  <span className="flow-palette-icon">
                    <NodeIcon type={p} size={16} />
                  </span>
                  {nodeShortTitle(p)}
                </button>
              );
            })}
          </div>
        </div>
        )}

        <div className="card relative min-h-0 min-w-0 flex-1 overflow-hidden">
          <FlowCanvasActionsProvider
            openSettings={openSettings}
            requestDelete={requestDeleteNode}
            deleteEdge={mobileView ? undefined : (edgeId) => setEdges((es) => es.filter((e) => e.id !== edgeId))}
          >
            <ReactFlow
              nodes={viewNodes}
              edges={viewEdges}
              nodeTypes={flowNodeTypes}
              edgeTypes={flowEdgeTypes}
              onInit={(instance) => {
                flowRef.current = instance;
              }}
              onNodesChange={mobileView ? undefined : onNodesChange}
              onEdgesChange={mobileView ? undefined : onEdgesChange}
              onConnect={mobileView ? undefined : onConnect}
              onConnectEnd={mobileView ? undefined : onConnectEnd}
              connectionRadius={30}
              // The keyboard must not delete what the trash button asks about first.
              onBeforeDelete={async ({ nodes: doomed }) => {
                if (doomed.length === 0) return true;
                setPendingDeleteIds(doomed.map((n) => n.id));
                return false;
              }}
              nodesDraggable={!mobileView}
              nodesConnectable={!mobileView}
              elementsSelectable
              fitView
              proOptions={{ hideAttribution: true }}
              defaultEdgeOptions={{
                markerEnd: { type: MarkerType.ArrowClosed },
                style: { stroke: "var(--accent)" },
              }}
            >
              <Background gap={18} color="var(--border)" />
              <Controls showInteractive={false} />
            </ReactFlow>
          </FlowCanvasActionsProvider>
        </div>

        <div className="card flex w-56 shrink-0 flex-col overflow-hidden p-3">
            <div className="mb-1 text-xs font-semibold uppercase text-[var(--text-muted)]">{tr("Test call")}</div>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              {tr("Caller")}
              <input className="input mt-1 w-full" value={simCaller} onChange={(e) => setSimCaller(e.target.value)} />
            </label>
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              {tr("DID")}
              <input className="input mt-1 w-full" value={simDid} onChange={(e) => setSimDid(e.target.value)} />
            </label>
            <label className="mb-2 block text-xs text-[var(--text-muted)]">
              {tr("DTMF seq (comma)")}
              <input
                className="input mt-1 w-full"
                value={simDtmf}
                onChange={(e) => setSimDtmf(e.target.value)}
                placeholder={tr("1,1234,timeout")}
                title={tr("Menu: one digit. Get key: full code e.g. 1234")}
              />
            </label>
            <label className="mb-2 block text-xs text-[var(--text-muted)]">
              {tr("Mock API JSON (optional)")}
              <textarea
                className="input mt-1 w-full font-mono text-[10px]"
                rows={3}
                placeholder={tr("{\"api1\":{\"agent\":\"101\"}}")}
                value={simMockApi}
                onChange={(e) => setSimMockApi(e.target.value)}
              />
            </label>
            <Button
              className="w-full text-sm"
              type="button"
              pending={flowBusy}
              onClick={() => void server.run("flow", () => simulate().catch((e) => toast.error(errorText(e))))}
            >
              {tr("Run simulation")}
            </Button>
            {simSteps.length > 0 && (
              <>
                <div className="mt-2 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                  <span>
                    {simIndex + 1} / {simSteps.length}
                  </span>
                  <span className="flex gap-1">
                    <Button className="px-2 py-0.5 text-[10px]" type="button" onClick={() => setSimIndex(0)}>
                      {tr("Replay")}
                    </Button>
                    <Button
                      className="px-2 py-0.5 text-[10px]"
                      type="button"
                      onClick={() => {
                        setSimSteps([]);
                        setSimTrace([]);
                        setSimIndex(-1);
                      }}
                    >
                      {tr("Clear")}
                    </Button>
                  </span>
                </div>
                <ol className="mt-1 min-h-0 flex-1 space-y-1 overflow-y-auto text-xs text-[var(--text)]">
                  {simSteps.map((s, i) => (
                    <li key={`${i}-${s}`}>
                      <button
                        type="button"
                        onClick={() => setSimIndex(i)}
                        className={`sim-step w-full rounded px-2 py-1 text-left${
                          i === simIndex ? " is-current" : i < simIndex ? " is-done" : ""
                        }`}
                      >
                        {i + 1}. {s}
                      </button>
                    </li>
                  ))}
                </ol>
              </>
            )}
        </div>
      </div>

      {selected ? (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open) closeInspector();
          }}
          className={modalMaxWidth(selected.data.flowType)}
          eyebrow={tr("Node settings")}
          title={nodeTitle(selected.data.flowType)}
          description={nodeBlurb(selected.data.flowType) || undefined}
          headerAside={
            <Button className="shrink-0" type="button" onClick={() => closeInspector()}>
              {tr("Done")}
            </Button>
          }
        >
          <NodeSettings
            data={selected.data}
            patch={patchSelected}
            ctx={{
              prompts: prompts.data ?? [],
              mohClasses: mohClasses.data ?? [],
              queues: queues.data ?? [],
              extensions: exts.data ?? [],
              schedules: schedules.data ?? [],
              flows: allFlows.data ?? [],
              currentFlowId: id,
            }}
          />
        </Modal>
      ) : null}

      {deletePending ? (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open) setPendingDeleteIds([]);
          }}
          className="max-w-sm"
          title={t("common.delete")}
          description={(() => {
            if (pendingDeleteIds.length > 1) {
              return tr("Delete {{v0}} nodes from the IVR map? Connected links will be removed.", {
                v0: pendingDeleteIds.length,
              });
            }
            const n = nodes.find((x) => x.id === pendingDeleteIds[0]);
            const label = n?.data.label || n?.data.flowType || pendingDeleteIds[0];
            return tr("Delete “{{v0}}” from the IVR map? Connected links will be removed.", { v0: label });
          })()}
          footer={
            <>
              <Button type="button" onClick={() => setPendingDeleteIds([])}>
                {t("common.cancel")}
              </Button>
              <Button variant="solid" color="red" type="button" onClick={() => confirmDeleteNodes(pendingDeleteIds)}>
                {t("common.delete")}
              </Button>
            </>
          }
        />
      ) : null}

      {pendingLeave ? (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open) setPendingLeave(null);
          }}
          className="max-w-sm"
          title={tr("Unsaved changes")}
          description={tr("This flow has changes that are not saved. Leave without saving?")}
          footer={
            <>
              <Button type="button" onClick={() => setPendingLeave(null)}>
                {tr("Stay")}
              </Button>
              <Button
                variant="solid"
                color="red"
                type="button"
                onClick={() => {
                  setPendingLeave(null);
                  pendingLeave();
                }}
              >
                {tr("Leave without saving")}
              </Button>
            </>
          }
        />
      ) : null}
    </div>
  );
}
