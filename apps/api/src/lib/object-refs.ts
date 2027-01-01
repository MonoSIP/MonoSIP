import { eq, inArray, or } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import {
  extensionForwarding,
  extensions,
  flowVersions,
  flows,
  inboundRoutes,
  mohClasses,
  outboundRoutes,
  prompts,
  queues,
  ringGroups,
  schedules,
  settings,
  trunks,
  webWidgets,
} from "../db/schema.js";

/** Objects other configuration can point at. */
export type RefTargetType =
  | "extension"
  | "ring_group"
  | "queue"
  | "schedule"
  | "trunk"
  | "flow"
  | "moh"
  | "prompt";

/** Kinds of configuration that can hold such a pointer. */
export type RefHolderType =
  | "extension"
  | "inbound_route"
  | "outbound_route"
  | "ring_group"
  | "queue"
  | "schedule"
  | "flow"
  | "widget"
  | "settings";

/** One object that still points at the target. */
export type ObjectRef = { type: RefHolderType; id: string; name: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

type Lookup = { table: PgTable; id: PgColumn; alias?: PgColumn };

/** Where each target lives, and the second key (dial number) a pointer may use. */
const LOOKUP: Record<RefTargetType, Lookup> = {
  extension: { table: extensions, id: extensions.id, alias: extensions.number },
  ring_group: { table: ringGroups, id: ringGroups.id, alias: ringGroups.number },
  queue: { table: queues, id: queues.id, alias: queues.number },
  schedule: { table: schedules, id: schedules.id },
  trunk: { table: trunks, id: trunks.id },
  flow: { table: flows, id: flows.id },
  moh: { table: mohClasses, id: mohClasses.id },
  prompt: { table: prompts, id: prompts.id },
};

/**
 * Whether the object exists. Extensions, ring groups and queues are also found
 * by dial number, because destinations store either the id or the number.
 */
export async function objectExists(type: RefTargetType, key: string): Promise<boolean> {
  const { table, id, alias } = LOOKUP[type];
  // A non-uuid value must not reach a uuid column: Postgres throws on it.
  const conds = [...(isUuid(key) ? [eq(id, key)] : []), ...(alias ? [eq(alias, key)] : [])];
  if (!conds.length) return false;
  const rows = await db.select({ id }).from(table).where(or(...conds)).limit(1);
  return rows.length > 0;
}

/** The ids (uuid only) that name no existing object of this type. */
export async function missingIds(type: RefTargetType, ids: string[]): Promise<string[]> {
  const { table, id } = LOOKUP[type];
  const valid = [...new Set(ids.filter(isUuid))];
  const rows = valid.length
    ? await db.select({ id }).from(table).where(inArray(id, valid))
    : [];
  const found = new Set(rows.map((r) => String(r.id)));
  return [...new Set(ids)].filter((v) => !found.has(v));
}

/** Destination type → the kind of object its id names. */
const DEST_TARGET: Record<string, RefTargetType> = {
  extension: "extension",
  voicemail: "extension",
  ring_group: "ring_group",
  ringgroup: "ring_group",
  queue: "queue",
  schedule: "schedule",
  flow: "flow",
};

/** Destination types that mean nothing without a target ("flow" alone is the main IVR). */
const DEST_NEEDS_ID = ["extension", "voicemail", "ring_group", "ringgroup", "queue", "schedule", "external"];

/**
 * Why a destination (type + id pair) cannot be saved, or null when it is fine:
 * the type needs a target and has none, or the target does not exist.
 */
export async function destinationError(
  field: string,
  destType: string | null | undefined,
  destId: string | null | undefined,
): Promise<string | null> {
  if (!destType) return null;
  const id = (destId ?? "").trim();
  if (!id) return DEST_NEEDS_ID.includes(destType) ? `${field}: a ${destType} destination needs a target` : null;
  const target = DEST_TARGET[destType];
  if (!target || (await objectExists(target, id))) return null;
  return `${field}: ${destType} “${id}” does not exist`;
}

type FlowNode = { id?: string; type?: string; data?: Record<string, unknown> };

/** Flow node fields that hold a pointer to each target type. */
const NODE_FIELDS: Record<RefTargetType, string[]> = {
  extension: ["extensionId", "extension"],
  ring_group: [],
  queue: ["queueId", "queueNumber"],
  schedule: ["scheduleId"],
  trunk: [],
  flow: ["flowId"],
  moh: ["moh", "waitMoh"],
  prompt: ["promptId", "waitPromptId"],
};

/** Destination types (as stored next to a dest id) that name each target type. */
const DEST_TYPES: Record<RefTargetType, string[]> = {
  extension: ["extension", "voicemail"],
  ring_group: ["ring_group", "ringgroup"],
  queue: ["queue"],
  schedule: ["schedule"],
  trunk: [],
  flow: ["flow"],
  moh: [],
  prompt: [],
};

const HOLDER_LABEL: Record<RefHolderType, string> = {
  extension: "extension",
  inbound_route: "inbound route",
  outbound_route: "outbound route",
  ring_group: "ring group",
  queue: "queue",
  schedule: "schedule",
  flow: "IVR",
  widget: "web widget",
  settings: "settings",
};

/** `queue “Sales”, IVR “Main IVR”`: what to show when a delete is refused. */
export function describeReferences(refs: ObjectRef[]): string {
  return refs.map((r) => `${HOLDER_LABEL[r.type]} “${r.name}”`).join(", ");
}

/**
 * Everything that still points at one object: destinations of inbound routes,
 * ring groups, queues, schedules, forwarding rules and web widgets, a queue's
 * schedule and hold music, an outbound route's trunks, boss/secretary links,
 * the settings (KVKK prompt, hold music) and flow nodes (draft and published
 * version). Membership rows and the object's own rows are not listed: those
 * are removed together with it.
 */
export async function findReferences(type: RefTargetType, id: string): Promise<ObjectRef[]> {
  const exts = await db.select().from(extensions);
  const fwd = await db.select().from(extensionForwarding);
  const rgs = await db.select().from(ringGroups);
  const qs = await db.select().from(queues);
  const scheds = await db.select().from(schedules);
  const inbound = await db.select().from(inboundRoutes);
  const outbound = await db.select().from(outboundRoutes);
  const widgets = await db.select().from(webWidgets);
  const moh = await db.select().from(mohClasses);
  const flowRows = await db.select().from(flows);
  const publishedIds = flowRows.map((f) => f.publishedVersionId).filter(isUuid);
  const published = publishedIds.length
    ? await db.select().from(flowVersions).where(inArray(flowVersions.id, publishedIds))
    : [];
  const [settingsRow] = await db.select().from(settings).limit(1);

  // A pointer may hold the id, the dial number, or (hold music) the class name.
  const alias: Partial<Record<RefTargetType, string | undefined>> = {
    extension: exts.find((e) => e.id === id)?.number,
    ring_group: rgs.find((g) => g.id === id)?.number,
    queue: qs.find((q) => q.id === id)?.number,
    moh: moh.find((m) => m.id === id)?.name,
  };
  const keys = [id, alias[type]].filter((k): k is string => !!k);
  const isKey = (value: unknown) => keys.includes(String(value ?? ""));
  const destHit = (destType: unknown, destId: unknown) =>
    DEST_TYPES[type].includes(String(destType ?? "")) && isKey(destId);

  const refs: ObjectRef[] = [];
  const add = (holder: RefHolderType, holderId: string, name: string, hit: boolean) => {
    if (!hit) return;
    // Its own pointer to itself goes away with it.
    if (holder === type && holderId === id) return;
    refs.push({ type: holder, id: holderId, name });
  };

  for (const r of inbound) add("inbound_route", r.id, `DID ${r.did}`, destHit(r.destType, r.destId));
  for (const g of rgs) add("ring_group", g.id, g.name, destHit(g.unansweredDestType, g.unansweredDestId));
  for (const q of qs) {
    add(
      "queue",
      q.id,
      q.name,
      destHit(q.timeoutDestType, q.timeoutDestId) ||
        destHit(q.fullDestType, q.fullDestId) ||
        destHit(q.joinemptyDestType, q.joinemptyDestId) ||
        (type === "schedule" && q.scheduleId === id) ||
        (type === "moh" && q.mohId === id),
    );
  }
  for (const s of scheds) {
    add(
      "schedule",
      s.id,
      s.name,
      destHit(s.openDestType, s.openDestId) ||
        destHit(s.lunchDestType, s.lunchDestId) ||
        destHit(s.closedDestType, s.closedDestId) ||
        destHit(s.holidayDestType, s.holidayDestId),
    );
  }
  for (const e of exts) {
    add(
      "extension",
      e.id,
      `${e.number} ${e.name}`,
      (type === "extension" && e.bossSecretaryOf === id) ||
        fwd.some((f) => f.extensionId === e.id && destHit(f.destType, f.destId)),
    );
  }
  for (const w of widgets) add("widget", w.id, w.name, destHit(w.destType, w.destId));
  for (const r of outbound) {
    add("outbound_route", r.id, r.name, type === "trunk" && (r.trunkIds as unknown[]).includes(id));
  }
  const data = (settingsRow?.data ?? {}) as { kvkkPromptId?: string | null; holdMusicClass?: string | null };
  add(
    "settings",
    "settings",
    type === "prompt" ? "KVKK announcement" : "hold music",
    (type === "prompt" && isKey(data.kvkkPromptId)) || (type === "moh" && isKey(data.holdMusicClass)),
  );
  for (const f of flowRows) {
    const versions = [f.draftJson, published.find((v) => v.id === f.publishedVersionId)?.json];
    const nodes = versions.flatMap((json) => ((json as { nodes?: FlowNode[] } | null)?.nodes ?? []));
    add(
      "flow",
      f.id,
      f.name,
      nodes.some((node) => {
        const d = node.data ?? {};
        return (
          NODE_FIELDS[type].some((field) => isKey(d[field])) ||
          // A transfer node without a type transfers to an extension.
          (node.type === "transfer" && destHit(d.destType ?? "extension", d.destId))
        );
      }),
    );
  }
  return refs;
}
