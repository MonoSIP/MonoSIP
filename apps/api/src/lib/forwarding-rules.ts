import { eq, or } from "drizzle-orm";
import { db } from "../db/client.js";
import { extensions } from "../db/schema.js";
import { isUuid, objectExists, type RefTargetType } from "./object-refs.js";

export type ForwardingRuleInput = {
  condition: string;
  destType: string;
  destId: string | null;
};

/** Destination types whose id names a stored object of that type. */
const OBJECT_TARGETS: Record<string, RefTargetType> = {
  queue: "queue",
  ring_group: "ring_group",
  flow: "flow",
  schedule: "schedule",
};

/** Extension a destination names by number or by id; a non-uuid never reaches the uuid column. */
async function extensionFor(ref: string) {
  const [row] = await db
    .select({ id: extensions.id })
    .from(extensions)
    .where(
      isUuid(ref) ? or(eq(extensions.number, ref), eq(extensions.id, ref)) : eq(extensions.number, ref),
    )
    .limit(1);
  return row;
}

/**
 * Why a forwarding rule set cannot be saved for the extension, or null when it
 * can. The dialplan picks the first rule per condition and silently drops a
 * rule whose target is gone, so a second rule for a condition, a missing
 * target or a forward back to the same extension would be stored but never
 * do what the form shows.
 */
export async function forwardingRulesError(
  extensionId: string,
  rules: ForwardingRuleInput[],
  /** How a forward back to the same extension is refused (the portal speaks to its owner). */
  selfForward = "An extension cannot forward to itself",
): Promise<string | null> {
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.condition)) return `Only one forwarding rule per condition (${rule.condition})`;
    seen.add(rule.condition);

    const ref = rule.destId?.trim() ?? "";
    if (rule.destType === "voicemail") {
      // No target is the extension's own mailbox.
      if (ref && !(await extensionFor(ref))) return "Voicemail forward target does not exist";
    } else if (rule.destType === "external") {
      // A number has digits: "abc!!" would be stored and then dial nothing.
      if (ref.replace(/\D/g, "").length < 2) return "Forward number is required";
    } else if (rule.destType === "extension") {
      const target = ref ? await extensionFor(ref) : undefined;
      if (!target) return "Forward target extension does not exist";
      if (target.id === extensionId) return selfForward;
    } else {
      // hangup, announce_hangup and park carry no target.
      const kind = OBJECT_TARGETS[rule.destType];
      if (kind && !(ref && (await objectExists(kind, ref)))) {
        return `Forward target ${rule.destType} does not exist`;
      }
    }
  }
  return null;
}
