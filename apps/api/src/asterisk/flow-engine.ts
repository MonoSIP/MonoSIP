import type { FlowJson } from "@monosip/shared";
import {
  compare,
  conditionLeft,
  expandTemplate,
  getKeyMinDigits,
  jsonPath,
  nextNode,
  resolveMenuDigit,
} from "./flow-logic.js";

export type SimInput = {
  caller: string;
  did: string;
  time?: string;
  dtmfSequence?: string[];
  mockApiResponses?: Record<string, unknown>;
};

export type SimStep = {
  nodeId: string;
  type: string;
  variables: Record<string, unknown>;
  message: string;
};

/** Required sourceHandle values per node type (plan: publish validation). */
const REQUIRED_EXITS: Record<string, string[]> = {
  api: ["success", "error"],
  condition: ["true", "false"],
  time_condition: ["open", "lunch", "closed", "holiday"],
  directory: ["found", "not_found"],
  transfer: ["noanswer", "busy", "chanunavail"],
  menu: ["timeout"],
  get_key: ["next", "timeout"],
};

function edgeMatchesHandle(
  e: FlowJson["edges"][number],
  handle: string,
): boolean {
  return e.sourceHandle === handle || e.label === handle;
}

/** What a flow's nodes may point at: the ids (and numbers) that exist on this PBX. */
export type FlowRefs = {
  extensions: Set<string>;
  queues: Set<string>;
  ringGroups: Set<string>;
  schedules: Set<string>;
  flows: Set<string>;
};

export type ValidateFlowOptions = {
  /** Id of the flow being validated, so a subflow node cannot call its own flow. */
  selfId?: string;
  /** When given, every node reference must exist in these sets. */
  refs?: FlowRefs;
};

/** Which reference set a transfer destination of this type must be found in. */
const TRANSFER_REF: Record<string, keyof FlowRefs | undefined> = {
  extension: "extensions",
  voicemail: "extensions",
  queue: "queues",
  ring_group: "ringGroups",
  schedule: "schedules",
  flow: "flows",
};

/** Everything flow nodes can reference, read in one go from the database. */
export async function loadFlowRefs(): Promise<FlowRefs> {
  const { db } = await import("../db/client.js");
  const { extensions, flows, queues, ringGroups, schedules } = await import("../db/schema.js");
  // Nodes saved by older designers hold a number where newer ones hold the id.
  const idsAndNumbers = (rows: Array<{ id: string; number: string }>) =>
    new Set(rows.flatMap((r) => [r.id, r.number]));
  const ids = (rows: Array<{ id: string }>) => new Set(rows.map((r) => r.id));
  return {
    extensions: idsAndNumbers(
      await db.select({ id: extensions.id, number: extensions.number }).from(extensions),
    ),
    queues: idsAndNumbers(await db.select({ id: queues.id, number: queues.number }).from(queues)),
    ringGroups: idsAndNumbers(
      await db.select({ id: ringGroups.id, number: ringGroups.number }).from(ringGroups),
    ),
    schedules: ids(await db.select({ id: schedules.id }).from(schedules)),
    flows: ids(await db.select({ id: flows.id }).from(flows)),
  };
}

/**
 * Full check of a stored flow before it is reported valid or published: the
 * graph rules of validateFlow plus self-reference and dangling references,
 * which need the flow's own id and the database.
 */
export async function validateStoredFlow(flow: FlowJson, flowId: string): Promise<string[]> {
  return validateFlow(flow, { selfId: flowId, refs: await loadFlowRefs() });
}

