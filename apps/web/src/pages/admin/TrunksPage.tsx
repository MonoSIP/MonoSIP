import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Cable, Link2, Pencil, Plus, Power, RefreshCw, ShieldBan, Trash2 } from "lucide-react";
import { formatCallerId, parseCallerId } from "@monosip/shared";
import { api } from "../../lib/api";
import { DIAL_COUNTRIES } from "../../lib/dialCountries";
import { Button, Checkbox, IconBtn, Modal, PageHeader, SectionCard, SelectField, TextAreaField, TextField, usePendingAction } from "../../components/ui";
import { LoadError, useConfirmDelete } from "../../components/feedback";
import { tr } from "../../i18n";

// The status is stored as Asterisk reports it; the common states get a readable name.
const STATUS_LABELS: Record<string, string> = {
  unknown: "Unknown",
  unreachable: "Unreachable",
  reachable: "Reachable",
  registered: "Registered",
};

function statusLabel(status: string): string {
  const known = STATUS_LABELS[status];
  return known ? tr(known) : status;
}

/** A host name, IPv4 or IPv6 address: anything else ends up verbatim in the SIP config. */
function validHost(host: string): boolean {
  return /^[A-Za-z0-9[]([A-Za-z0-9.:[\]-]*[A-Za-z0-9\]])?$/.test(host.trim());
}

type DialSettings = {
  allowedCountries?: string[];
  blockedCountries?: string[];
};

