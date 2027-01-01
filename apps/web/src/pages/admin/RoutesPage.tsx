import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Ban, Pencil, Plus, Route, Signpost, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { DestPicker, destNeedsTarget, destTypeLabel } from "../../components/DestPicker";
import { LoadError, useConfirmDelete } from "../../components/feedback";
import { Button, Checkbox, IconBtn, Modal, PageHeader, SectionCard, SelectField, TextField, usePendingAction } from "../../components/ui";
import { tr } from "../../i18n";

type Inbound = {
  id: string;
  did: string;
  callerPattern: string | null;
  destType: string;
  destId: string | null;
  priority: number;
};

type Outbound = {
  id: string;
  name: string;
  pattern: string;
  enabled: boolean;
  trunkIds: string[];
  requiredPermission: string;
  stripPrefix?: number;
  prepend?: string;
};

/** Call classes an outbound route can require, with the names the extension form uses for them. */
const PERMISSIONS = [
  { value: "localFixed", label: "Local landline" },
  { value: "mobile", label: "Mobile" },
  { value: "short444", label: "Short numbers (444)" },
  { value: "international", label: "International" },
] as const;

function permissionLabel(value: string): string {
  const known = PERMISSIONS.find((p) => p.value === value);
  return known ? tr(known.label) : value;
}

type Target = { id: string; name: string; number?: string };

/** Which list holds the targets of each destination type. */
const TARGET_LISTS: Record<string, string> = {
  extension: "extensions",
  voicemail: "extensions",
  queue: "queues",
  ring_group: "ring-groups",
  flow: "flows",
  schedule: "schedules",
};

const OB_KEPT_DEFAULT = { stripPrefix: 0, prepend: "", fallbackTrunks: [] as string[] };

