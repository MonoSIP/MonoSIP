import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Copy, CircleHelp, KeyRound, Pencil, Trash2, Webhook, Globe } from "lucide-react";
import { api } from "../../lib/api";
import { DestPicker, destNeedsTarget } from "../../components/DestPicker";
import { LoadError, useConfirmDelete } from "../../components/feedback";
import { Button, Checkbox, IconBtn, Modal, PageHeader, SectionCard, TextAreaField, TextField, usePendingAction } from "../../components/ui";
import i18n, { tr } from "../../i18n";

function apiDocsHref(): string {
  return i18n.language.startsWith("tr")
    ? "https://www.monosip.com/tr/docs/integrations/#api"
    : "https://www.monosip.com/docs/integrations/#api";
}

const ALL_PERMS = ["cdr", "originate", "recordings", "announce", "status"] as const;

type ApiKey = {
  id: string;
  name: string;
  keyPrefix: string;
  key?: string | null;
  permissions: string[];
  allowedIps?: string[];
  prefixes?: string[];
  callsPerMinute?: number | null;
  maxConcurrent?: number | null;
  expiresAt?: string | null;
};

type IssuedKey = { key: string; barrier: string };

function listText(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isIpv6(addr: string): boolean {
  if (!/^[0-9a-f:]+$/i.test(addr)) return false;
  const halves = addr.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((h) => (h ? h.split(":") : []));
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return false;
  // "::" stands for at least one group of zeros.
  return halves.length === 2 ? groups.length <= 7 : groups.length === 8;
}

/**
 * An allowlist entry that is not an address never matches a caller, so a typo
 * would lock the key out (or be read as "no restriction") without any sign.
 */
export function isIpOrCidr(value: string): boolean {
  const [addr, prefix, ...rest] = value.split("/");
  if (rest.length) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && Number(prefix) <= (v4 ? 32 : 128))) return false;
  return v4 ? v4.slice(1).every((octet) => Number(octet) <= 255) : isIpv6(addr);
}

function isHttpUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function optionalLimit(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n > 0 ? n : Number.NaN;
}