function normalizeIsoList(codes: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of codes) {
    const c = raw.trim().toUpperCase();
    if (!c || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}

function toggleCode(list: string[], code: string): string[] {
  const c = code.toUpperCase();
  return list.includes(c) ? list.filter((x) => x !== c) : [...list, c];
}

const KNOWN_CODES = new Set(DIAL_COUNTRIES.map((c) => c.code));

/**
 * The common countries plus any selected code outside that list (typed in the
 * extra-ISO field or loaded from settings), so every active code has a chip
 * that shows it is on and lets the admin turn it off again.
 */
function countryChips(selected: string[]): Array<{ code: string; label: string }> {
  return [
    ...DIAL_COUNTRIES,
    ...selected.filter((c) => !KNOWN_CODES.has(c)).map((code) => ({ code, label: "" })),
  ];
}

type Trunk = {
  id: string;
  name: string;
  host: string;
  port: number;
  transport: string;
  authType: string;
  username?: string | null;
  callerId?: string | null;
  fromDomain?: string | null;
  outboundProxy?: string | null;
  register?: boolean;
  codecs?: string[];
  maxChannels?: number;
  notes?: string | null;
  enabled: boolean;
  status: string;
  latencyMs?: number | null;
};

type InboundRoute = {
  id: string;
  did: string;
  destType: string;
  destId: string | null;
};

type TrunkForm = {
  name: string;
  host: string;
  port: number;
  transport: "udp" | "tcp" | "tls";
  authType: "userpass" | "ip";
  username: string;
  callerId: string;
  secret: string;
  fromDomain: string;
  outboundProxy: string;
  register: boolean;
  codecs: string;
  maxChannels: number;
  notes: string;
  enabled: boolean;
};

const emptyForm = (): TrunkForm => ({
  name: "",
  host: "",
  port: 5060,
  transport: "udp",
  authType: "userpass",
  username: "",
  callerId: "",
  secret: "",
  fromDomain: "",
  outboundProxy: "",
  register: true,
  codecs: "ulaw,alaw",
  maxChannels: 10,
  notes: "",
  enabled: true,
});

function trunkToForm(tr: Trunk): TrunkForm {
  return {
    name: tr.name,
    host: tr.host,
    port: tr.port ?? 5060,
    transport: (tr.transport as TrunkForm["transport"]) || "udp",
    authType: (tr.authType as TrunkForm["authType"]) || "userpass",
    username: tr.username ?? "",
    callerId: tr.callerId ?? "",
    secret: "",
    fromDomain: tr.fromDomain ?? "",
    outboundProxy: tr.outboundProxy ?? "",
    register: tr.register !== false,
    codecs: (tr.codecs ?? ["ulaw", "alaw"]).join(","),
    maxChannels: tr.maxChannels ?? 10,
    notes: tr.notes ?? "",
    enabled: tr.enabled,
  };
}

function formPayload(form: TrunkForm, forCreate: boolean) {
  const codecs = form.codecs
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const body: Record<string, unknown> = {
    name: form.name.trim(),
    host: form.host.trim(),
    port: form.port,
    transport: form.transport,
    authType: form.authType,
    username: form.authType === "userpass" ? form.username.trim() || null : null,
    callerId: (() => {
      const raw = form.callerId.trim();
      // The submit handler refuses a caller ID that does not parse, so a
      // non-empty value here always parses, and formats to a non-empty string.
      const parsed = raw ? parseCallerId(raw) : null;
      return parsed ? formatCallerId(parsed) : null;
    })(),
    fromDomain: form.fromDomain.trim() || null,
    outboundProxy: form.outboundProxy.trim() || null,
    register: form.authType === "userpass" ? form.register : false,
    codecs: codecs.length ? codecs : ["ulaw", "alaw"],
    maxChannels: form.maxChannels,
    notes: form.notes.trim() || null,
    enabled: form.enabled,
  };
  if (form.secret.trim()) body.secret = form.secret;
  else if (forCreate && form.authType === "userpass") body.secret = form.secret;
  return body;
}

export function TrunksPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = usePendingAction();
  const { confirmDelete, dialog: deleteDialog } = useConfirmDelete();
  const [form, setForm] = useState<TrunkForm>(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [allowedCountries, setAllowedCountries] = useState<string[]>(["TR"]);
  const [blockedCountries, setBlockedCountries] = useState<string[]>([]);
  const [allowExtra, setAllowExtra] = useState("");
  const [blockExtra, setBlockExtra] = useState("");
  const [allowAllIntl, setAllowAllIntl] = useState(false);

  const list = useQuery({
    queryKey: ["trunks"],
    queryFn: () => api.get<Trunk[]>("/api/v1/admin/trunks"),
  });
  const inbound = useQuery({
    queryKey: ["routes-inbound"],
    queryFn: () => api.get<InboundRoute[]>("/api/v1/admin/routes/inbound"),
  });
  const dialSettings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.get<DialSettings>("/api/v1/admin/settings"),
  });

  useEffect(() => {
    if (!dialSettings.data) return;
    const allowed = normalizeIsoList(dialSettings.data.allowedCountries ?? ["TR"]);
    const all = allowed.includes("ALL") || allowed.includes("INTL");
    setAllowAllIntl(all);
    setAllowedCountries(all ? allowed.filter((c) => c !== "ALL" && c !== "INTL") : allowed);
    setBlockedCountries(normalizeIsoList(dialSettings.data.blockedCountries ?? []));
  }, [dialSettings.data]);

  const saveDialPolicy = useMutation({
    mutationFn: () => {
      const allowed = allowAllIntl
        ? ["ALL"]
        : normalizeIsoList(allowedCountries);
      return api.patch("/api/v1/admin/settings", {
        allowedCountries: allowed.length ? allowed : ["TR"],
        blockedCountries: normalizeIsoList(blockedCountries),
      });
    },
    onSuccess: () => {
      toast.success(tr("Saved"));
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const didsByNote = useMemo(() => {
    const routes = inbound.data ?? [];
    return routes.map((r) => r.did).filter(Boolean);
  }, [inbound.data]);

  const save = useMutation({
    mutationFn: async () => {
      const body = formPayload(form, !editingId);
      if (editingId) return api.patch(`/api/v1/admin/trunks/${editingId}`, body);
      return api.post("/api/v1/admin/trunks", body);
    },
    onSuccess: () => {
      toast.success(editingId ? tr("Saved") : tr("Provider added"));
      setForm(emptyForm());
      setEditingId(null);
      setFormOpen(false);
      void qc.invalidateQueries({ queryKey: ["trunks"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  function startEdit(tr: Trunk) {
    setEditingId(tr.id);
    setForm(trunkToForm(tr));
    setFormOpen(true);
  }

  function openCreate() {
    setEditingId(null);
    setForm(emptyForm());
    setFormOpen(true);
  }

  function cancelEdit() {
    setEditingId(null);
    setForm(emptyForm());
    setFormOpen(false);
  }

  async function toggle(tr: Trunk) {
    await api.patch(`/api/v1/admin/trunks/${tr.id}`, { enabled: !tr.enabled });
    void qc.invalidateQueries({ queryKey: ["trunks"] });
  }

  async function refreshStatus(id: string) {
    try {
      const s = await api.get<{ status: string; latencyMs?: number }>(
        `/api/v1/admin/trunks/${id}/status`,
      );
      toast.message(`${statusLabel(s.status)}${s.latencyMs != null ? ` · ${s.latencyMs}ms` : ""}`);
      void qc.invalidateQueries({ queryKey: ["trunks"] });
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  const set = <K extends keyof TrunkForm>(key: K, value: TrunkForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Cable}
        title={t("trunks.title")}
        tone="coral"
        description={t("trunks.blurb")}
      />

      <SectionCard
        title={tr("Trunk list")}
        icon={Cable}
        tone="blue"
        flush
        actions={
          <Button type="button" variant="solid" onClick={openCreate}>
            {t("trunks.addProvider")}
          </Button>
        }
      >
        {list.isError ? (
          <LoadError onRetry={() => void list.refetch()} />
        ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{t("trunks.name")}</th>
              <th>{t("trunks.host")}</th>
              <th>{t("trunks.transport")}</th>
              <th>{t("common.status")}</th>
              <th>{t("common.enabled")}</th>
              <th>{t("common.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.map((trow) => (
              <tr key={trow.id}>
                <td>
                  <div className="font-medium">{trow.name}</div>
                  {trow.username ? (
                    <div className="font-mono text-xs text-[var(--text-muted)]">{trow.username}</div>
                  ) : (
                    <div className="text-xs text-[var(--text-muted)]">{t("trunks.authIp")}</div>
                  )}
                  {trow.callerId ? (
                    <div className="font-mono text-xs">{trow.callerId}</div>
                  ) : null}
                </td>
                <td className="font-mono text-sm">
                  {trow.host}:{trow.port ?? 5060}
                </td>
                <td className="uppercase text-sm">{trow.transport ?? "udp"}</td>
                <td>
                  <span className="badge">{statusLabel(trow.status)}</span>
                  {trow.latencyMs != null ? ` ${trow.latencyMs}ms` : ""}
                </td>
                <td>{trow.enabled ? t("common.yes") : t("common.no")}</td>
                <td className="col-actions">
                  <div className="btn-icon-row">
                    <IconBtn icon={Pencil} label={t("common.edit")} onClick={() => startEdit(trow)} />
                    <IconBtn
                      icon={Power}
                      label={trow.enabled ? t("trunks.disable") : t("trunks.enable")}
                      pending={actions.isPending(`toggle:${trow.id}`)}
                      onClick={() =>
                        void actions.run(`toggle:${trow.id}`, () =>
                          toggle(trow).catch((e: Error) => toast.error(e.message)),
                        )
                      }
                    />
                    <IconBtn
                      icon={RefreshCw}
                      label={t("trunks.status")}
                      pending={actions.isPending(`status:${trow.id}`)}
                      onClick={() => void actions.run(`status:${trow.id}`, () => refreshStatus(trow.id))}
                    />
                    <IconBtn
                      icon={Trash2}
                      label={t("common.delete")}
                      danger
                      pending={actions.isPending(`delete:${trow.id}`)}
                      onClick={() =>
                        confirmDelete(tr("trunk {{v0}}", { v0: trow.name }), () =>
                          actions.run(`delete:${trow.id}`, async () => {
                            try {
                              await api.delete(`/api/v1/admin/trunks/${trow.id}`);
                              toast.success(tr("Trunk deleted"));
                              if (editingId === trow.id) cancelEdit();
                              void qc.invalidateQueries({ queryKey: ["trunks"] });
                            } catch (e) {
                              // A trunk still used by a route is refused with a message naming the route.
                              toast.error((e as Error).message);
                            }
                          }),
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
      {deleteDialog}

      <Modal
        open={formOpen}
        onOpenChange={(next) => {
          if (!next) cancelEdit();
        }}
        title={editingId ? t("trunks.edit") : t("trunks.addProvider")}
        maxWidth="52rem"
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (save.isPending) return;
            if (form.callerId.trim() && !parseCallerId(form.callerId)) return;
            if (!validHost(form.host)) {
              toast.error(tr("Host must be a host name or an IP address"));
              return;
            }
            save.mutate();
          }}
        >
        <div className="grid gap-3 md:grid-cols-2">
          <TextField
            label={t("trunks.name")}
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
            placeholder={tr("Netgsm / Turkcell / Custom")}
            required
          />
          <TextField
            label={t("trunks.host")}
            className="font-mono"
            value={form.host}
            onChange={(e) => set("host", e.target.value)}
            placeholder="sip.provider.example"
            hint={form.host.trim() && !validHost(form.host) ? tr("Host must be a host name or an IP address") : undefined}
            aria-invalid={!!(form.host.trim() && !validHost(form.host))}
            required
          />
          <TextField
            label={t("trunks.port")}
            type="number"
            min={1}
            max={65535}
            value={form.port}
            onChange={(e) => set("port", Number(e.target.value) || 5060)}
          />
          <SelectField
            label={t("trunks.transport")}
            value={form.transport}
            onValueChange={(next) => set("transport", next as TrunkForm["transport"])}
            options={[
              { value: "udp", label: tr("UDP") },
              { value: "tcp", label: tr("TCP") },
              { value: "tls", label: tr("TLS") },
            ]}
          />
          <SelectField
            label={t("trunks.authType")}
            value={form.authType}
            onValueChange={(next) => set("authType", next as TrunkForm["authType"])}
            options={[
              { value: "userpass", label: t("trunks.authUserpass") },
              { value: "ip", label: t("trunks.authIp") },
            ]}
          />
          <TextField
            label={t("trunks.maxChannels")}
            type="number"
            min={1}
            max={100}
            value={form.maxChannels}
            onChange={(e) => set("maxChannels", Number(e.target.value) || 1)}
          />
        </div>

        {form.authType === "userpass" ? (
          <div className="grid gap-3 md:grid-cols-2">
            <TextField
              label={t("trunks.username")}
              className="font-mono"
              value={form.username}
              onChange={(e) => set("username", e.target.value)}
              autoComplete="off"
            />
            <TextField
              label={`${t("trunks.secret")}${editingId ? ` (${t("trunks.secretKeep")})` : ""}`}
              className="font-mono"
              type="password"
              value={form.secret}
              onChange={(e) => set("secret", e.target.value)}
              autoComplete="new-password"
              required={!editingId}
            />
            <Checkbox
              className="md:col-span-2"
              checked={form.register}
              onCheckedChange={(next) => set("register", next)}
              label={t("trunks.register")}
            />
          </div>
        ) : (
          <p className="text-xs text-[var(--text-muted)]">{t("trunks.authIpHint")}</p>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          <TextField
            label={t("trunks.callerId")}
            hint={
              form.callerId.trim() && !parseCallerId(form.callerId)
                ? t("trunks.callerIdInvalid")
                : t("trunks.callerIdHint")
            }
            className="font-mono md:col-span-2"
            value={form.callerId}
            onChange={(e) => set("callerId", e.target.value)}
            placeholder="Acme <+442045773102>"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={!!(form.callerId.trim() && !parseCallerId(form.callerId))}
          />
          <TextField
            label={t("trunks.fromDomain")}
            className="font-mono"
            value={form.fromDomain}
            onChange={(e) => set("fromDomain", e.target.value)}
            placeholder={tr("realm.example (optional)")}
          />
          <TextField
            label={t("trunks.outboundProxy")}
            className="font-mono"
            value={form.outboundProxy}
            onChange={(e) => set("outboundProxy", e.target.value)}
            placeholder="proxy.example:5060"
          />
          <TextField
            label={t("trunks.codecs")}
            className="font-mono md:col-span-2"
            value={form.codecs}
            onChange={(e) => set("codecs", e.target.value)}
            placeholder={tr("ulaw,alaw,g722")}
          />
          <TextAreaField
            label={t("trunks.notes")}
            className="md:col-span-2 min-h-[4.5rem]"
            value={form.notes}
            onChange={(e) => set("notes", e.target.value)}
            placeholder={t("trunks.notesPlaceholder")}
          />
          <Checkbox
            checked={form.enabled}
            onCheckedChange={(next) => set("enabled", next)}
            label={t("common.enabled")}
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            variant="solid"
            type="submit"
            disabled={!!(form.callerId.trim() && !parseCallerId(form.callerId))}
            pending={save.isPending}
          >
            <Plus size={16} />
            {editingId ? t("common.save") : t("trunks.add")}
          </Button>
          <Button asChild variant="soft">
<Link  to="/routes">
            <Link2 size={16} />
            {t("trunks.manageDids")}
          </Link>
</Button>
        </div>
        </form>
      </Modal>

      {didsByNote.length ? (
        <p className="text-sm text-[var(--text-muted)]">
          {t("trunks.didSummary", { count: didsByNote.length })}:{" "}
          <span className="font-mono">{didsByNote.slice(0, 8).join(", ")}</span>
          {didsByNote.length > 8 ? "…" : ""}
        </p>
      ) : (
        <p className="text-sm text-[var(--text-muted)]">{t("trunks.noDids")}</p>
      )}

      <SectionCard title={t("trunks.dialPolicy")} icon={ShieldBan} tone="coral" className="space-y-4">
        <p className="text-sm text-[var(--text-muted)]">{t("trunks.dialPolicyHint")}</p>

        <Checkbox
          checked={allowAllIntl}
          onCheckedChange={setAllowAllIntl}
          label={t("trunks.allowAllIntl")}
        />

        {!allowAllIntl && (
          <div className="space-y-2">
            <div className="text-sm font-medium">{t("trunks.allowedCountries")}</div>
            <p className="text-xs text-[var(--text-muted)]">{t("trunks.allowedCountriesHint")}</p>
            <div className="flex flex-wrap gap-1.5">
              {countryChips(allowedCountries).map((c) => {
                const on = allowedCountries.includes(c.code);
                return (
                  <Button
                    key={`allow-${c.code}`}
                    type="button"
                    size="1"
                    variant={on ? "solid" : "soft"}
                    aria-pressed={on}
                    onClick={() => setAllowedCountries((list) => toggleCode(list, c.code))}
                  >
                    {c.code}
                    <span className="opacity-70">{c.label}</span>
                  </Button>
                );
              })}
            </div>
            <div className="toolbar">
              <TextField
                label={t("trunks.extraIso")}
                className="font-mono w-[7.5rem]"
                value={allowExtra}
                onChange={(e) => setAllowExtra(e.target.value.toUpperCase())}
                placeholder={tr("ISO")}
                maxLength={3}
              />
              <Button
                type="button"
                onClick={() => {
                  const codes = normalizeIsoList(allowExtra.split(/[,\s]+/));
                  if (!codes.length) return;
                  setAllowedCountries((list) => normalizeIsoList([...list, ...codes]));
                  setAllowExtra("");
                }}
              >
                {t("common.add")}
              </Button>
            </div>
          </div>
        )}

        <div className="space-y-2">
          <div className="text-sm font-medium">{t("trunks.blockedCountries")}</div>
          <p className="text-xs text-[var(--text-muted)]">{t("trunks.blockedCountriesHint")}</p>
          <div className="flex flex-wrap gap-1.5">
            {countryChips(blockedCountries).map((c) => {
              const on = blockedCountries.includes(c.code);
              return (
                <Button
                  key={`block-${c.code}`}
                  type="button"
                  size="1"
                  variant={on ? "solid" : "soft"}
                  color={on ? "red" : "gray"}
                  aria-pressed={on}
                  onClick={() => setBlockedCountries((list) => toggleCode(list, c.code))}
                >
                  {c.code}
                  <span className="opacity-70">{c.label}</span>
                </Button>
              );
            })}
          </div>
          <div className="toolbar">
            <TextField
              label={t("trunks.extraIso")}
              className="font-mono w-[7.5rem]"
              value={blockExtra}
              onChange={(e) => setBlockExtra(e.target.value.toUpperCase())}
              placeholder={tr("ISO")}
              maxLength={3}
            />
            <Button
              type="button"
              onClick={() => {
                const codes = normalizeIsoList(blockExtra.split(/[,\s]+/));
                if (!codes.length) return;
                setBlockedCountries((list) => normalizeIsoList([...list, ...codes]));
                setBlockExtra("");
              }}
            >
              {t("common.add")}
            </Button>
          </div>
        </div>

        <Button
          variant="solid"
          type="button"
          pending={saveDialPolicy.isPending}
          onClick={() => {
            if (!saveDialPolicy.isPending) saveDialPolicy.mutate();
          }}
        >
          {t("trunks.saveDialPolicy")}
        </Button>
      </SectionCard>
    </div>
  );
}