export function validateFlow(flow: FlowJson, opts: ValidateFlowOptions = {}): string[] {
  const errors: string[] = [];
  const refs = opts.refs;
  const nodeIds = new Set(flow.nodes.map((n) => n.id));
  const starts = flow.nodes.filter((n) => n.type === "start");
  const start = starts[0];
  if (!start) errors.push("Missing start node");
  // The runtime enters at the first start node: a second one is dead weight
  // the designer would take for a live entry point.
  if (starts.length > 1) errors.push(`Flow has ${starts.length} start nodes; exactly one is allowed`);

  // Edges address nodes by id: with two nodes sharing one, every edge to or
  // from it is ambiguous and the runtime follows whichever comes first.
  const seenIds = new Set<string>();
  for (const node of flow.nodes) {
    if (seenIds.has(node.id)) errors.push(`Duplicate node id ${node.id}`);
    seenIds.add(node.id);
  }

  for (const edge of flow.edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      errors.push(`Edge ${edge.id} references missing node`);
    }
  }

  for (const node of flow.nodes) {
    const data = (node.data ?? {}) as Record<string, unknown>;
    const outs = flow.edges.filter((e) => e.source === node.id);

    // Terminal nodes need no exits
    if (node.type === "hangup") continue;
    if (node.type === "voicemail") {
      const mailbox = String(data.extensionId ?? data.extension ?? "");
      if (refs && mailbox && !refs.extensions.has(mailbox)) {
        errors.push(`Voicemail node ${node.id} references an extension that does not exist`);
      }
      continue;
    }

    // Queue leaves Stasis — overflow is dialplan-owned
    if (node.type === "queue") {
      // Same precedence as the runtime: the number wins over the id.
      const queue = String(data.queueNumber ?? data.queueId ?? "");
      if (!queue) {
        errors.push(`Queue node ${node.id} missing queueNumber`);
      } else if (refs && !refs.queues.has(queue)) {
        errors.push(`Queue node ${node.id} references a queue that does not exist`);
      }
      continue;
    }

    if (outs.length === 0) {
      // A call entering a flow whose start leads nowhere is simply hung up.
      errors.push(
        node.type === "start" ? "The flow does nothing: connect Start to a step" : `Node ${node.id} (${node.type}) has no exits`,
      );
    }

    let required: string[] | undefined = REQUIRED_EXITS[node.type];
    if (node.type === "transfer" && String(data.destType ?? "extension") !== "extension") {
      required = undefined;
    }
    if (required) {
      for (const h of required) {
        if (!outs.some((e) => edgeMatchesHandle(e, h))) {
          errors.push(`Node ${node.id} (${node.type}) missing "${h}" exit`);
        }
      }
    }

    if (node.type === "menu") {
      const digitExits = outs.filter(
        (e) => e.sourceHandle && !["timeout", "invalid", "next"].includes(String(e.sourceHandle)),
      );
      if (digitExits.length === 0) {
        errors.push(`Menu node ${node.id} has no digit exits`);
      }
      const maxDigits = Number(data.maxDigits ?? 1);
      if (Number.isFinite(maxDigits) && (maxDigits < 1 || maxDigits > 12)) {
        errors.push(`Menu node ${node.id} maxDigits must be 1–12`);
      }
    }

    if (node.type === "condition") {
      const op = String(data.op ?? "=");
      const known = new Set([
        "=",
        "!=",
        ">",
        "<",
        ">=",
        "<=",
        "contains",
        "starts_with",
        "ends_with",
        "empty",
        "regex",
        "area_code",
        "country_code",
      ]);
      if (!known.has(op)) {
        errors.push(`Condition node ${node.id} unknown op "${op}"`);
      } else if (op === "regex") {
        try {
          new RegExp(String(data.value ?? ""));
        } catch {
          errors.push(`Condition node ${node.id} has an invalid regex`);
        }
      }
    }

    if (node.type === "subflow") {
      if (!outs.some((e) => edgeMatchesHandle(e, "return") || !e.sourceHandle)) {
        errors.push(`Subflow node ${node.id} missing "return" exit`);
      }
      const target = String(data.flowId ?? "");
      if (!target) errors.push(`Subflow node ${node.id} missing flowId`);
      else if (target === (opts.selfId ?? (flow as FlowJson & { id?: string }).id)) {
        errors.push("Subflow references the same flow (direct recursion)");
      } else if (refs && !refs.flows.has(target)) {
        errors.push(`Subflow node ${node.id} references a flow that does not exist`);
      }
    }

    if (node.type === "transfer") {
      if (!data.destType) errors.push(`Transfer node ${node.id} missing destType`);
      if (data.destType && data.destType !== "hangup" && !data.destId) {
        errors.push(`Transfer node ${node.id} missing destId`);
      }
      const kind = TRANSFER_REF[String(data.destType)];
      if (refs && kind && data.destId && !refs[kind].has(String(data.destId))) {
        errors.push(
          `Transfer node ${node.id} references ${String(data.destType).replace("_", " ")} ${String(data.destId)} that does not exist`,
        );
      }
    }

    if (node.type === "api") {
      if (!data.url) errors.push(`API node ${node.id} missing url`);
    }

    if (node.type === "get_key") {
      const varName = String(data.name ?? data.variable ?? "").trim();
      if (!varName) errors.push(`Get key node ${node.id} missing variable name`);
      else if (!/^[A-Za-z_]\w*$/.test(varName)) {
        errors.push(`Get key node ${node.id} variable must be like pin or order_id`);
      }
      const maxDigits = Number(data.maxDigits ?? 4);
      if (Number.isFinite(maxDigits) && (maxDigits < 1 || maxDigits > 24)) {
        errors.push(`Get key node ${node.id} maxDigits must be 1–24`);
      }
    }

    if (node.type === "time_condition") {
      if (!data.scheduleId) {
        errors.push(`Time condition node ${node.id} missing scheduleId`);
      } else if (refs && !refs.schedules.has(String(data.scheduleId))) {
        errors.push(`Time condition node ${node.id} references a schedule that does not exist`);
      }
    }
  }

  // Reachability from start
  if (start) {
    const reachable = new Set<string>();
    const stack = [start.id];
    while (stack.length) {
      const id = stack.pop()!;
      if (reachable.has(id)) continue;
      reachable.add(id);
      for (const e of flow.edges.filter((x) => x.source === id)) {
        stack.push(e.target);
      }
    }
    for (const n of flow.nodes) {
      if (!reachable.has(n.id)) errors.push(`Unreachable node ${n.id}`);
    }

    const terminals = new Set(
      flow.nodes
        .filter((n) => ["hangup", "voicemail", "transfer", "queue"].includes(n.type))
        .map((n) => n.id),
    );
    const canReachTerminal = (from: string): boolean => {
      const seen = new Set<string>();
      const st = [from];
      while (st.length) {
        const id = st.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        if (terminals.has(id)) return true;
        for (const e of flow.edges.filter((x) => x.source === id)) st.push(e.target);
      }
      return false;
    };
    for (const n of flow.nodes) {
      if (["hangup", "voicemail", "start", "queue"].includes(n.type)) continue;
      const outs = flow.edges.filter((e) => e.source === n.id);
      const selfLoopOnly = outs.length > 0 && outs.every((e) => e.target === n.id);
      if (selfLoopOnly) {
        errors.push(`Node ${n.id} (${n.type}) only loops to itself`);
      }
      if (reachable.has(n.id) && !canReachTerminal(n.id) && outs.length > 0) {
        errors.push(`Node ${n.id} (${n.type}) cannot reach hangup/transfer/queue/voicemail`);
      }
    }
  }

  return [...new Set(errors)];
}