function toLocalInput(iso?: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function KeyForm({
  apiKey,
  onClose,
  onReveal,
}: {
  apiKey: ApiKey | null;
  onClose: () => void;
  onReveal: (issued: IssuedKey) => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(apiKey?.name ?? "");
  const [perms, setPerms] = useState<string[]>(apiKey?.permissions ?? ["cdr", "originate"]);
  const [ips, setIps] = useState((apiKey?.allowedIps ?? []).join("\n"));
  const [prefixes, setPrefixes] = useState((apiKey?.prefixes ?? []).join(", "));
  const [perMinute, setPerMinute] = useState(apiKey?.callsPerMinute ? String(apiKey.callsPerMinute) : "");
  const [concurrent, setConcurrent] = useState(apiKey?.maxConcurrent ? String(apiKey.maxConcurrent) : "");
  const [expires, setExpires] = useState(toLocalInput(apiKey?.expiresAt));

  function payload() {
    if (!name.trim()) throw new Error(tr("Key name: enter a name"));
    const badIp = listText(ips).find((entry) => !isIpOrCidr(entry));
    if (badIp !== undefined) {
      throw new Error(tr("Allowed IPs: {{v0}} is not an IP address or CIDR range", { v0: badIp }));
    }
    const callsPerMinute = optionalLimit(perMinute);
    const maxConcurrent = optionalLimit(concurrent);
    if (Number.isNaN(callsPerMinute) || Number.isNaN(maxConcurrent)) {
      throw new Error(tr("Enter a whole number, or leave the limit empty"));
    }
    if (expires.trim() && Number.isNaN(new Date(expires).getTime())) {
      throw new Error(tr("Enter a date, or leave expiry empty"));
    }
    return {
      name: name.trim(),
      permissions: perms,
      allowedIps: listText(ips),
      prefixes: listText(prefixes),
      callsPerMinute,
      maxConcurrent,
      expiresAt: expires.trim() ? new Date(expires).toISOString() : null,
    };
  }

  const save = useMutation({
    mutationFn: () => {
      const body = payload();
      return apiKey
        ? api.patch(`/api/v1/admin/api-keys/${apiKey.id}`, body)
        : api.post<IssuedKey>("/api/v1/admin/api-keys", body);
    },
    onSuccess: (row) => {
      const issued = row as IssuedKey;
      void qc.invalidateQueries({ queryKey: ["api-keys"] });
      if (issued.barrier && issued.key) onReveal(issued);
      else {
        toast.success(tr("Saved"));
        onClose();
      }
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const rotate = useMutation({
    mutationFn: () => api.post<IssuedKey>(`/api/v1/admin/api-keys/${apiKey?.id}/barrier`),
    onSuccess: (row) => {
      void qc.invalidateQueries({ queryKey: ["api-keys"] });
      onReveal(row);
    },
    onError: (e) => toast.error((e as Error).message),
  });

  return (
    <form
      className="grid gap-2 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <TextField
        className="sm:col-span-2"
        label={tr("Key name")}
        icon={KeyRound}
        hint={tr("The name is a label. The key and its barrier are created for you.")}
        value={name}
        onChange={(e) => setName(e.target.value)}
        required
      />
      <div className="flex flex-wrap items-end gap-2 text-sm sm:col-span-2">
        {ALL_PERMS.map((p) => (
          <Checkbox
            key={p}
            className="rounded-lg border border-[var(--border)] px-2"
            checked={perms.includes(p)}
            onCheckedChange={() =>
              setPerms((cur) => (cur.includes(p) ? cur.filter((x) => x !== p) : [...cur, p]))
            }
            label={p}
          />
        ))}
      </div>
      <TextAreaField
        label={tr("Allowed IPs")}
        hint={tr("One IP or CIDR per line. Empty = any address.")}
        value={ips}
        onChange={(e) => setIps(e.target.value)}
      />
      <TextField
        label={tr("Number prefixes")}
        hint={tr("Comma-separated. Empty = any number.")}
        value={prefixes}
        onChange={(e) => setPrefixes(e.target.value)}
      />
      <TextField
        label={tr("Calls per minute")}
        hint={tr("Empty = no cap.")}
        inputMode="numeric"
        value={perMinute}
        onChange={(e) => setPerMinute(e.target.value)}
      />
      <TextField
        label={tr("Concurrent calls")}
        hint={tr("Empty = no cap.")}
        inputMode="numeric"
        value={concurrent}
        onChange={(e) => setConcurrent(e.target.value)}
      />
      <TextField
        className="sm:col-span-2"
        label={tr("Expires")}
        hint={tr("Empty = never.")}
        type="datetime-local"
        value={expires}
        onChange={(e) => setExpires(e.target.value)}
      />
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button variant="solid" type="submit" pending={save.isPending}>
          {tr("Save")}
        </Button>
        {apiKey ? (
          <Button
            type="button"
            pending={rotate.isPending}
            onClick={() => {
              if (!rotate.isPending) rotate.mutate();
            }}
          >
            {tr("New barrier")}
          </Button>
        ) : null}
        <Button type="button" onClick={onClose}>
          {tr("Cancel")}
        </Button>
      </div>
    </form>
  );
}

function IssuedSecrets({ issued, onClose }: { issued: IssuedKey; onClose: () => void }) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-[var(--text-muted)]">{tr("The barrier is shown only once. Copy it now.")}</p>
      <SecretLine label={tr("Key")} value={issued.key} />
      <SecretLine label={tr("Key barrier")} value={issued.barrier} />
      <Button variant="solid" type="button" onClick={onClose}>
        {tr("Done")}
      </Button>
    </div>
  );
}

function SecretLine({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="mb-1 text-sm text-[var(--text-muted)]">{label}</div>
      <div className="flex items-start gap-2">
        <code className="block min-w-0 flex-1 break-all rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 font-mono text-xs">
          {value}
        </code>
        <IconBtn
          icon={Copy}
          label={tr("Copy")}
          onClick={() => {
            void navigator.clipboard.writeText(value).then(
              () => toast.success(tr("Copied")),
              () => toast.error(tr("Copy failed")),
            );
          }}
        />
      </div>
    </div>
  );
}

type Widget = {
  id: string;
  publicKey: string;
  name: string;
  number: string;
  destType: string;
  destId: string | null;
  allowedOrigins?: string[];
  browserCallEnabled?: boolean;
  callbackEnabled?: boolean;
  callbackPrefixes?: string[];
  enabled: boolean;
  buttonText?: string;
};

function embedCode(widget: Widget): string {
  return `<script src="${window.location.origin}/widget.js" data-widget="${widget.publicKey}" async></script>`;
}

/**
 * Create and edit share one form. It starts empty for a new widget: example
 * values live in the placeholders, because a pre-filled field is saved as typed.
 */
function WidgetForm({ widget, onClose }: { widget: Widget | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(widget?.name ?? "");
  const [number, setNumber] = useState(widget?.number ?? "");
  const [destType, setDestType] = useState(widget?.destType ?? "queue");
  const [destId, setDestId] = useState<string | null>(widget?.destId ?? null);
  const [origins, setOrigins] = useState((widget?.allowedOrigins ?? []).join("\n"));
  const [callback, setCallback] = useState(widget?.callbackEnabled ?? false);
  const [prefixes, setPrefixes] = useState((widget?.callbackPrefixes ?? []).join(", "));
  const [enabled, setEnabled] = useState(widget?.enabled ?? true);

  function problem(): string | null {
    if (!name.trim()) return tr("Name: enter a name for the widget");
    if (!/^\d{2,20}$/.test(number)) return tr("Virtual DID: enter 2 to 20 digits");
    if (destNeedsTarget(destType) && !destId) return tr("Target: choose where the calls go");
    // Without prefixes the server refuses every call-back request.
    if (callback && listText(prefixes).length === 0) return tr("Call-back prefixes: enter at least one prefix");
    return null;
  }

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        number,
        destType,
        destId,
        allowedOrigins: listText(origins),
        callbackEnabled: callback,
        callbackPrefixes: listText(prefixes),
        enabled,
      };
      return widget
        ? api.patch<Widget>(`/api/v1/admin/widgets/${widget.id}`, body)
        : api.post<Widget>("/api/v1/admin/widgets", { ...body, browserCallEnabled: true });
    },
    onSuccess: (row) => {
      toast.success(widget ? tr("Saved") : tr("Widget {{v0}} created", { v0: row.publicKey }));
      onClose();
      void qc.invalidateQueries({ queryKey: ["widgets"] });
    },
    onError: (e) => toast.error((e as Error).message),
  });

  return (
    <form
      className="grid gap-3 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (save.isPending) return;
        const error = problem();
        if (error) toast.error(error);
        else save.mutate();
      }}
    >
      {widget ? (
        <div className="sm:col-span-2">
          <div className="mb-1 text-sm text-[var(--text-muted)]">{tr("Embed code")}</div>
          <div className="flex items-start gap-2">
            <code className="block min-w-0 flex-1 break-all rounded-lg bg-[var(--bg)] p-2 font-mono text-xs">
              {embedCode(widget)}
            </code>
            <IconBtn
              icon={Copy}
              label={tr("Copy embed")}
              onClick={() => {
                void navigator.clipboard.writeText(embedCode(widget)).then(
                  () => toast.success(tr("Embed code copied")),
                  () => toast.error(tr("Copy failed")),
                );
              }}
            />
          </div>
        </div>
      ) : null}
      <TextField
        label={tr("Name")}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={tr("Website")}
        aria-required
      />
      <TextField
        label={tr("Virtual DID")}
        className="font-mono"
        value={number}
        onChange={(e) => setNumber(e.target.value.replace(/\D/g, ""))}
        placeholder="7001"
        inputMode="numeric"
        aria-required
      />
      <div className="sm:col-span-2">
        <DestPicker
          destType={destType}
          destId={destId}
          onChange={(nextType, id) => {
            setDestType(nextType);
            setDestId(id);
          }}
        />
      </div>
      <TextAreaField
        className="sm:col-span-2"
        label={tr("Allowed websites")}
        hint={tr("One host per line (www.example.com or *.example.com). Empty = any.")}
        value={origins}
        onChange={(e) => setOrigins(e.target.value)}
      />
      <Checkbox checked={callback} onCheckedChange={setCallback} label={tr("Enable call-back form")} />
      <TextField
        label={tr("Call-back prefixes")}
        value={prefixes}
        onChange={(e) => setPrefixes(e.target.value)}
        disabled={!callback}
        placeholder="05, 90"
        hint={tr("Comma-separated. Only numbers starting with one of these are called back.")}
      />
      {widget ? (
        <Checkbox className="sm:col-span-2" checked={enabled} onCheckedChange={setEnabled} label={tr("Enabled")} />
      ) : null}
      <Button variant="solid" className="sm:col-span-2" type="submit" pending={save.isPending}>
        {widget ? tr("Save") : tr("Create widget")}
      </Button>
    </form>
  );
}

