import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Cpu, List, Network, QrCode, Smartphone, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "../../lib/api";
import { Button, IconBtn, Modal, PageHeader, SectionCard, SelectField, TextField, usePendingAction } from "../../components/ui";
import { tr } from "../../i18n";

type Ext = { id: string; number: string; name: string };
type Dev = {
  id: string;
  extensionId: string;
  model: string | null;
  mac: string | null;
  provisioningProfile: string | null;
};

const PROFILES = ["softphone", "yealink", "fanvil", "grandstream", "generic"] as const;

export function DevicesPage() {
  const qc = useQueryClient();
  const actions = usePendingAction();
  const [extensionId, setExtensionId] = useState("");
  const [model, setModel] = useState("softphone");
  const [mac, setMac] = useState("");
  const [profile, setProfile] = useState("softphone");
  const [formOpen, setFormOpen] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [provisionUrl, setProvisionUrl] = useState<string | null>(null);

  const exts = useQuery({
    queryKey: ["extensions"],
    queryFn: () => api.get<Ext[]>("/api/v1/admin/extensions"),
  });
  const devices = useQuery({
    queryKey: ["devices"],
    queryFn: () => api.get<Dev[]>("/api/v1/admin/devices"),
  });

  const create = useMutation({
    mutationFn: () =>
      api.post("/api/v1/admin/devices", {
        extensionId,
        model,
        mac: mac.trim() || null,
        provisioningProfile: profile,
      }),
    onSuccess: () => {
      toast.success(tr("Device added"));
      setMac("");
      setFormOpen(false);
      void qc.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function showQr(id: string) {
    const r = await api.get<{ qr: string; uri: string; provisionUrl: string | null }>(
      "/api/v1/admin/devices/" + id + "/qr",
    );
    setQr(r.qr);
    setProvisionUrl(r.provisionUrl);
    toast.message(r.uri);
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={QrCode}
        title={tr("Devices / Softphone QR")}
        tone="blue"
        description={tr("Desk phones and SIP QR")}
      />
      <SectionCard
        title={tr("Devices")}
        icon={List}
        tone="cyan"
        flush
        actions={
          <Button type="button" variant="solid" onClick={() => setFormOpen(true)}>
            {tr("Add device")}
          </Button>
        }
      >
        <table className="table">
            <thead>
              <tr>
                <th>{tr("Extension")}</th>
                <th>{tr("Model")}</th>
                <th>{tr("MAC")}</th>
                <th>{tr("Profile")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(devices.data ?? []).length === 0 ? (
                <tr>
                  <td colSpan={5} className="text-[var(--text-muted)]">
                    {tr("No devices yet.")}
                  </td>
                </tr>
              ) : (
                devices.data?.map((d) => {
                  const ext = exts.data?.find((e) => e.id === d.extensionId);
                  return (
                    <tr key={d.id}>
                      <td className="font-mono">{ext?.number ?? d.extensionId.slice(0, 8)}</td>
                      <td>{d.model ?? "—"}</td>
                      <td className="font-mono text-xs">{d.mac ?? "—"}</td>
                      <td>{d.provisioningProfile ?? "—"}</td>
                      <td className="col-actions">
                        <div className="btn-icon-row">
                          <IconBtn
                            icon={QrCode}
                            label={tr("QR")}
                            pending={actions.isPending(`qr:${d.id}`)}
                            onClick={() =>
                              void actions.run(`qr:${d.id}`, () => showQr(d.id).catch((e) => toast.error(String(e))))
                            }
                          />
                          <IconBtn
                            icon={Trash2}
                            label={tr("Delete")}
                            danger
                            pending={actions.isPending(`delete:${d.id}`)}
                            onClick={() =>
                              void actions.run(`delete:${d.id}`, async () => {
                                try {
                                  await api.delete(`/api/v1/admin/devices/${d.id}`);
                                  void qc.invalidateQueries({ queryKey: ["devices"] });
                                } catch (e) {
                                  toast.error(String(e));
                                }
                              })
                            }
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
      </SectionCard>
      {qr && (
        <Modal open onOpenChange={(next) => { if (!next) { setQr(null); setProvisionUrl(null); } }} title={tr("SIP QR")}>
          <img src={qr} alt="SIP QR" className="h-48 w-48 rounded" />
          {provisionUrl && (
            <div className="mt-3">
              <p className="text-sm text-[var(--text-muted)]">{tr("Provisioning URL")}</p>
              <code className="block break-all rounded-lg bg-[var(--bg)] p-2 font-mono text-xs">
                {provisionUrl}
              </code>
              <IconBtn
                className="mt-2"
                icon={Copy}
                label={tr("Copy provisioning URL")}
                onClick={() => {
                  // navigator.clipboard is undefined outside secure contexts (plain
                  // HTTP on a LAN PBX), so route the missing API into the failure toast.
                  void Promise.resolve()
                    .then(() => navigator.clipboard.writeText(provisionUrl))
                    .then(
                      () => toast.success(tr("Provisioning URL copied")),
                      () => toast.error(tr("Copy failed")),
                    );
                }}
              />
            </div>
          )}
        </Modal>
      )}
      <Modal open={formOpen} onOpenChange={setFormOpen} title={tr("Add device")}>
        <form
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 lg:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            if (create.isPending) return;
            create.mutate();
          }}
        >
          <SelectField
            label={tr("Extension")}
            icon={Smartphone}
            value={extensionId}
            onValueChange={setExtensionId}
            required
            options={[
              { value: "", label: tr("Extension…") },
              ...(exts.data ?? []).map((e) => ({ value: e.id, label: `${e.number} — ${e.name}` })),
            ]}
          />
          <TextField
            label={tr("Model")}
            icon={Cpu}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={tr("Model")}
          />
          <TextField
            label={tr("MAC")}
            icon={Network}
            className="font-mono"
            value={mac}
            onChange={(e) => setMac(e.target.value)}
            placeholder={tr("MAC (aa:bb:…)")}
          />
          <SelectField
            label={tr("Provisioning profile")}
            value={profile}
            onValueChange={setProfile}
            options={PROFILES.map((p) => ({ value: p, label: p }))}
          />
          <Button variant="solid" className="w-fit" type="submit" pending={create.isPending}>
            {tr("Add device")}
          </Button>
        </form>
      </Modal>
    </div>
  );
}
