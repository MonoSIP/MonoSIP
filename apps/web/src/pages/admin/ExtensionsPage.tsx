import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Copy, Download, KeyRound, Pencil, Trash2, Upload, UserPlus, Users } from "lucide-react";
import { api } from "../../lib/api";
import { DestPicker } from "../../components/DestPicker";
import { Button, Checkbox, IconBtn, Modal, PageHeader, SectionCard, SelectField, SelectInput, TextField, Switch, usePendingAction } from "../../components/ui";
import { LoadError, useConfirmDelete } from "../../components/feedback";
import { tr } from "../../i18n";

type Ext = {
  id: string;
  number: string;
  name: string;
  email?: string | null;
  dnd: boolean;
  portalEnabled: boolean;
  recordingMode?: string;
  recordingListenAllowed?: boolean;
  mobileForwardAllowed?: boolean;
  outboundCli?: string | null;
  bossSecretaryOf?: string | null;
  callPermissions?: {
    localFixed?: boolean;
    mobile?: boolean;
    short444?: boolean;
    international?: boolean;
    outboundBlocked?: boolean;
    recording?: boolean;
  };
};

/** Same rule as the API (ExtensionPasswordSchema): it is also the SIP secret in pjsip.conf. */
function passwordProblem(pw: string): string | null {
  if (!pw) return null;
  if (pw.length < 8) return tr("At least 8 characters");
  if (pw.length > 64) return tr("At most 64 characters");
  if (/[\s;"'\\]/.test(pw)) return tr("No spaces, quotes, semicolons or backslashes");
  return null;
}

/** 14 characters without look-alikes (0/O, 1/l/I), easy to type on a desk phone. */
function generatePassword(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(14));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

/**
 * True when the text can be an extensions CSV: a header row naming `number`, or,
 * for a headerless file in export order, a first cell that is an extension number.
 * Anything else imports nothing, which the server reports as a success.
 */
function looksLikeExtensionsCsv(text: string): boolean {
  const first = text.replace(/^\uFEFF/, "").split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  const cells = first.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, "").toLowerCase());
  return cells.includes("number") || /^\d{2,6}$/.test(cells[0]!);
}

/** Stored forwarding conditions, in the words a user would use. */
const FWD_CONDITIONS = [
  { value: "always", label: "Always" },
  { value: "noanswer", label: "No answer" },
  { value: "busy", label: "Busy" },
  { value: "chanunavail", label: "Unavailable" },
] as const;