export function IntegrationsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = usePendingAction();
  const { confirmDelete, dialog: deleteDialog } = useConfirmDelete();
  const [url, setUrl] = useState("");
  const [editor, setEditor] = useState<ApiKey | "new" | null>(null);
  const [reveal, setReveal] = useState<IssuedKey | null>(null);
  const [hookOpen, setHookOpen] = useState(false);
  const [widgetEditor, setWidgetEditor] = useState<Widget | "new" | null>(null);

  const webhooks = useQuery({
    queryKey: ["webhooks"],
    queryFn: () => api.get<Array<{ id: string; url: string; active: boolean }>>("/api/v1/admin/webhooks"),
  });
  const keys = useQuery({
    queryKey: ["api-keys"],
    queryFn: () =>
      api.get<ApiKey[]>("/api/v1/admin/api-keys"),
  });
  const widgets = useQuery({
    queryKey: ["widgets"],
    queryFn: () => api.get<Widget[]>("/api/v1/admin/widgets"),
  });

  const addHook = useMutation({
    mutationFn: () =>
      api.post("/api/v1/admin/webhooks", {
        url: url.trim(),
        events: ["call.ended", "call.missed"],
        active: true,
      }),
    onSuccess: () => {
      toast.success(tr("Webhook created"));
      setHookOpen(false);
      setUrl("");
      void qc.invalidateQueries({ queryKey: ["webhooks"] });
    },
    onError: (e) => toast.error((e as Error).message),
  });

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

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Webhook}
        title={t("nav.integrations")}
        tone="blue"
        description={tr("Webhooks, API keys, widgets")}
      />
      <SectionCard
        title={tr("Webhooks")}
        icon={Webhook}
        tone="coral"
        flush
        actions={
          <Button type="button" variant="solid" onClick={() => setHookOpen(true)}>
            {t("common.create")}
          </Button>
        }
      >
        {webhooks.isError ? (
          <LoadError onRetry={() => void webhooks.refetch()} />
        ) : (
        <table className="table">
          <thead>
            <tr>
              <th className="col-grow">{tr("Webhook URL")}</th>
              <th className="col-actions">{t("common.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {webhooks.data?.map((w) => (
              <tr key={w.id}>
                <td className="col-grow truncate">{w.url}</td>
                <td className="col-actions">
                  <div className="btn-icon-row">
                    <Button
                      type="button"
                      pending={actions.isPending(`hook-test:${w.id}`)}
                      onClick={() =>
                        void actions.run(`hook-test:${w.id}`, async () => {
                          try {
                            const r = await api.post<{ ok: boolean; status?: number; error?: string }>(
                              `/api/v1/admin/webhooks/${w.id}/test`,
                            );
                            toast[r.ok ? "success" : "error"](
                              r.ok ? tr("Test OK ({{status}})", { status: r.status ?? "" }) : r.error ?? tr("Test failed"),
                            );
                          } catch (e) {
                            toast.error((e as Error).message);
                          }
                        })
                      }
                    >
                      {tr("Test")}
                    </Button>
                    <IconBtn
                      icon={Trash2}
                      label={t("common.delete")}
                      danger
                      pending={actions.isPending(`hook:${w.id}`)}
                      onClick={() =>
                        confirmDelete(tr("webhook {{v0}}", { v0: w.url }), () =>
                          remove(`hook:${w.id}`, `/api/v1/admin/webhooks/${w.id}`, tr("Webhook deleted"), "webhooks"),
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
        open={hookOpen}
        onOpenChange={(open) => {
          setHookOpen(open);
          // The next webhook starts from an empty field, not from an abandoned draft.
          if (!open) setUrl("");
        }}
        title={tr("Webhooks")}
      >
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (addHook.isPending) return;
            if (!isHttpUrl(url.trim())) {
              toast.error(tr("Webhook URL: enter an address that starts with http:// or https://"));
              return;
            }
            addHook.mutate();
          }}
        >
          <TextField
            label={tr("Webhook URL")}
            icon={Webhook}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/webhook"
            inputMode="url"
            aria-required
          />
          <Button variant="solid" type="submit" pending={addHook.isPending}>
            {t("common.create")}
          </Button>
        </form>
      </Modal>
      <SectionCard
        title={tr("Website call widgets")}
        icon={Globe}
        tone="cyan"
        flush
        actions={
          <Button type="button" variant="solid" onClick={() => setWidgetEditor("new")}>
            {tr("Create widget")}
          </Button>
        }
      >
        <p className="px-4 pb-3 text-sm text-[var(--text-muted)]">
          {tr("Embed a “Call us” button on any site. Visitors talk over WebRTC or leave a number for call-back.")}
        </p>
        {widgets.isError ? (
          <LoadError onRetry={() => void widgets.refetch()} />
        ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{tr("Name")}</th>
              <th>{tr("Virtual DID")}</th>
              <th className="col-grow">{tr("Key")}</th>
              <th className="col-actions">{t("common.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {(widgets.data ?? []).map((w) => (
              <tr key={w.id}>
                <td>{w.enabled ? w.name : tr("{{v0}} (disabled)", { v0: w.name })}</td>
                <td className="font-mono">{w.number}</td>
                <td className="col-grow font-mono text-xs">{w.publicKey}</td>
                <td className="col-actions">
                  <div className="btn-icon-row">
                    <IconBtn icon={Pencil} label={tr("Edit")} onClick={() => setWidgetEditor(w)} />
                    <IconBtn
                      icon={Trash2}
                      label={tr("Delete")}
                      danger
                      pending={actions.isPending(`widget:${w.id}`)}
                      onClick={() =>
                        confirmDelete(tr("widget {{v0}}", { v0: w.name }), () =>
                          remove(`widget:${w.id}`, `/api/v1/admin/widgets/${w.id}`, tr("Widget deleted"), "widgets"),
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
        open={widgetEditor !== null}
        onOpenChange={(open) => {
          if (!open) setWidgetEditor(null);
        }}
        title={widgetEditor === null || widgetEditor === "new" ? tr("Create widget") : widgetEditor.name}
        maxWidth="44rem"
      >
        {widgetEditor ? (
          <WidgetForm
            key={widgetEditor === "new" ? "new" : widgetEditor.id}
            widget={widgetEditor === "new" ? null : widgetEditor}
            onClose={() => setWidgetEditor(null)}
          />
        ) : null}
      </Modal>
      <SectionCard
        title={tr("API keys")}
        icon={KeyRound}
        tone="blue"
        flush
        actions={
          <Button
            type="button"
            variant="solid"
            onClick={() => {
              setReveal(null);
              setEditor("new");
            }}
          >
            {tr("Add key")}
          </Button>
        }
      >
        <p className="px-4 pb-3 text-sm text-[var(--text-muted)]">
          {tr("Add as many keys as you need. Each one keeps its own permissions.")}
        </p>
        {keys.isError ? (
          <LoadError onRetry={() => void keys.refetch()} />
        ) : (
        <div className="overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>{tr("Name")}</th>
              <th>{tr("Key")}</th>
              <th className="col-grow">{tr("Permissions")}</th>
              <th className="col-actions">{t("common.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {(keys.data ?? []).length === 0 ? (
              <tr>
                <td colSpan={4} className="text-[var(--text-muted)]">
                  {tr("No API keys yet.")}
                </td>
              </tr>
            ) : (
              keys.data?.map((k) => {
                const kp = k.permissions ?? [];
                return (
                  <tr key={k.id}>
                    <td>{k.name}</td>
                    <td className="font-mono whitespace-nowrap">{k.key || k.keyPrefix}</td>
                    <td className="text-[var(--text-muted)]">{kp.length ? kp.join(", ") : "—"}</td>
                    <td className="col-actions">
                      <span className="inline-flex items-center gap-3">
                        <IconBtn
                          icon={Pencil}
                          label={tr("Edit")}
                          onClick={() => {
                            setReveal(null);
                            setEditor(k);
                          }}
                        />
                        <IconBtn
                          icon={Trash2}
                          label={tr("Revoke")}
                          danger
                          pending={actions.isPending(`key:${k.id}`)}
                          onClick={() => {
                            if (actions.isPending(`key:${k.id}`)) return;
                            confirmDelete(tr("API key {{v0}}", { v0: k.name }), () => {
                              // A form left open on the revoked key would save into nothing.
                              setEditor((cur) => (cur !== null && cur !== "new" && cur.id === k.id ? null : cur));
                              return remove(
                                `key:${k.id}`,
                                `/api/v1/admin/api-keys/${k.id}`,
                                tr("API key revoked"),
                                "api-keys",
                              );
                            });
                          }}
                        />
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
        </div>
        )}
      </SectionCard>
      <Modal
        open={editor !== null || reveal !== null}
        onOpenChange={(open) => {
          if (!open) {
            setEditor(null);
            setReveal(null);
          }
        }}
        title={reveal ? tr("Key barrier") : editor === "new" ? tr("Add key") : tr("Edit")}
        maxWidth="44rem"
        dismissable={!reveal}
        headerAside={
          <a
            href={apiDocsHref()}
            target="_blank"
            rel="noreferrer"
            aria-label={tr("API documentation")}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-muted)] no-underline hover:bg-[var(--bg-soft)] hover:text-[var(--text)]"
          >
            <CircleHelp size={18} strokeWidth={2.25} />
          </a>
        }
      >
        {reveal ? (
          <IssuedSecrets issued={reveal} onClose={() => setReveal(null)} />
        ) : editor ? (
          <KeyForm
            key={editor === "new" ? "new" : editor.id}
            apiKey={editor === "new" ? null : editor}
            onClose={() => setEditor(null)}
            onReveal={(issued) => {
              setEditor(null);
              setReveal(issued);
            }}
          />
        ) : null}
      </Modal>
      {deleteDialog}
    </div>
  );
}
