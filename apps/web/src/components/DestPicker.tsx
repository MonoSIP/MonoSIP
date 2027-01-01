import { useQuery } from "@tanstack/react-query";
import { MapPin, Route } from "lucide-react";
import { api } from "../lib/api";
import { SelectField, TextField } from "./ui";
import { tr } from "../i18n";

const DEST_TYPES = [
  { value: "extension", label: "Extension" },
  { value: "queue", label: "Queue" },
  { value: "ring_group", label: "Ring group" },
  { value: "flow", label: "IVR flow" },
  { value: "schedule", label: "Schedule" },
  { value: "voicemail", label: "Voicemail" },
  { value: "external", label: "External number" },
  { value: "hangup", label: "Hangup" },
] as const;

/** Every type but Hangup sends the call to something the user has to pick. */
export function destNeedsTarget(destType: string | null | undefined): boolean {
  return Boolean(destType) && destType !== "hangup";
}

/** Readable, translated name of a stored destination type; an unknown type is shown as stored. */
export function destTypeLabel(destType: string | null | undefined): string {
  if (!destType) return "—";
  const known = DEST_TYPES.find((d) => d.value === destType);
  return known ? tr(known.label) : destType;
}

type Numbered = { id: string; number: string; name: string };

type Props = {
  destType: string;
  destId: string | null;
  onChange: (destType: string, destId: string | null) => void;
  className?: string;
};

export function DestPicker({ destType, destId, onChange, className }: Props) {
  const exts = useQuery({
    queryKey: ["extensions"],
    queryFn: () =>
      api.get<Numbered[]>("/api/v1/admin/extensions"),
    enabled: destType === "extension" || destType === "voicemail",
  });
  const queues = useQuery({
    queryKey: ["queues"],
    queryFn: () => api.get<Numbered[]>("/api/v1/admin/queues"),
    enabled: destType === "queue",
  });
  const rings = useQuery({
    queryKey: ["ring-groups"],
    queryFn: () =>
      api.get<Numbered[]>("/api/v1/admin/ring-groups"),
    enabled: destType === "ring_group",
  });
  const flows = useQuery({
    queryKey: ["flows"],
    queryFn: () => api.get<Array<{ id: string; name: string }>>("/api/v1/admin/flows"),
    enabled: destType === "flow",
  });
  const schedules = useQuery({
    queryKey: ["schedules"],
    queryFn: () => api.get<Array<{ id: string; name: string }>>("/api/v1/admin/schedules"),
    enabled: destType === "schedule",
  });

  // A target of these types is stored either as the object's number or as its row
  // id (seeded and imported data use the id). The option takes whichever form is
  // stored, so the row shows as selected and is written back unchanged.
  const numbered = (rows: Numbered[] | undefined) =>
    (rows ?? []).map((r) => ({
      value: destId === r.id ? r.id : r.number,
      label: `${r.number} — ${r.name}`,
    }));

  const known: Array<{ value: string; label: string }> = (() => {
    if (destType === "extension" || destType === "voicemail") return numbered(exts.data);
    if (destType === "queue") return numbered(queues.data);
    if (destType === "ring_group") return numbered(rings.data);
    if (destType === "flow") {
      return (flows.data ?? []).map((f) => ({ value: f.id, label: f.name }));
    }
    if (destType === "schedule") {
      return (schedules.data ?? []).map((s) => ({ value: s.id, label: s.name }));
    }
    return [];
  })();
  // A stored target that is not in the list (its object was deleted) still has to
  // be visible: an empty select would hide that the destination points nowhere.
  const options =
    known.length > 0 && destId && !known.some((o) => o.value === destId)
      ? [...known, { value: destId, label: tr("{{v0}} (not found)", { v0: destId }) }]
      : known;

  const needsId = destNeedsTarget(destType);
  const useSelect = options.length > 0 && destType !== "external";

  return (
    <div className={`grid w-full gap-2 sm:grid-cols-2 ${className ?? ""}`}>
      <SelectField
        label={tr("Type")}
        icon={Route}
        value={destType}
        // A target only means something for its own type: an extension number kept
        // after switching to External or Queue would be saved as the new target.
        onValueChange={(next) => onChange(next, next === destType && next !== "hangup" ? destId : null)}
        options={DEST_TYPES.map((d) => ({ value: d.value, label: tr(d.label) }))}
      />
      {needsId && useSelect && (
        <SelectField
          label={tr("Target")}
          icon={MapPin}
          value={destId ?? ""}
          onValueChange={(next) => onChange(destType, next || null)}
          options={[{ value: "", label: tr("— select —") }, ...options]}
        />
      )}
      {needsId && !useSelect && (
        <TextField
          label={destType === "external" ? tr("Number") : tr("Target")}
          icon={MapPin}
          className="font-mono"
          value={destId ?? ""}
          onChange={(e) => onChange(destType, e.target.value || null)}
          placeholder={destType === "external" ? "+90555…" : tr("Number or ID")}
        />
      )}
    </div>
  );
}