export function ExtensionsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = usePendingAction();
  const [number, setNumber] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [edit, setEdit] = useState<Ext | null>(null);
  const [editPassword, setEditPassword] = useState("");
  const [editName, setEditName] = useState("");
  const [editPortal, setEditPortal] = useState(true);
  const [editRecording, setEditRecording] = useState("always");
  const [editBoss, setEditBoss] = useState("");
  const [fwdRules, setFwdRules] = useState<
    Array<{ condition: string; destType: string; destId: string; ringSeconds: number }>
  >([{ condition: "noanswer", destType: "voicemail", destId: "", ringSeconds: 20 }]);
  const [perms, setPerms] = useState({
    localFixed: true,
    mobile: true,
    short444: true,
    international: false,
    outboundBlocked: false,
    recording: true,
  });
  const [mobileFwd, setMobileFwd] = useState(false);
  const [listenRec, setListenRec] = useState(true);
  const [cli, setCli] = useState("");
  const [spendDaily, setSpendDaily] = useState("");
  const [spendMonthly, setSpendMonthly] = useState("");
  // The spend-limit PUT replaces both limits; only send it when the stored
  // values loaded or the admin typed new ones, so a failed load cannot clear them.
  const [spendKnown, setSpendKnown] = useState(false);
  // Id of the extension whose editor is open; late loads for another one are dropped.
  const openingId = useRef<string | null>(null);
  // Passwords handed out by a CSV import. Shown once, then forgotten.
  const [importedCredentials, setImportedCredentials] = useState<
    Array<{ number: string; portalPassword: string }>
  >([]);

  // A generated password cannot be read again later, so it stays on screen
  // until the admin closes it instead of passing by in a toast.
  const [issuedPassword, setIssuedPassword] = useState<{ number: string; password: string } | null>(null);
  const { confirmDelete, dialog: deleteDialog } = useConfirmDelete();

  const list = useQuery({
    queryKey: ["extensions"],
    queryFn: () => api.get<Ext[]>("/api/v1/admin/extensions"),
  });

  const create = useMutation({
    mutationFn: () =>
      api.post<{ portalPassword?: string }>("/api/v1/admin/extensions", {
        number,
        name,
        ...(password ? { portalPassword: password } : {}),
      }),
    onSuccess: (r) => {
      toast.success(tr("Extension created"));
      // Only a password the server made up is news to the admin.
      if (r.portalPassword && !password) setIssuedPassword({ number, password: r.portalPassword });
      setNumber("");
      setName("");
      setPassword("");
      setAddOpen(false);
      void qc.invalidateQueries({ queryKey: ["extensions"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const toggleDnd = useMutation({
    mutationFn: (ext: Ext) => api.patch(`/api/v1/admin/extensions/${ext.id}`, { dnd: !ext.dnd }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["extensions"] }),
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/admin/extensions/${id}`),
    onSuccess: () => {
      toast.success(tr("Extension deleted"));
      void qc.invalidateQueries({ queryKey: ["extensions"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const saveEdit = useMutation({
    // The open extension is passed in by the Save button, which only renders
    // while one is being edited.
    mutationFn: async (target: Ext) => {
      if (fwdRules.some((r) => r.destType === "external") && !mobileFwd) {
        throw new Error(
          tr("Enable Mobile forward OK before saving an external forward rule"),
        );
      }
      const patchBody = {
        name: editName,
        portalEnabled: editPortal,
        recordingMode: editRecording,
        bossSecretaryOf: editBoss || null,
        callPermissions: perms,
        mobileForwardAllowed: mobileFwd,
        recordingListenAllowed: listenRec,
        outboundCli: cli || null,
        // one password for the portal and SIP; empty keeps the current one
        ...(editPassword ? { portalPassword: editPassword } : {}),
      };
      const fwdBody = fwdRules.map((r) => ({
        condition: r.condition,
        ringSeconds: r.ringSeconds,
        destType: r.destType,
        destId: r.destType === "hangup" ? null : r.destId || null,
      }));
      // Enable Mobile forward OK before writing external rules; clear rules
      // before disabling it — both sides of the API gate.
      if (mobileFwd) {
        await api.patch(`/api/v1/admin/extensions/${target.id}`, patchBody);
        await api.put(`/api/v1/admin/extensions/${target.id}/forwarding`, fwdBody);
      } else {
        await api.put(`/api/v1/admin/extensions/${target.id}/forwarding`, fwdBody);
        await api.patch(`/api/v1/admin/extensions/${target.id}`, patchBody);
      }
      if (spendKnown) {
        await api.put(`/api/v1/admin/extensions/${target.id}/spend-limit`, {
          dailyLimitMinutes: spendDaily === "" ? null : Number(spendDaily),
          monthlyLimitMinutes: spendMonthly === "" ? null : Number(spendMonthly),
        });
      }
    },
    onSuccess: () => {
      toast.success(tr("Saved"));
      setEdit(null);
      void qc.invalidateQueries({ queryKey: ["extensions"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function openEdit(ext: Ext) {
    openingId.current = ext.id;
    const stale = () => openingId.current !== ext.id;
    setEdit(ext);
    setEditPassword("");
    setEditName(ext.name);
    setEditPortal(ext.portalEnabled);
    setEditRecording(ext.recordingMode ?? "always");
    setEditBoss(ext.bossSecretaryOf ?? "");
    setPerms({
      localFixed: ext.callPermissions?.localFixed ?? true,
      mobile: ext.callPermissions?.mobile ?? true,
      short444: ext.callPermissions?.short444 ?? true,
      international: ext.callPermissions?.international ?? false,
      outboundBlocked: ext.callPermissions?.outboundBlocked ?? false,
      recording: ext.callPermissions?.recording ?? true,
    });
    setMobileFwd(!!ext.mobileForwardAllowed);
    setListenRec(ext.recordingListenAllowed ?? true);
    setCli(ext.outboundCli ?? "");
    setSpendDaily("");
    setSpendMonthly("");
    setSpendKnown(false);
    // Rules from the previously opened extension must not survive a failed detail load.
    setFwdRules([{ condition: "noanswer", destType: "voicemail", destId: "", ringSeconds: 20 }]);
    try {
      const spend = await api.get<{
        dailyLimitMinutes: number | null;
        monthlyLimitMinutes: number | null;
      }>(`/api/v1/admin/extensions/${ext.id}/spend-limit`);
      if (stale()) return;
      setSpendKnown(true);
      setSpendDaily(spend.dailyLimitMinutes != null ? String(spend.dailyLimitMinutes) : "");
      setSpendMonthly(spend.monthlyLimitMinutes != null ? String(spend.monthlyLimitMinutes) : "");
    } catch {
      /* ignore */
    }
    try {
      const detail = await api.get<{
        forwarding: Array<{ condition: string; destType: string; destId: string | null; ringSeconds?: number }>;
        callPermissions?: Ext["callPermissions"];
        mobileForwardAllowed?: boolean;
        recordingListenAllowed?: boolean;
        outboundCli?: string | null;
      }>(`/api/v1/admin/extensions/${ext.id}`);
      if (stale()) return;
      if (detail.forwarding?.length) {
        setFwdRules(
          detail.forwarding.map((f) => ({
            condition: f.condition,
            destType: f.destType,
            destId: f.destId ?? "",
            ringSeconds: f.ringSeconds ?? 20,
          })),
        );
      } else {
        setFwdRules([{ condition: "noanswer", destType: "voicemail", destId: "", ringSeconds: 20 }]);
      }
      if (detail.callPermissions) {
        setPerms({
          localFixed: detail.callPermissions.localFixed ?? true,
          mobile: detail.callPermissions.mobile ?? true,
          short444: detail.callPermissions.short444 ?? true,
          international: detail.callPermissions.international ?? false,
          outboundBlocked: detail.callPermissions.outboundBlocked ?? false,
          recording: detail.callPermissions.recording ?? true,
        });
      }
      if (detail.mobileForwardAllowed != null) setMobileFwd(detail.mobileForwardAllowed);
      if (detail.recordingListenAllowed != null) setListenRec(detail.recordingListenAllowed);
      if (detail.outboundCli != null) setCli(detail.outboundCli);
    } catch {
      /* ignore */
    }
  }

  async function exportCsv() {
    const res = await fetch("/api/v1/admin/extensions/export", { credentials: "include" });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    // The raw bytes, not text(): decoding drops the byte-order mark Excel needs
    // to read Turkish letters.
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = "extensions.csv";
    a.click();
  }

  async function importCsv(file: File) {
    const csv = await file.text();
    if (!looksLikeExtensionsCsv(csv)) {
      throw new Error(tr("This is not an extensions CSV file: the first row must name the columns (number, name, …)."));
    }
    const r = await api.post<{
      created: number;
      updated: number;
      credentials: Array<{ number: string; portalPassword: string }>;
    }>("/api/v1/admin/extensions/import", { csv });
    if (r.created + r.updated === 0) {
      // Every row was skipped: calling that a successful import would mislead.
      toast.error(tr("No extension was imported. Check the numbers and names in the file."));
      return;
    }
    toast.success(tr("Import: +{{v0}} / ~{{v1}}", { v0: r.created, v1: r.updated }));
    // Imported extensions get a generated password (one for portal + SIP), so
    // it has to be handed to the admin — it is never shown again.
    if (r.credentials?.length) {
      setImportedCredentials(r.credentials);
    }
    void qc.invalidateQueries({ queryKey: ["extensions"] });
  }

  const passwordPanel = issuedPassword && (
    <div role="group" aria-label={tr("Password for extension {{v0}}", { v0: issuedPassword.number })} className="space-y-3">
      <p className="text-sm text-[var(--text-muted)]">
        {tr("One password for portal login and SIP. It is shown only now: copy it before closing.")}
      </p>
      <div className="flex items-start gap-2">
        <code className="block min-w-0 flex-1 break-all rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 font-mono text-sm">
          {issuedPassword.password}
        </code>
        <IconBtn
          icon={Copy}
          label={tr("Copy")}
          onClick={() => {
            void navigator.clipboard.writeText(issuedPassword.password).then(
              () => toast.success(tr("Copied")),
              () => toast.error(tr("Copy failed")),
            );
          }}
        />
      </div>
      <Button variant="solid" type="button" onClick={() => setIssuedPassword(null)}>
        {tr("Done")}
      </Button>
    </div>
  );

  return (
    <div>
      <PageHeader
        icon={Users}
        title={t("extensions.title")}
        tone="blue"
        description={tr("Phones and portal accounts")}
        actions={
          <div className="flex gap-2">
            <Button
              type="button"
              pending={actions.isPending("export")}
              onClick={() => void actions.run("export", () => exportCsv().catch((e: Error) => toast.error(e.message)))}
            >
              <Download size={16} />
              {tr("Export CSV")}
            </Button>
            <Button asChild pending={actions.isPending("import")}>
              <label>
              <Upload size={16} />
              {tr("Import CSV")}
              <input
                type="file"
                accept=".csv,text/csv"
                className="hidden"
                disabled={actions.isPending("import")}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) {
                    void actions.run("import", () => importCsv(f).catch((err: Error) => toast.error(err.message)));
                  }
                }}
              />
              </label>
            </Button>
          </div>
        }
      />
      {importedCredentials.length > 0 && (
        <SectionCard
          title={tr("Imported extension passwords")}
          icon={KeyRound}
          tone="coral"
          className="mb-6"
        >
          <p className="text-sm text-[var(--text-muted)]">
            {tr("Each imported extension has one password for both portal and SIP. It is shown only once.")}
          </p>
          <table className="table">
            <thead>
              <tr>
                <th>{t("extensions.number")}</th>
                <th>{tr("Password")}</th>
              </tr>
            </thead>
            <tbody>
              {importedCredentials.map((c) => (
                <tr key={c.number}>
                  <td className="font-mono">{c.number}</td>
                  <td className="font-mono">{c.portalPassword}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </SectionCard>
      )}
      <SectionCard
        title={tr("Extensions")}
        icon={Users}
        tone="blue"
        flush
        className="mb-6"
        actions={
          <Button type="button" variant="solid" onClick={() => setAddOpen(true)}>
            {tr("Add extension")}
          </Button>
        }
      >
        {list.isError ? (
          <LoadError onRetry={() => void list.refetch()} />
        ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{t("extensions.number")}</th>
              <th>{t("extensions.name")}</th>
              <th>{t("extensions.dnd")}</th>
              <th>{t("extensions.portal")}</th>
              <th>{tr("Secretary")}</th>
              <th className="col-actions">{t("common.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {list.data?.map((e) => (
              <tr key={e.id}>
                <td className="font-mono">{e.number}</td>
                <td className="col-grow">{e.name}</td>
                <td>
                  {(() => {
                    const pending = toggleDnd.isPending && toggleDnd.variables?.id === e.id;
                    return (
                      <Switch
                        label={`${tr("DND")} ${e.number}`}
                        checked={pending ? !e.dnd : !!e.dnd}
                        pending={pending}
                        onChange={() => toggleDnd.mutate(e)}
                      />
                    );
                  })()}
                </td>
                <td>{e.portalEnabled ? t("common.yes") : t("common.no")}</td>
                <td className="font-mono text-xs">
                  {e.bossSecretaryOf
                    ? list.data?.find((x) => x.id === e.bossSecretaryOf)?.number ?? "…"
                    : "—"}
                </td>
                <td className="col-actions">
                  <div className="btn-icon-row">
                    <IconBtn icon={Pencil} label={tr("Edit")} onClick={() => void openEdit(e)} />
                    <IconBtn
                      icon={Trash2}
                      label={t("common.delete")}
                      danger
                      pending={remove.isPending && remove.variables === e.id}
                      onClick={() => {
                        if (remove.isPending && remove.variables === e.id) return;
                        confirmDelete(tr("extension {{v0}} — {{v1}}", { v0: e.number, v1: e.name }), () =>
                          remove.mutate(e.id),
                        );
                      }}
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
        open={addOpen}
        onOpenChange={setAddOpen}
        title={tr("Add extension")}
      >
        <form
          className="modal-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (create.isPending) return;
            create.mutate();
          }}
        >
          <TextField
            label={t("extensions.number")}
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            required
          />
          <TextField
            label={t("extensions.name")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
          <TextField
            label={tr("Password")}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={tr("Empty = generate")}
            hint={passwordProblem(password) ?? tr("Empty = generate")}
            autoComplete="new-password"
            spellCheck={false}
            aria-invalid={!!passwordProblem(password)}
          />
          <Button
            variant="solid"
            className="justify-center"
            type="submit"
            disabled={!!passwordProblem(password)}
            pending={create.isPending}
          >
            <UserPlus size={16} />
            {t("extensions.add")}
          </Button>
        </form>
      </Modal>

      {edit && (
        <Modal
          open
          onOpenChange={(next) => {
            if (!next) setEdit(null);
          }}
          title={tr("Edit extension {{v0}}", { v0: edit.number })}
          maxWidth="44rem"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField label={tr("Name")} value={editName} onChange={(e) => setEditName(e.target.value)} />
            <SelectField
              label={tr("Recording")}
              value={editRecording}
              onValueChange={setEditRecording}
              options={[
                { value: "off", label: tr("Off") },
                { value: "always", label: tr("Always") },
                { value: "external", label: tr("external only") },
              ]}
            />
            <Checkbox checked={editPortal} onCheckedChange={setEditPortal} label={tr("Portal enabled")} />
            <SelectField
              label={tr("Secretary of")}
              value={editBoss}
              onValueChange={setEditBoss}
              options={[
                { value: "", label: tr("— none —") },
                ...(list.data ?? [])
                  .filter((x) => x.id !== edit.id)
                  .map((x) => ({ value: x.id, label: `${x.number} — ${x.name}` })),
              ]}
            />
            <div className="sm:col-span-2 flex items-end gap-2">
              <TextField
                className="flex-1"
                label={tr("New password")}
                hint={passwordProblem(editPassword) ?? tr("Used for portal login and SIP (softphone, desk phone). Empty keeps the current one.")}
                value={editPassword}
                onChange={(e) => setEditPassword(e.target.value)}
                autoComplete="new-password"
                spellCheck={false}
                aria-invalid={!!passwordProblem(editPassword)}
              />
              <Button type="button" className="mb-[1.6rem]" onClick={() => setEditPassword(generatePassword())}>
                <KeyRound size={15} />
                {tr("Generate")}
              </Button>
            </div>
            <TextField
              className="sm:col-span-2"
              label={tr("Outbound CLI")}
              value={cli}
              onChange={(e) => setCli(e.target.value)}
            />
            <TextField
              label={tr("Daily spend limit (min)")}
              hint={tr("Empty = global default")}
              type="number"
              min={0}
              value={spendDaily}
              onChange={(e) => {
                setSpendKnown(true);
                setSpendDaily(e.target.value);
              }}
              placeholder="—"
            />
            <TextField
              label={tr("Monthly spend limit (min)")}
              type="number"
              min={0}
              value={spendMonthly}
              onChange={(e) => {
                setSpendKnown(true);
                setSpendMonthly(e.target.value);
              }}
              placeholder="—"
            />
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">{tr("Forwarding rules")}</span>
              <Button
                className="text-xs"
                type="button"
                onClick={() =>
                  setFwdRules((r) => [
                    ...r,
                    { condition: "busy", destType: "voicemail", destId: "", ringSeconds: 20 },
                  ])
                }
              >
                {tr("Add rule")}
              </Button>
            </div>
            {fwdRules.map((rule, i) => (
              <div key={i} className="space-y-2 rounded border border-[var(--border)] p-3">
                <div className="flex flex-wrap gap-2">
                  <SelectInput
                    aria-label={tr("Forwarding rules")}
                    value={rule.condition}
                    onValueChange={(next) =>
                      setFwdRules((rs) => rs.map((x, j) => (j === i ? { ...x, condition: next } : x)))
                    }
                    options={FWD_CONDITIONS.map((c) => ({ value: c.value, label: tr(c.label) }))}
                  />
                  <input
                    className="input w-24"
                    type="number"
                    title={tr("Ring seconds")}
                    value={rule.ringSeconds}
                    onChange={(e) =>
                      setFwdRules((rs) =>
                        rs.map((x, j) => (j === i ? { ...x, ringSeconds: Number(e.target.value) } : x)),
                      )
                    }
                  />
                  <Button
                    variant="solid" color="red" className="text-xs"
                    type="button"
                    onClick={() => setFwdRules((rs) => rs.filter((_, j) => j !== i))}
                  >
                    {tr("Remove")}
                  </Button>
                </div>
                <DestPicker
                  destType={rule.destType}
                  destId={rule.destId || null}
                  onChange={(t, id) =>
                    setFwdRules((rs) =>
                      rs.map((x, j) => (j === i ? { ...x, destType: t, destId: id ?? "" } : x)),
                    )
                  }
                />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-3 text-sm">
            {(
              [
                ["localFixed", "Local"],
                ["mobile", "Mobile"],
                ["short444", "Short numbers (444)"],
                ["international", "International"],
                ["outboundBlocked", "Block outbound"],
                ["recording", "Allow recording"],
              ] as const
            ).map(([k, label]) => (
              <Checkbox
                key={k}
                checked={perms[k]}
                onCheckedChange={(next) => setPerms({ ...perms, [k]: next })}
                label={tr(label)}
              />
            ))}
            <Checkbox checked={mobileFwd} onCheckedChange={setMobileFwd} label={tr("Mobile forward OK")} />
            <Checkbox checked={listenRec} onCheckedChange={setListenRec} label={tr("Listen recordings")} />
          </div>
          {passwordPanel ? (
            <div className="rounded border border-[var(--border)] p-3">
              <div className="mb-2 text-sm font-medium">
                {tr("Password for extension {{v0}}", { v0: edit.number })}
              </div>
              {passwordPanel}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={!!passwordProblem(editPassword)}
              pending={saveEdit.isPending}
              variant="solid"
              type="button"
              onClick={() => {
                if (!saveEdit.isPending) saveEdit.mutate(edit);
              }}
            >
              {t("common.save")}
            </Button>
            <Button
              type="button"
              pending={actions.isPending("reset-password")}
              onClick={() =>
                void actions.run("reset-password", async () => {
                  try {
                    const r = await api.post<{ portalPassword: string }>(
                      `/api/v1/admin/extensions/${edit.id}/reset-password`,
                    );
                    setIssuedPassword({ number: edit.number, password: r.portalPassword });
                  } catch (e) {
                    toast.error((e as Error).message);
                  }
                })
              }
            >
              {tr("Generate new password now")}
            </Button>
            <Button type="button" onClick={() => setEdit(null)}>
              {t("common.cancel", { defaultValue: "Cancel" })}
            </Button>
          </div>
        </Modal>
      )}
      {/* With the editor open the password is shown inside it: a second dialog would close the editor and drop unsaved changes. */}
      {issuedPassword && !edit && (
        <Modal
          open
          onOpenChange={(next) => {
            if (!next) setIssuedPassword(null);
          }}
          title={tr("Password for extension {{v0}}", { v0: issuedPassword.number })}
        >
          {passwordPanel}
        </Modal>
      )}
    </div>
  );
}