export function RoutesPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = usePendingAction();
  const { confirmDelete, dialog: deleteDialog } = useConfirmDelete();
  const [editInboundId, setEditInboundId] = useState<string | null>(null);
  const [inboundOpen, setInboundOpen] = useState(false);
  const [did, setDid] = useState("default");
  const [callerPattern, setCallerPattern] = useState("");
  const [destType, setDestType] = useState("flow");
  const [destId, setDestId] = useState("");
  const [priority, setPriority] = useState(100);
  const [editOutboundId, setEditOutboundId] = useState<string | null>(null);
  const [outboundOpen, setOutboundOpen] = useState(false);
  const [obName, setObName] = useState("");
  const [obPattern, setObPattern] = useState("_X.");
  const [obTrunk, setObTrunk] = useState("");
  const [obPerm, setObPerm] = useState("localFixed");
  const [obEnabled, setObEnabled] = useState(true);
  // Fields the form does not edit (set by backup restore or the API). An edit
  // must carry them through instead of resetting them to the create defaults.
  const [obKept, setObKept] = useState<{ stripPrefix: number; prepend: string; fallbackTrunks: string[] }>(
    OB_KEPT_DEFAULT,
  );

  const inbound = useQuery({
    queryKey: ["inbound"],
    queryFn: () => api.get<Inbound[]>("/api/v1/admin/routes/inbound"),
  });
  const outbound = useQuery({
    queryKey: ["outbound"],
    queryFn: () => api.get<Outbound[]>("/api/v1/admin/routes/outbound"),
  });
  const trunks = useQuery({
    queryKey: ["trunks"],
    queryFn: () =>
      api.get<Array<{ id: string; name: string }>>("/api/v1/admin/trunks"),
  });
  // The table names each route's target, so it loads the lists the routes point into.
  const usedLists = new Set((inbound.data ?? []).map((r) => TARGET_LISTS[r.destType]));
  const targetQuery = (list: string) => ({
    queryKey: [list],
    queryFn: () => api.get<Target[]>(`/api/v1/admin/${list}`),
    enabled: usedLists.has(list),
  });
  const targets: Record<string, Target[] | undefined> = {
    extensions: useQuery(targetQuery("extensions")).data,
    queues: useQuery(targetQuery("queues")).data,
    "ring-groups": useQuery(targetQuery("ring-groups")).data,
    flows: useQuery(targetQuery("flows")).data,
    schedules: useQuery(targetQuery("schedules")).data,
  };

  /** "Queue: 800 — Support" instead of the stored `queue:<id>`. */
  function destinationText(r: Inbound): string {
    const type = destTypeLabel(r.destType);
    if (!destNeedsTarget(r.destType)) return type;
    if (!r.destId) return `${type}: —`;
    // A target is stored as the object's row id or as its number.
    const hit = targets[TARGET_LISTS[r.destType] ?? ""]?.find((x) => x.id === r.destId || x.number === r.destId);
    if (!hit) return `${type}: ${r.destId}`;
    return `${type}: ${hit.number ? `${hit.number} — ${hit.name}` : hit.name}`;
  }

  /** Runs a confirmed delete: says what happened, and reloads the list either way. */
  function remove(key: string, path: string, done: string, queryKey: string) {
    return actions.run(key, async () => {
      try {
        await api.delete(path);
        toast.success(done);
      } catch (e) {
        toast.error((e as Error).message);
      }
      // Also after a refusal: the row may already be gone on the server.
      void qc.invalidateQueries({ queryKey: [queryKey] });
    });
  }

  function resetInbound() {
    setEditInboundId(null);
    setDid("default");
    setCallerPattern("");
    setDestType("flow");
    setDestId("");
    setPriority(100);
    setInboundOpen(false);
  }

  function openInbound() {
    resetInbound();
    setInboundOpen(true);
  }

  function resetOutbound() {
    setEditOutboundId(null);
    setObName("");
    setObPattern("_X.");
    setObTrunk("");
    setObPerm("localFixed");
    setObEnabled(true);
    setObKept(OB_KEPT_DEFAULT);
    setOutboundOpen(false);
  }

  function openOutbound() {
    resetOutbound();
    setOutboundOpen(true);
  }

  function loadInbound(r: Inbound) {
    setEditInboundId(r.id);
    setDid(r.did);
    setCallerPattern(r.callerPattern ?? "");
    setDestType(r.destType);
    setDestId(r.destId ?? "");
    setPriority(r.priority);
    setInboundOpen(true);
  }

  function loadOutbound(r: Outbound) {
    setEditOutboundId(r.id);
    setObName(r.name);
    setObPattern(r.pattern);
    setObTrunk(r.trunkIds[0] ?? "");
    setObPerm(r.requiredPermission);
    setObEnabled(r.enabled);
    setObKept({
      stripPrefix: r.stripPrefix ?? 0,
      prepend: r.prepend ?? "",
      fallbackTrunks: r.trunkIds.slice(1),
    });
    setOutboundOpen(true);
  }

  const saveInbound = useMutation({
    mutationFn: () => {
      const body = {
        did,
        callerPattern: callerPattern || null,
        priority,
        destType,
        destId: destId || null,
      };
      if (editInboundId) {
        return api.patch(`/api/v1/admin/routes/inbound/${editInboundId}`, body);
      }
      return api.post("/api/v1/admin/routes/inbound", body);
    },
    onSuccess: () => {
      toast.success(editInboundId ? tr("Inbound route updated") : tr("Inbound route added"));
      resetInbound();
      void qc.invalidateQueries({ queryKey: ["inbound"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const saveOutbound = useMutation({
    mutationFn: () => {
      const body = {
        name: obName,
        pattern: obPattern,
        stripPrefix: obKept.stripPrefix,
        prepend: obKept.prepend,
        trunkIds: [obTrunk, ...obKept.fallbackTrunks.filter((id) => id !== obTrunk)],
        requiredPermission: obPerm,
        enabled: obEnabled,
      };
      if (editOutboundId) {
        return api.patch(`/api/v1/admin/routes/outbound/${editOutboundId}`, body);
      }
      return api.post("/api/v1/admin/routes/outbound", body);
    },
    onSuccess: () => {
      toast.success(editOutboundId ? tr("Outbound route updated") : tr("Outbound route added"));
      resetOutbound();
      void qc.invalidateQueries({ queryKey: ["outbound"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="space-y-8">
      <PageHeader icon={Route} title={t("routes.title")} tone="cyan" description={tr("Inbound DIDs, outbound patterns")} />
      <SectionCard
        title={t("routes.inbound")}
        icon={Signpost}
        tone="cyan"
        flush
        actions={
          <Button type="button" variant="solid" onClick={openInbound}>
            {t("common.create")}
          </Button>
        }
      >
        {inbound.isError ? (
          <LoadError onRetry={() => void inbound.refetch()} />
        ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{tr("DID")}</th>
              <th>{tr("Caller")}</th>
              <th>{tr("Destination")}</th>
              <th>{tr("Priority")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {inbound.data?.map((r) => (
              <tr key={r.id}>
                <td className="font-mono">{r.did}</td>
                <td className="font-mono text-xs">{r.callerPattern ?? "*"}</td>
                <td>{destinationText(r)}</td>
                <td>{r.priority}</td>
                <td className="col-actions">
                  <div className="btn-icon-row">
                    <IconBtn icon={Pencil} label={t("common.edit", { defaultValue: "Edit" })} onClick={() => loadInbound(r)} />
                    <IconBtn
                      icon={Trash2}
                      label={t("common.delete")}
                      danger
                      pending={actions.isPending(`in:${r.id}`)}
                      onClick={() =>
                        confirmDelete(tr("inbound route {{v0}}", { v0: r.did }), () =>
                          remove(
                            `in:${r.id}`,
                            `/api/v1/admin/routes/inbound/${r.id}`,
                            tr("Inbound route deleted"),
                            "inbound",
                          ),
                        )
                      }
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </SectionCard>
      <Modal
        open={inboundOpen}
        onOpenChange={(next) => {
          if (!next) resetInbound();
        }}
        title={editInboundId ? t("common.edit", { defaultValue: "Edit" }) : t("routes.inbound")}
        maxWidth="44rem"
      >
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (saveInbound.isPending) return;
            // Without a target the route would answer the DID and lead nowhere.
            if (destNeedsTarget(destType) && !destId) {
              toast.error(tr("Target: choose where the calls go"));
              return;
            }
            saveInbound.mutate();
          }}
        >
          <TextField label={tr("DID")} value={did} onChange={(e) => setDid(e.target.value)} />
          <TextField
            label={tr("Caller pattern")}
            value={callerPattern}
            onChange={(e) => setCallerPattern(e.target.value)}
          />
          <DestPicker
            className="sm:col-span-2"
            destType={destType}
            destId={destId || null}
            onChange={(t, id) => {
              setDestType(t);
              setDestId(id ?? "");
            }}
          />
          <TextField
            label={tr("Priority")}
            type="number"
            value={priority}
            onChange={(e) => setPriority(Number(e.target.value))}
          />
          <div className="flex gap-2 pb-[0.85rem]">
            <Button variant="solid" type="submit" pending={saveInbound.isPending}>
              <Plus size={16} />
              {editInboundId ? t("common.save") : t("common.create")}
            </Button>
            {editInboundId ? (
              <Button type="button" onClick={resetInbound}>
                {t("common.cancel", { defaultValue: "Cancel" })}
              </Button>
            ) : null}
          </div>
        </form>
      </Modal>
      <SectionCard
        title={t("routes.outbound")}
        icon={Route}
        tone="blue"
        flush
        actions={
          <Button type="button" variant="solid" onClick={openOutbound}>
            {t("common.create")}
          </Button>
        }
      >
        {outbound.isError ? (
          <LoadError onRetry={() => void outbound.refetch()} />
        ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{tr("Name")}</th>
              <th>{tr("Pattern")}</th>
              <th>{tr("Perm")}</th>
              <th>{t("common.enabled")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(outbound.data ?? []).length === 0 ? (
              <tr>
                <td colSpan={5} className="text-[var(--text-muted)]">
                  —
                </td>
              </tr>
            ) : (
              outbound.data?.map((r) => (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td className="font-mono">{r.pattern}</td>
                  <td className="text-xs">{permissionLabel(r.requiredPermission)}</td>
                  <td>{r.enabled ? t("common.yes") : t("common.no")}</td>
                  <td className="col-actions">
                    <div className="btn-icon-row">
                      <IconBtn icon={Pencil} label={t("common.edit", { defaultValue: "Edit" })} onClick={() => loadOutbound(r)} />
                      <IconBtn
                        icon={Trash2}
                        label={t("common.delete")}
                        danger
                        pending={actions.isPending(`out:${r.id}`)}
                        onClick={() =>
                          confirmDelete(tr("outbound route {{v0}}", { v0: r.name }), () =>
                            remove(
                              `out:${r.id}`,
                              `/api/v1/admin/routes/outbound/${r.id}`,
                              tr("Outbound route deleted"),
                              "outbound",
                            ),
                          )
                        }
                      />
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        )}
      </SectionCard>
      <Modal
        open={outboundOpen}
        onOpenChange={(next) => {
          if (!next) resetOutbound();
        }}
        title={editOutboundId ? t("common.edit", { defaultValue: "Edit" }) : t("routes.outbound")}
        maxWidth="44rem"
      >
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (saveOutbound.isPending) return;
            // A route without a trunk cannot place a call; say so instead of a bare server refusal.
            if (!obTrunk) {
              toast.error(tr("Trunk: choose the trunk this route dials through"));
              return;
            }
            saveOutbound.mutate();
          }}
        >
          <TextField label={tr("Name")} value={obName} onChange={(e) => setObName(e.target.value)} required />
          <TextField
            label={tr("Pattern")}
            className="font-mono"
            value={obPattern}
            onChange={(e) => setObPattern(e.target.value)}
            required
          />
          <SelectField
            label={tr("Trunk")}
            value={obTrunk}
            onValueChange={setObTrunk}
            required
            options={[
              { value: "", label: tr("Trunk…") },
              ...(trunks.data ?? []).map((trunk) => ({ value: trunk.id, label: trunk.name })),
            ]}
          />
          <SelectField
            label={tr("Permission")}
            value={obPerm}
            onValueChange={setObPerm}
            options={PERMISSIONS.map((p) => ({ value: p.value, label: tr(p.label) }))}
          />
          <Checkbox checked={obEnabled} onCheckedChange={setObEnabled} label={t("common.enabled")} />
          <div className="flex gap-2 pb-[0.85rem]">
            <Button variant="solid" type="submit" pending={saveOutbound.isPending}>
              <Plus size={16} />
              {editOutboundId ? t("common.save") : t("common.create")}
            </Button>
            {editOutboundId ? (
              <Button type="button" onClick={resetOutbound}>
                {t("common.cancel", { defaultValue: "Cancel" })}
              </Button>
            ) : null}
          </div>
        </form>
      </Modal>
      <SectionCard title={t("routes.blacklist")} icon={Ban} tone="coral">
        <p className="mb-3 text-sm text-[var(--text-muted)]">{t("routes.blacklistMoved")}</p>
        <Button asChild variant="solid">
<Link to="/blacklist">
          <Ban size={16} />
          {t("nav.blacklist")}
        </Link>
</Button>
      </SectionCard>
      {deleteDialog}
    </div>
  );
}