export async function simulateFlow(
  flow: FlowJson,
  input: SimInput,
): Promise<SimStep[]> {
  const steps: SimStep[] = [];
  const vars: Record<string, unknown> = {
    caller: input.caller,
    did: input.did,
    time: input.time ?? new Date().toISOString(),
  };
  let dtmfIdx = 0;
  let node = flow.nodes.find((n) => n.type === "start");
  const visited = new Set<string>();
  let guard = 0;

  while (node && guard++ < 200) {
    // Allow revisiting menu after invalid retry path via loop edges
    const visitKey = `${node.id}:${dtmfIdx}:${String(vars.dtmf ?? "")}`;
    if (visited.has(visitKey) && node.type !== "menu") break;
    visited.add(visitKey);

    // Drafts are stored unparsed: a node saved without data must not crash the simulator
    const data = (node.data ?? {}) as Record<string, unknown>;
    let message = `Entered ${node.type}`;
    let handle: string | undefined;

    switch (node.type) {
      case "start":
        message = "Call entered flow";
        break;
      case "announce":
        message = `Play: ${expandTemplate(String(data.text ?? data.prompt ?? data.promptId ?? data.file ?? "announce"), vars)}`;
        break;
      case "tts":
        message = `TTS: ${expandTemplate(String(data.text ?? ""), vars)}`;
        break;
      case "menu": {
        const retries = Math.max(0, Math.min(5, Number(data.retries ?? 2) || 0));
        const resolved = resolveMenuDigit({
          flow,
          nodeId: node.id,
          digits: input.dtmfSequence ?? [],
          startIdx: dtmfIdx,
          retries,
        });
        dtmfIdx = resolved.nextIdx;
        handle = resolved.handle;
        vars.dtmf = handle;
        message = `DTMF ${handle}`;
        break;
      }
      case "get_key": {
        const varName = String(data.name ?? data.variable ?? "digits").trim() || "digits";
        const minDigits = getKeyMinDigits(data.minDigits);
        const raw = (input.dtmfSequence ?? [])[dtmfIdx];
        if (raw !== undefined) dtmfIdx++;
        const digits =
          raw && raw !== "timeout" && raw !== "invalid" ? String(raw).replace(/[^0-9*]/g, "") : "";
        if (digits.length < minDigits) {
          handle = "timeout";
          vars[varName] = digits;
          vars.dtmf = "";
          message = `Get key $${varName} timeout`;
        } else {
          handle = "next";
          vars[varName] = digits;
          vars.dtmf = digits;
          message = `Get key $${varName}=${digits}`;
        }
        break;
      }
      case "api": {
        const url = String(data.url ?? "");
        if (input.mockApiResponses?.[node.id]) {
          Object.assign(vars, input.mockApiResponses[node.id] as object);
          handle = "success";
          message = `API mock success ${url}`;
        } else {
          try {
            const { buildFlowApiRequest } = await import("./flow-http.js");
            const req = await buildFlowApiRequest(data, vars);
            const res = await fetch(req.url, {
              method: req.method,
              headers: req.headers,
              body: req.body,
              signal: AbortSignal.timeout(req.timeoutMs),
            });
            vars.http_status = res.status;
            if (res.ok) {
              const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
              const mappings = (data.mappings as Array<{ path: string; var: string }>) ?? [];
              for (const m of mappings) {
                vars[m.var] = jsonPath(json, m.path);
              }
              handle = "success";
              message = `API ${res.status} ${url}`;
            } else {
              handle = "error";
              message = `API error ${res.status}`;
            }
          } catch (e) {
            handle = "error";
            message = `API failed: ${(e as Error).message}`;
          }
        }
        break;
      }
      case "condition": {
        const op = String(data.op ?? "=");
        const varName = String(data.variable ?? "");
        const left = conditionLeft(vars, varName, op);
        const right = String(data.value ?? "");
        const ok = compare(left, right, op);
        handle = ok ? "true" : "false";
        message = `Condition ${left} ${op} ${right} => ${ok}`;
        break;
      }
      case "set_var": {
        const name = String(data.name ?? "var");
        vars[name] = expandTemplate(String(data.value ?? ""), vars);
        message = `Set ${name}=${String(vars[name])}`;
        break;
      }
      case "language":
        vars.language = data.language ?? "en";
        message = `Language ${vars.language}`;
        break;
      case "wait":
        message = `Wait ${Math.max(1, Math.min(600, Number(data.seconds ?? 5) || 5))}s${data.moh ? " (hold music)" : ""}`;
        break;
      case "time_condition": {
        handle = "open";
        message = `Schedule ${String(data.scheduleId ?? "")} → ${handle} (sim assumes open)`;
        break;
      }
      case "directory": {
        const digits = (input.dtmfSequence ?? [])[dtmfIdx];
        if (digits) dtmfIdx++;
        handle = digits ? "found" : "not_found";
        if (digits) vars.directory_ext = digits;
        message = `Directory ${handle}${digits ? ` (${digits})` : ""}`;
        break;
      }
      case "subflow":
        message = `Subflow ${String(data.flowId ?? "")}`;
        handle = "return";
        break;
      case "transfer":
        message = `Transfer to ${String(data.destType)}:${String(data.destId ?? "")}`;
        steps.push({ nodeId: node.id, type: node.type, variables: { ...vars }, message });
        return steps;
      case "queue":
        message = `Enter queue ${String(data.queueId ?? data.queueNumber ?? "")}`;
        steps.push({ nodeId: node.id, type: node.type, variables: { ...vars }, message });
        return steps;
      case "voicemail":
        message = `Voicemail ${String(data.extensionId ?? "")}`;
        steps.push({ nodeId: node.id, type: node.type, variables: { ...vars }, message });
        return steps;
      case "hangup":
        message = "Hangup";
        steps.push({ nodeId: node.id, type: node.type, variables: { ...vars }, message });
        return steps;
      default:
        break;
    }

    steps.push({ nodeId: node.id, type: node.type, variables: { ...vars }, message });

    const nxt = nextNode(flow, node.id, handle, node.type === "menu");
    if (!nxt) break;
    node = nxt;
  }

  return steps;
}
