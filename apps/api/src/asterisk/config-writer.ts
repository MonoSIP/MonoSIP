import { execFile } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { resolveExternalIp } from "../lib/external-ip.js";
import { parseCallerId, SettingsSchema, TRUNK_CODECS } from "@monosip/shared";
import {
  extensions,
  trunks,
  queues,
  queueMembers,
  ringGroups,
  ringGroupMembers,
  inboundRoutes,
  outboundRoutes,
  extensionForwarding,
  mohClasses,
  flows,
  settings,
  webWidgets,
} from "../db/schema.js";
import { decrypt, deriveSipPassword, encrypt } from "../lib/crypto.js";
import { EMERGENCY } from "../lib/call-policy.js";
import { resolveExtensionNumber } from "./routing.js";
import { listActiveWidgetSessions } from "../lib/widget-sessions.js";
import { QUEUE_POSITION_SAY_LIMIT, queueAnnounceLanguage, queueLanguage, queueSoundLanguage } from "./queue-lang.js";
import { voicemailDir, voicemailGreetingMediaId } from "../lib/voicemail-inbox.js";
import { legacyMohDirName, mohDirName, mohSectionName } from "../lib/moh-class.js";

const execFileAsync = promisify(execFile);

/**
 * Desk-phone BLF: the watching endpoint must accept SUBSCRIBE, and Asterisk
 * must report ringing (`early`) as well as busy. Pickup groups make bare *8 work.
 */
export function blfEndpointLines(): string[] {
  return [
    "allow_subscribe=yes",
    "subscribe_context=from-internal",
    "notify_early_inuse_ringing=yes",
    "device_state_busy_at=1",
    "call_group=1",
    "pickup_group=1",
  ];
}

/** WebRTC softphone sibling of a desk/classic SIP endpoint (same secret, different SDP). */
export function webrtcEndpointId(number: string): string {
  return `${number}w`;
}

/**
 * Ring desk + browser softphone. WebRTC and classic SIP cannot share one PJSIP
 * endpoint (DTLS/AVPF vs plain RTP) — Joshua Colp / Asterisk docs.
 */
export function dialExtensionTargets(number: string): string {
  return `PJSIP/${number}&PJSIP/${webrtcEndpointId(number)}`;
}

export function extensionHintLine(number: string): string {
  return `exten => ${number},hint,${dialExtensionTargets(number)}`;
}

/** *8101 picks up a ringing PJSIP/101 or PJSIP/101w channel. Bare *8 stays Pickup(). */
export function directedPickupLines(): string[] {
  return [
    "exten => _*8.,1,NoOp(Directed pickup ${EXTEN:2})",
    " same => n,PickupChan(PJSIP/${EXTEN:2}-&PJSIP/${EXTEN:2}w-)",
    " same => n,Hangup()",
  ];
}

async function ensureDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o755 });
}

/** Asterisk runuser must re-read includes after API writes (NineDeploy /data perms). */
async function ensureAsteriskCanReadConfig(dir: string): Promise<void> {
  // In-process chmod (not spawned `chmod`): the API runs with umask 0077, so
  // writeFile(mode 0o644) lands as 0o600 and the asterisk runuser cannot read the
  // includes — pbx_config/app_queue then DECLINE and every internal call 404s.
  // fs.chmod bypasses umask and, unlike a spawned binary, never times out under a
  // busy boot (embedded PG + Asterisk + TTS), so the files reliably end up readable.
  // Parent /data must be traversable (volume often 0700); the dirs stay 755, files 644.
  for (const d of [path.dirname(dir), dir]) {
    try {
      await chmod(d, 0o755);
    } catch {
      /* ignore */
    }
  }
  // Only the generated conf files — never chown -R the whole tree (sounds hang seed).
  const confFiles = [
    "pjsip_monosip.conf",
    "acl_monosip.conf",
    "queues_monosip.conf",
    "extensions_monosip.conf",
    "musiconhold_monosip.conf",
    "reload.flag",
  ];
  for (const name of confFiles) {
    try {
      await chmod(path.join(dir, name), 0o644);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Pause the caller in this queue only when PJSIP/<caller> is actually a member.
 * PauseQueueMember on any other interface logs "not found" (app_queue.c pqm_exec).
 * MONOSIP_QPAUSED lets the hangup path unpause the same member and nobody else.
 */
export function queueSelfPauseLines(queueNumber: string): string[] {
  // Desk = PJSIP/<num>, softphone = PJSIP/<num>w — pause whichever is a member.
  return [
    ` same => n,Set(QMEM=,\${QUEUE_MEMBER_LIST(${queueNumber})},)`,
    ` same => n,GotoIf($[\${REGEX("^[0-9]{2,20}$" \${CALLERID(num)})} != 1]?qself)`,
    ` same => n,GotoIf($[\${REGEX(",PJSIP/\${CALLERID(num)}," \${QMEM})} = 1]?qpdesk)`,
    ` same => n,GotoIf($[\${REGEX(",PJSIP/\${CALLERID(num)}w," \${QMEM})} = 1]?qpweb)`,
    ` same => n,Goto(qself)`,
    ` same => n(qpdesk),PauseQueueMember(${queueNumber},PJSIP/\${CALLERID(num)})`,
    ` same => n,Set(MONOSIP_QPAUSED_IFACE=PJSIP/\${CALLERID(num)})`,
    ` same => n,Set(MONOSIP_QPAUSED=1)`,
    ` same => n,Goto(qself)`,
    ` same => n(qpweb),PauseQueueMember(${queueNumber},PJSIP/\${CALLERID(num)}w)`,
    ` same => n,Set(MONOSIP_QPAUSED_IFACE=PJSIP/\${CALLERID(num)}w)`,
    ` same => n,Set(MONOSIP_QPAUSED=1)`,
    ` same => n(qself),NoOp(Queue self-pause)`,
  ];
}

/** Unpause only if this call paused a member. A second pass is a no-op. */
export function queueSelfUnpauseLines(queueRef: string, skipLabel: string): string[] {
  return [
    ` same => n,GotoIf($["\${MONOSIP_QPAUSED}" != "1"]?${skipLabel})`,
    ` same => n,UnpauseQueueMember(${queueRef},\${MONOSIP_QPAUSED_IFACE})`,
    ` same => n,Set(MONOSIP_QPAUSED=)`,
    ` same => n,Set(MONOSIP_QPAUSED_IFACE=)`,
    ` same => n(${skipLabel}),NoOp(Queue self-unpause)`,
  ];
}

/**
 * queues.conf joinempty/leavewhenempty. With an "empty" destination configured the
 * caller must not wait when no agent can take the call: unregistered (unavailable),
 * paused or invalid members all count as empty. Asterisk's `no` only covers
 * paused/invalid, so callers queued behind offline agents until maxWait.
 * Busy (in-use) agents still count as present — callers wait for them.
 */
export function queueEmptyRules(hasEmptyDest: boolean): { joinempty: string; leavewhenempty: string } {
  if (!hasEmptyDest) return { joinempty: "yes", leavewhenempty: "no" };
  const when = "penalty,paused,invalid,unavailable";
  return { joinempty: when, leavewhenempty: when };
}

/**
 * Run `fn` one at a time. Calls made while it runs share ONE follow-up run, which
 * starts after the current one and therefore sees every change made meanwhile.
 */
export function singleFlight(fn: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  const start = (): Promise<void> => {
    running = fn().finally(() => {
      running = null;
    });
    return running;
  };
  return () => {
    if (!running) return start();
    if (!queued) {
      queued = running
        .catch(() => undefined)
        .then(() => {
          queued = null;
          return start();
        });
    }
    return queued;
  };
}

/**
 * Immediate CLI reload. Must never overlap another reload: concurrent
 * `module reload res_pjsip.so` runs deadlock Asterisk's module loader — the CLI
 * hangs and SIP over WebSocket goes silent (softphones stuck on "Connecting").
 * Only called from the single-flight writeAsteriskConfig. Returns false when the
 * Asterisk CLI is unreachable (Compose sidecar) so the reload.flag watcher takes over.
 */
/**
 * Domain Asterisk puts in From/Contact of requests to softphones. Without it Asterisk
 * uses the container hostname — Docker names are random hex, and RFC 3261 requires the
 * top label to start with a letter: on a "20579c14dcc0" container SIP.js drops every
 * request ("error parsing header 'From'"), so qualify fails, the contact goes
 * Unreachable, calls to the extension 404 and the IVR treats operators as offline.
 * It worked or broke per deploy depending on the random name.
 */
const SAFE_SIP_USER = /^[A-Za-z0-9._+-]+$/;

/** Dialplan line that reduces a caller number received from outside to dial characters. */
const CALLER_NUM_FILTER = " same => n,Set(CALLERID(num)=${FILTER(0-9A-Za-z+*#,${CALLERID(num)})})";

/**
 * Make a free-text value safe on one Asterisk .conf line. The config parser starts a
 * comment at every unescaped `;` (quotes do not protect it) and only understands `\;`
 * as an escape; it keeps double quotes literally, so quoting a password changed it.
 * Line breaks would start a new (injected) option, so control characters are dropped.
 * Only for option values in pjsip.conf: the dialplan evaluates `${…}` and `$[…]`,
 * so free text never goes into extensions.conf outside a comment (confComment).
 */
export function pjsipConfValue(raw: string | null | undefined): string {
  return String(raw ?? "")
    .replace(/[\x00-\x1f\x7f]+/g, "")
    .replace(/;/g, "\\;");
}

/**
 * Free text for a `;` comment line. Names are labels for whoever reads the file;
 * inside an application argument Asterisk would evaluate `${SHELL(…)}` in them.
 */
export function confComment(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/g, " ");
}

/** Display name inside callerid="…" <n>: no quote, angle bracket or backslash can end it. */
function callerIdName(raw: string): string {
  return pjsipConfValue(raw.replace(/["<>\\]/g, ""));
}

/** Host or host:port for a SIP URI or from_domain; every other character is dropped. */
function sipHostToken(raw: string | null | undefined): string {
  return String(raw ?? "")
    .replace(/^\s*sip:/i, "")
    .replace(/[^A-Za-z0-9._:[\]-]/g, "");
}

/** Address, network or host name on a permit=/deny= line. */
const ACL_ENTRY = /^[A-Za-z0-9._:/-]+$/;

const QUEUE_STRATEGIES = new Set(["ringall", "leastrecent", "fewestcalls", "rrmemory", "linear", "random"]);

/**
 * Numbers become section names and `exten =>` patterns. A row whose number is not
 * plain digits cannot be dialled and would rewrite the file, so it is left out.
 */
function dialableRows<T extends { number: string }>(rows: T[], kind: string): T[] {
  return rows.filter((r) => {
    if (/^\d{1,16}$/.test(r.number)) return true;
    console.warn(`[config] ${kind} ${JSON.stringify(r.number)} skipped: not a dialable number`);
    return false;
  });
}

/**
 * A destination number written into the dialplan (Goto/Dial/Stasis argument).
 * Forwarding targets come from the end-user portal as free text; anything beyond
 * dial characters (`,` `)` `;` line breaks) would rewrite or inject dialplan.
 * Returns "" when nothing dialable is left.
 */
export function dialToken(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[^0-9A-Za-z+*#]/g, "");
}

/**
 * Emergency numbers that get their own always-dial exten. One the office already
 * uses internally (e.g. extension 119) is left out: Asterisk cannot load both
 * and logged "Unable to register extension '119'" on every reload.
 */
export function emergencyDialplanNumbers(
  emergency: Iterable<string>,
  internal: Iterable<string | null | undefined>,
): string[] {
  const taken = new Set([...internal].map((n) => String(n ?? "").trim()).filter(Boolean));
  return [...emergency].filter((n) => !taken.has(n));
}

/** UDP port of transport-trunk, the provider-facing SIP transport. */
export const TRUNK_SIP_PORT = 5070;

/**
 * From-header identity for a provider: a CLI number replaces the SIP login.
 * Never an endpoint callerid= — Asterisk applies that to calls *from* the endpoint,
 * so every inbound call showed the trunk's own number instead of the real caller.
 * A display name goes out through trunkCliNameLines (dialplan) instead.
 */
export function trunkCallerLines(trunk: {
  username?: string | null;
  callerId?: string | null;
}): string[] {
  const username = trunk.username?.trim() ?? "";
  const fallback = username ? [`from_user=${pjsipConfValue(username)}`] : [];
  const parsed = trunk.callerId?.trim() ? parseCallerId(trunk.callerId.trim()) : null;
  if (parsed?.number) return [`from_user=${pjsipConfValue(parsed.number)}`];
  return fallback;
}

/** [monosip-trunk-cli] entry that sets the provider display name on outbound calls. */
export function trunkCliNameLines(endpointId: string, callerId?: string | null): string[] {
  const parsed = callerId?.trim() ? parseCallerId(callerId.trim()) : null;
  if (!parsed?.name) return [];
  return [
    `exten => ${endpointId},1,Set(CALLERID(name)=${pjsipConfValue(parsed.name.replace(/,/g, "\\,"))})`,
    " same => n,Return()",
  ];
}

/**
 * Before Stasis(monosip-outbound): MixMonitor + hangup register for callers whose
 * recordingMode is always or external. The _X. catch-all never hit extension
 * dialplan, so without this outbound CDR rows stay without a recording file.
 */
export function outboundRecordingPrepLines(
  exts: Array<{ number: string; recordingMode?: string | null }>,
): string[] {
  const cond = exts
    .filter((e) => e.recordingMode === "always" || e.recordingMode === "external")
    .map((e) => e.number)
    .filter((n) => /^\d+$/.test(n))
    .map((n) => `"\${CALLERID(num)}" = "${n}"`)
    .join(" | ");
  const lines = [` same => n,Set(MONOSIP_CID=\${CALLERID(num)})`];
  if (!cond) return lines;
  return [
    ...lines,
    ` same => n,GotoIf($[${cond}]?outrec)`,
    ` same => n,Goto(outstasis)`,
    // Already recording (IVR snoop / earlier leg) — do not start a second MixMonitor.
    ` same => n(outrec),GotoIf($["\${MONOSIP_FLOWREC}" = "1" | "\${MONOSIP_RECFILE}" != ""]?outstasis)`,
    ` same => n,Set(MONOSIP_RECFILE=/data/recordings/\${UNIQUEID}-out.wav)`,
    ` same => n,MixMonitor(/var/spool/asterisk/recording/\${UNIQUEID}-out.wav)`,
    ` same => n,Set(CHANNEL(hangup_handler_push)=monosip-rec-hangup,s,1)`,
    ` same => n(outstasis),NoOp(Outbound record ready)`,
  ];
}

export function sipFromDomain(host: string): string {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/;
  const label = "[a-z0-9]([a-z0-9-]*[a-z0-9])?";
  const hostname = new RegExp(`^(${label}\\.)*[a-z]([a-z0-9-]*[a-z0-9])?$`);
  return ipv4.test(h) || hostname.test(h) ? h : "localhost";
}

/**
 * Class Asterisk should play when an endpoint presses hold (`moh_suggest`).
 * An unknown name falls back to the built-in `default` tone.
 */
export function holdMusicSuggest(
  raw: string | null | undefined,
  classes: Array<{ name: string }>,
): string {
  const name = String(raw ?? "").trim();
  return name && classes.some((c) => c.name === name) ? mohSectionName(name) : "default";
}

let lastMohFiles: string | null = null;
let mohFilesDirty = false;

/**
 * Force a hold-music reload on the next config write. Uploading or deleting a
 * track leaves musiconhold_monosip.conf unchanged, and Asterisk only scans a class
 * directory when res_musiconhold reloads.
 */
export function markMohFilesChanged(): void {
  mohFilesDirty = true;
}

/** Names, sizes and times of every track, to notice uploads and deletions. */
async function mohFilesFingerprint(mohRoot: string, dirNames: string[]): Promise<string> {
  const parts: string[] = [];
  for (const d of dirNames) {
    const files = await readdir(path.join(mohRoot, d)).catch(() => [] as string[]);
    for (const f of files.sort()) {
      const st = await stat(path.join(mohRoot, d, f)).catch(() => null);
      parts.push(`${d}/${f}:${st?.size}:${st?.mtimeMs}`);
    }
  }
  return parts.join("\n");
}

/** Which generated config files changed in this write. */
export type ConfigChanges = {
  pjsip: boolean;
  acl: boolean;
  queues: boolean;
  extensions: boolean;
  moh: boolean;
};

/**
 * Asterisk CLI reload commands for the files that changed.
 *
 * Never `module reload acl` together with `module reload res_pjsip.so`: an ACL
 * reload makes res_pjsip reload its whole config asynchronously, and an explicit
 * res_pjsip reload overlapping it never finishes ("The previous reload command
 * didn't finish yet" forever) — SIP over WebSocket then goes silent. When the ACL
 * changed, its own res_pjsip reload covers pjsip_monosip.conf too.
 *
 * `module load` (first run after boot only) revives modules that DECLINED at cold
 * start because their config was briefly unreadable; `load` on a running module is
 * a no-op, `reload` alone cannot revive a declined one.
 */
export function reloadPlan(changes: ConfigChanges, firstRun: boolean): string[] {
  const cmds: string[] = [];
  if (firstRun) cmds.push("module load res_pjsip.so", "module load app_queue.so", "module load pbx_config.so");
  if (changes.acl) cmds.push("module reload acl");
  else if (changes.pjsip) cmds.push("module reload res_pjsip.so");
  if (changes.queues) cmds.push("module reload app_queue.so");
  if (changes.moh) cmds.push("module reload res_musiconhold.so");
  if (changes.extensions) cmds.push("module reload pbx_config.so");
  return cmds;
}

/** Shell for one locked reload run (exported for tests). */
export function reloadScript(cmds: string[]): string {
  return [
    // Never reload a booting Asterisk (module reload during startup deadlocks the loader).
    "asterisk -rx 'core waitfullybooted' >/dev/null 2>&1 || exit 0",
    "echo ok",
    // A reload refused because another is still running is retried, not dropped.
    `rl() { i=0; while [ $i -lt 30 ]; do out=$(asterisk -rx "$1" 2>&1); case "$out" in *"didn't finish yet"*|*"already in progress"*) i=$((i+1)); sleep 1;; *) return 0;; esac; done; }`,
    // `module load` on a Running module logs WARNING; only load when declined/absent.
    `ensure() { asterisk -rx "module show like $1" 2>/dev/null | grep -q Running || rl "module load $1"; }`,
    ...cmds.map((c) => {
      const load = /^module load (.+)$/.exec(c);
      if (load) return `ensure '${load[1]}'`;
      // let the ACL-triggered async res_pjsip reload finish inside the lock
      if (c === "module reload acl") return `rl '${c}'; sleep 5`;
      return `rl '${c}'`;
    }),
  ].join("\n");
}

let firstReload = true;

/**
 * Reload Asterisk over the CLI for the changed files. Runs only from the
 * single-flight writeAsteriskConfig and under the same flock as the reload.flag
 * watcher, so reloads never overlap. Returns false when the CLI is unreachable
 * (Compose sidecar) so the caller falls back to reload.flag.
 */
export async function reloadAsteriskCli(changes: ConfigChanges): Promise<boolean> {
  const cmds = reloadPlan(changes, firstReload);
  const lock = path.join(config.asterisk.configDir, "reload.lock");
  try {
    const { stdout } = await execFileAsync("flock", ["-w", "60", lock, "sh", "-c", reloadScript(cmds)], {
      timeout: 120_000,
    });
    if (stdout.includes("ok")) firstReload = false;
    return stdout.includes("ok");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  // No flock (dev host): plain sequence — still serialized by singleFlight.
  let reachable = false;
  for (const c of cmds) {
    try {
      await execFileAsync("asterisk", ["-rx", c], { timeout: 5000 });
      reachable = true;
    } catch {
      /* unreachable CLI → caller writes reload.flag for the watcher */
    }
  }
  if (reachable) firstReload = false;
  return reachable;
}

/** Dialplan Playback() path for KVKK (sound under Asterisk sounds/). */
function kvkkPlaybackLine(kvkkPromptId: string | null | undefined): string {
  if (kvkkPromptId) {
    const safe = kvkkPromptId.replace(/[^\w.-]/g, "");
    if (safe) return ` same => n,Playback(monosip/${safe})`;
  }
  // Fallback: short silence+beep when no prompt configured
  return ` same => n,Playback(beep)`;
}

/**
 * Dialplan → API hook, sent in-process with func_curl (no fork). System(curl) forked a
 * shell per call; the SIGCHLD interrupted Asterisk's poll() loops ("WebSocket poll
 * error: Interrupted system call"), dropping ARI and SIP WebSockets and killing threads
 * — softphones then stuck on "Connecting" after the first call. CURL() splits its
 * arguments on commas, so the JSON is URIENCODE()d (evaluated first) into a form field;
 * the API's form parser turns it back into the JSON body (see internal-form.ts).
 * Nested () inside the JSON (CALLERID/CHANNEL/IF) must still be Set() onto flat vars first.
 */
export function internalPost(apiPath: string, jsonBody: string): string {
  const url = `${config.internalApiUrl}/api/v1/internal/${apiPath}`;
  return `Set(MONOSIP_HOOK=\${CURL(${url},secret=${config.internalApiSecret}&payload=\${URIENCODE(${jsonBody})})})`;
}

/** Prep flat channel vars for CDR / recording JSON (no nested () in System()). */
/**
 * After Queue(): agent extension, hold time (QEHOLDTIME) and talk time measured from
 * queue entry (MONOSIP_QSTART) — the channel was answered long before for MOH/announces.
 */
function queueOutcomeLines(label: string): string[] {
  return [
    // PJSIP/101 or PJSIP/101w → agent extension 101
    ` same => n,Set(MONOSIP_AGENT=\${FILTER(0-9,\${CUT(MEMBERINTERFACE,/,2)})})`,
    ` same => n,Set(MONOSIP_QWAIT=)`,
    ` same => n,GotoIf($["\${MONOSIP_AGENT}" = "" | "\${MONOSIP_QSTART}" = ""]?${label})`,
    ` same => n,Set(MONOSIP_QWAIT=\${QEHOLDTIME})`,
    ` same => n,Set(MONOSIP_BILL=$[\${EPOCH} - \${MONOSIP_QSTART} - \${QEHOLDTIME}])`,
    ` same => n(${label}),NoOp(Queue outcome agent=\${MONOSIP_AGENT} wait=\${MONOSIP_QWAIT})`,
  ];
}

function qosPrepLines(opts?: { dialedTime?: boolean; cdrDuration?: boolean }): string[] {
  // PJSIP has no CHANNEL(rtpqos,...). That name is chan_sip, and every hangup
  // logged "Unknown or unavailable item". rtcp,txmes is Asterisk's 0–100 media
  // score (best around 85); /20 keeps the CDR column on a 1–5 MOS scale.
  // rxjitter is seconds. rxploss is a packet count, stored as a percent of rxcount.
  const lines = [
    ` same => n,Set(MONOSIP_CID=\${CALLERID(num)})`,
    ` same => n,Set(MONOSIP_BILL=\${IF($["\${ANSWEREDTIME}"=""]?0:\${ANSWEREDTIME})})`,
    ` same => n,Set(MONOSIP_MES=\${CHANNEL(rtcp,txmes)})`,
    ` same => n,Set(MONOSIP_MOS=\${IF($["\${MONOSIP_MES}"=""]?:$[\${MONOSIP_MES}/20])})`,
    ` same => n,Set(MONOSIP_JITRAW=\${CHANNEL(rtcp,rxjitter)})`,
    ` same => n,Set(MONOSIP_JIT=\${IF($["\${MONOSIP_JITRAW}"=""]?:$[\${MONOSIP_JITRAW}*1000])})`,
    ` same => n,Set(MONOSIP_RXN=\${CHANNEL(rtcp,rxcount)})`,
    ` same => n,Set(MONOSIP_RXLOSS=\${CHANNEL(rtcp,rxploss)})`,
    ` same => n,Set(MONOSIP_LOSS=\${IF($["\${MONOSIP_RXN}"="" | "\${MONOSIP_RXN}"="0" | "\${MONOSIP_RXLOSS}"=""]?:$[100.0*\${MONOSIP_RXLOSS}/\${MONOSIP_RXN}])})`,
  ];
  if (opts?.dialedTime !== false) {
    lines.splice(
      2,
      0,
      ` same => n,Set(MONOSIP_DUR=\${IF($["\${DIALEDTIME}"=""]?0:\${DIALEDTIME})})`,
    );
  }
  if (opts?.cdrDuration) {
    lines.push(
      ` same => n,Set(MONOSIP_CDRDUR=\${IF($["\${CDR(duration)}"=""]?0:\${CDR(duration)})})`,
    );
  }
  return lines;
}

/**
 * Write all generated config and reload Asterisk. Serialized and coalesced: a burst
 * of changes (DND toggles, admin saves, bans) becomes one write + one reload.
 */
export const writeAsteriskConfig = singleFlight(writeAsteriskConfigNow);

async function writeAsteriskConfigNow(): Promise<void> {
  const dir = config.asterisk.configDir;
  await ensureDir(dir);
  await ensureDir(voicemailDir());
  // mkdir honours umask 0077, so this directory lands as 0700 and Record() cannot
  // create the wav. It returns at once and the dialplan hangs up — the caller
  // hears the beep and the call ends. 0777 lets the Asterisk user write here.
  await chmod(voicemailDir(), 0o777).catch(() => undefined);
  await ensureDir(config.recordingsDir);
  await chmod(config.recordingsDir, 0o777).catch(() => undefined);

  const exts = dialableRows(await db.select().from(extensions), "extension");
  const trks = await db.select().from(trunks).where(eq(trunks.enabled, true));
  const qs = dialableRows(await db.select().from(queues), "queue");
  const qMembers = await db.select().from(queueMembers);
  const rgs = dialableRows(await db.select().from(ringGroups), "ring group");
  const rgMembers = await db.select().from(ringGroupMembers);
  const inbound = await db.select().from(inboundRoutes);
  const outbound = await db.select().from(outboundRoutes);
  const fwdRules = await db.select().from(extensionForwarding);
  const moh = await db.select().from(mohClasses);
  const flowRows = await db.select().from(flows);

  let kvkkPromptId: string | null = null;
  let kvkkEnabled = true;
  let holdMusic = "default";
  try {
    const [srow] = await db.select().from(settings).limit(1);
    const s = SettingsSchema.parse(srow?.data ?? {});
    kvkkEnabled = s.kvkkAnnouncementEnabled !== false;
    kvkkPromptId = s.kvkkPromptId ?? null;
    holdMusic = holdMusicSuggest(s.holdMusicClass, moh);
  } catch {
    /* defaults */
  }

  // Internet-facing address (providers, web widget guests): STUN when EXTERNAL_IP is private.
  const externalIp = await resolveExternalIp();
  // Address the office phones and portal softphones reach the PBX at. A private
  // EXTERNAL_IP (e.g. 10.6.6.9 on the phone LAN/VPN) is deliberate: advertising the
  // STUN WAN IP to them hairpins RTP through the router and queue calls had no audio.
  const phoneIp = config.externalIp?.trim() || externalIp;
  if (externalIp && externalIp !== phoneIp) {
    console.warn(`[config] phones use EXTERNAL_IP ${phoneIp}; providers get ${externalIp} (STUN/DNS)`);
  } else if (externalIp && !config.externalIp) {
    console.warn(`[config] EXTERNAL_IP unset — advertising ${externalIp} (STUN/DNS)`);
  }
  // VPS / real phones: rewrite Contact to the observed source (NAT).
  // Local Docker Desktop (Mac): keep advertised Contact when EXTERNAL_IP is unset.
  const rewriteContact = externalIp ? "yes" : "no";

  const transportUdp = [
    "[transport-udp]",
    "type=transport",
    "protocol=udp",
    "bind=0.0.0.0:5060",
  ];
  const transportWs = [
    "[transport-ws]",
    "type=transport",
    "protocol=ws",
    "bind=0.0.0.0",
  ];
  // Browser softphone Via is WSS (TLS at edge); Asterisk still needs a wss transport object.
  const transportWss = [
    "[transport-wss]",
    "type=transport",
    "protocol=wss",
    "bind=0.0.0.0",
  ];
  // Desk-phone SIP over TLS (cert from entrypoint asterisk.pem)
  const transportTls = [
    "[transport-tls]",
    "type=transport",
    "protocol=tls",
    "bind=0.0.0.0:5061",
    "cert_file=/etc/asterisk/keys/asterisk.pem",
    "priv_key_file=/etc/asterisk/keys/asterisk.pem",
    "method=tlsv1_2",
    // Lab cert is self-signed (CN=asterisk). Checking it drops the registration.
    "verify_client=no",
    "verify_server=no",
  ];
  // Desk-phone SIP over TCP (same port as UDP; Asterisk multiplexes by protocol).
  const transportTcp = [
    "[transport-tcp]",
    "type=transport",
    "protocol=tcp",
    "bind=0.0.0.0:5060",
  ];
  // Provider-facing UDP on a dedicated port so REGISTER Contact does not fight
  // desk-phone 5060 NAT remaps on the host.
  const transportTrunk = [
    "[transport-trunk]",
    "type=transport",
    "protocol=udp",
    `bind=0.0.0.0:${TRUNK_SIP_PORT}`,
  ];
  if (phoneIp) {
    for (const block of [transportUdp, transportTcp, transportWs, transportWss, transportTls]) {
      block.push(`external_media_address=${phoneIp}`);
      block.push(`external_signaling_address=${phoneIp}`);
    }
    for (const net of config.localNets) {
      transportUdp.push(`local_net=${net}`);
      transportTcp.push(`local_net=${net}`);
      transportWs.push(`local_net=${net}`);
      transportWss.push(`local_net=${net}`);
      transportTls.push(`local_net=${net}`);
    }
  }
  // Carriers route in-dialog ACK/BYE to the 200 OK Contact. Without
  // external_signaling_address that Contact is the Docker bridge IP and the
  // carrier never reaches Asterisk (calls drop after ~32 s / 64×T1). Prefer the
  // STUN/public address when it differs from the phone-LAN EXTERNAL_IP.
  const trunkIp = externalIp || phoneIp;
  if (trunkIp) {
    transportTrunk.push(`external_media_address=${trunkIp}`);
    transportTrunk.push(`external_signaling_address=${trunkIp}`);
    for (const net of config.localNets) {
      transportTrunk.push(`local_net=${net}`);
    }
  }

  // SIP IP ACL → acl.conf named ACL (pjsip type=acl is ignored; undefined ACL rejects all)
  let sipAclName: string | null = null;
  const namedAclConf: string[] = ["; Auto-generated by MonoSIP — do not edit", ""];
  try {
    const { loadSecuritySettings } = await import("../lib/security-settings.js");
    const sec = await loadSecuritySettings();
    // WSS softphone arrives via Fastify proxy → Asterisk sees 127.0.0.1
    const loopback = ["127.0.0.1", "127.0.0.1/32", "::1"];
    const allow = [
      ...new Set([
        ...(sec.sipIpAllowlist ?? []).map((s) => s.trim()).filter(Boolean),
        ...config.localNets,
        ...loopback,
        ...trks.map((t) => sipHostToken(t.host)),
      ]),
    ].filter((a) => ACL_ENTRY.test(a));
    const deny = (sec.sipIpDenylist ?? []).map((s) => s.trim()).filter(Boolean);
    // Panel / fail2ban / login bans → SIP deny
    let banDeny: string[] = [];
    try {
      const { listActiveIpBans } = await import("../lib/ip-bans.js");
      // sip-guard entries stay out of the ACL: changing it reloads res_pjsip,
      // which hangs under a scanner flood (see lib/sip-guard.ts)
      banDeny = (await listActiveIpBans(500))
        .filter((b) => b.source !== "sip-guard")
        .map((b) => b.ip)
        .filter(Boolean);
    } catch {
      /* ignore */
    }
    const loopbackDeny = new Set(["127.0.0.1", "127.0.0.1/32", "::1", "::1/128"]);
    const allDeny = [...new Set([...deny, ...banDeny])].filter(
      (d) => !loopbackDeny.has(d) && ACL_ENTRY.test(d),
    );
    const hasAllowlist = (sec.sipIpAllowlist ?? []).some((s) => s.trim());
    if (hasAllowlist || allDeny.length > 0) {
      sipAclName = "monosip_sip_acl";
      // Asterisk named ACL: last matching rule wins
      namedAclConf.push(`[${sipAclName}]`);
      if (hasAllowlist) {
        namedAclConf.push("deny=0.0.0.0/0");
        for (const a of allow) namedAclConf.push(`permit=${a}`);
      }
      for (const d of allDeny) namedAclConf.push(`deny=${d}`);
      namedAclConf.push("");
    }
  } catch (e) {
    console.warn("[config] SIP ACL skipped:", (e as Error).message);
  }

  const pjsip: string[] = [
    "; Auto-generated by MonoSIP — do not edit",
    "",
    ...transportUdp,
    "",
    ...transportTcp,
    "",
    ...transportWs,
    "",
    ...transportWss,
    "",
    ...transportTls,
    "",
    ...transportTrunk,
    "",
  ];

  for (const ext of exts) {
    let secret: string;
    try {
      secret = decrypt(ext.sipSecretEnc);
    } catch {
      // Stale ciphertext (ENCRYPTION_KEY rotated) — re-key so softphone + PJSIP stay in sync
      secret = deriveSipPassword();
      try {
        await db
          .update(extensions)
          .set({ sipSecretEnc: encrypt(secret), updatedAt: new Date() })
          .where(eq(extensions.id, ext.id));
        console.warn(`[config] re-keyed SIP secret for extension ${ext.number}`);
      } catch (e) {
        // Keep the fresh random secret: the endpoint stays unregistrable until the
        // next successful write, never open with a guessable password.
        console.warn(`[config] re-key failed for ${ext.number}:`, (e as Error).message);
      }
    }
    // Desk phone registers as <number> (classic RTP). Softphone registers as <number>w (WebRTC).
    // One endpoint cannot do both — webrtc=yes forces DTLS/AVPF and silent Linksys/PAP2 media.
    const id = ext.number;
    const idW = webrtcEndpointId(id);
    const display = callerIdName(ext.name || id);
    const aclLine = sipAclName ? [`acl=${sipAclName}`] : [];
    // Docker/NineDeploy: Asterisk's NIC is 172.x. Keep phone LANs out of
    // LOCAL_NETS when phones reach EXTERNAL_IP via Docker NAT — otherwise Via
    // and Contact stay on 172.x (strict phones reply there → Unavail).
    // media_address still forces EXTERNAL_IP into every SDP offer/answer.
    const mediaAddress = phoneIp ? [`media_address=${phoneIp}`] : [];
    const sharedMedia = [
      `from_domain=${sipFromDomain(config.publicHost)}`,
      "context=from-internal",
      "disallow=all",
      // Prefer PCM/G.722 — image has no codec_opus.so, so Opus breaks file playback (IVR/TTS)
      "allow=ulaw,alaw,g722",
      "direct_media=no",
      `moh_suggest=${holdMusic}`,
      "rtp_symmetric=yes",
      "force_rport=yes",
      // VPN/NAT softphones put an unreachable IP in SDP; send media to the
      // address we actually received SIP/RTP from (same idea as WebRTC).
      "media_use_received_transport=yes",
      ...mediaAddress,
      "dtmf_mode=auto",
      `callerid="${display}" <${id}>`,
      "rtp_timeout=60",
      "rtp_timeout_hold=300",
      ...blfEndpointLines(),
      ...aclLine,
    ];
    pjsip.push(
      // --- Classic SIP / desk phone (UDP/TLS) ---
      `[${id}]`,
      "type=endpoint",
      ...sharedMedia,
      // Prefer observed source port over Contact. Fanvil "ChgPort" can advertise
      // a dead port (e.g. :5416) while REGISTER still arrives from :5060 — with
      // rewrite_contact=no that dead Contact stays Unavail forever. ChgPort
      // should stay off on the phone; rewrite keeps qualify on the real path.
      "rewrite_contact=yes",
      `auth=${id}`,
      `aors=${id}`,
      // SDES when the phone supports it; plain RTP otherwise (PAP2, etc.)
      "media_encryption=sdes",
      "media_encryption_optimistic=yes",
      "",
      `[${id}]`,
      "type=auth",
      "auth_type=userpass",
      `username=${id}`,
      `password=${pjsipConfValue(secret)}`,
      "",
      `[${id}]`,
      "type=aor",
      "max_contacts=1",
      "remove_existing=yes",
      "default_expiration=300",
      "maximum_expiration=300",
      "qualify_frequency=30",
      "qualify_timeout=3.0",
      "remove_unavailable=yes",
      "",
      // --- Browser softphone (WSS + DTLS-SRTP) ---
      `[${idW}]`,
      "type=endpoint",
      ...sharedMedia,
      `rewrite_contact=${rewriteContact}`,
      `auth=${idW}`,
      `aors=${idW}`,
      "webrtc=yes",
      "dtls_auto_generate_cert=yes",
      "media_encryption=dtls",
      "media_use_received_transport=yes",
      "",
      `[${idW}]`,
      "type=auth",
      "auth_type=userpass",
      `username=${idW}`,
      `password=${pjsipConfValue(secret)}`,
      "",
      `[${idW}]`,
      "type=aor",
      "max_contacts=2",
      "remove_existing=no",
      "default_expiration=300",
      "maximum_expiration=300",
      "qualify_frequency=30",
      "qualify_timeout=3.0",
      "remove_unavailable=yes",
      "",
    );
  }

  // Website widget guest WebRTC endpoints (short-lived; context=from-widget)
  try {
    const guests = await listActiveWidgetSessions();
    for (const g of guests) {
      // The SIP user is a section name; anything but an identifier is not ours.
      if (!g.password || !/^[A-Za-z0-9_-]+$/.test(g.sipUser)) continue;
      const id = g.sipUser;
      pjsip.push(
        `[${id}]`,
        "type=endpoint",
        `from_domain=${sipFromDomain(config.publicHost)}`,
        "context=from-widget",
        "disallow=all",
        "allow=ulaw,alaw,g722",
        `auth=${id}`,
        `aors=${id}`,
        "direct_media=no",
        "rtp_symmetric=yes",
        "force_rport=yes",
        `rewrite_contact=${rewriteContact}`,
        ...(externalIp ? [`media_address=${externalIp}`] : []),
        "dtmf_mode=rfc4733",
        "webrtc=yes",
        "dtls_auto_generate_cert=yes",
        "media_encryption=dtls",
        "media_use_received_transport=yes",
        "rtp_timeout=60",
        `set_var=MONOSIP_WIDGET_NUM=${dialToken(g.widgetNumber)}`,
        `set_var=MONOSIP_WIDGET_MAX=${Math.max(0, Math.trunc(Number(g.maxCallSeconds)))}`,
        g.callerName ? `callerid="${callerIdName(g.callerName)}" <${id}>` : `callerid=Web <${id}>`,
        "",
        `[${id}]`,
        "type=auth",
        "auth_type=userpass",
        `username=${id}`,
        `password=${pjsipConfValue(g.password)}`,
        "",
        `[${id}]`,
        "type=aor",
        "max_contacts=1",
        "remove_existing=yes",
        "default_expiration=300",
        "maximum_expiration=300",
        "",
      );
    }
  } catch (e) {
    console.warn("[config] widget guests skipped:", (e as Error).message);
  }

  for (const trunk of trks) {
    const id = `trunk_${trunk.id.slice(0, 8)}`;
    let secret = "";
    if (trunk.secretEnc) {
      try {
        secret = decrypt(trunk.secretEnc);
      } catch {
        /* empty */
      }
    }
    // Stored rows are not trusted: the codec list and the address fields end up on
    // option lines, where a line break would add options or a whole endpoint.
    const known: readonly string[] = TRUNK_CODECS;
    const codecs = (Array.isArray(trunk.codecs) ? (trunk.codecs as unknown[]) : [])
      .map((c) => String(c).trim().toLowerCase())
      .filter((c) => known.includes(c));
    const host = sipHostToken(trunk.host).replace(/[[\]]/g, "");
    if (!host) {
      console.warn(`[config] trunk ${id}: no usable host — left out`);
      continue;
    }
    const port = Number.isInteger(trunk.port) && trunk.port >= 1 && trunk.port <= 65535 ? trunk.port : 5060;
    // A bare IPv6 address needs brackets in front of the port.
    const uriHost = isIP(host) === 6 ? `[${host}]` : host;
    const tport =
      trunk.transport === "tls"
        ? "transport-tls"
        : trunk.transport === "tcp"
          ? "transport-tcp"
          : "transport-trunk";
    const userpass = trunk.authType !== "ip";
    const fromDomain = sipHostToken(trunk.fromDomain) || host;
    const proxy = sipHostToken(trunk.outboundProxy);
    const contactUri = proxy
      ? `sip:${proxy.includes(":") ? proxy : `${proxy}:${port}`}`
      : `sip:${uriHost}:${port}`;
    const authId = `${id}_auth`;
    const doRegister =
      userpass && trunk.register !== false && Boolean(trunk.username) && Boolean(secret);
    if (userpass && trunk.register !== false && trunk.username && !secret) {
      console.warn(
        `[config] trunk ${trunk.name}: SIP password missing/undecryptable — outbound REGISTER skipped`,
      );
    }

    pjsip.push(
      `[${id}]`,
      "type=endpoint",
      "context=from-trunk",
      "disallow=all",
      `allow=${codecs.join(",") || "ulaw,alaw"}`,
      ...(userpass && secret ? [`outbound_auth=${authId}`] : []),
      `aors=${id}`,
      `transport=${tport}`,
      `from_domain=${fromDomain}`,
      ...trunkCallerLines(trunk),
      "direct_media=no",
      `moh_suggest=${holdMusic}`,
      ...(externalIp ? [`media_address=${externalIp}`] : []),
      `device_state_busy_at=${Math.max(1, trunk.maxChannels ?? 10)}`,
      "",
    );
    if (userpass && secret) {
      // Separate auth id: sharing the endpoint id with type=registration mid-reload
      // can leave outbound REGISTER without an auth object (401 → "Auth object could not be found").
      pjsip.push(
        `[${authId}]`,
        "type=auth",
        "auth_type=userpass",
        `username=${pjsipConfValue(trunk.username)}`,
        `password=${pjsipConfValue(secret)}`,
        "",
      );
    }
    // Inbound INVITEs must match this identify. Providers (e.g. Verimor) often
    // send from a pool of IPs, not only trunk.host — one match= line then drops
    // calls before from-trunk. Docker DNS sometimes fails for hostnames at
    // identify-apply time, so resolve to A records and match IPs. Extra hosts:
    // notes prefix "identify:1.2.3.4,5.6.7.8".
    const identifyHosts = new Set<string>([isIP(host) === 6 ? host : host.split(":")[0]]);
    const notesIdentify = (trunk.notes || "").match(/identify:\s*([^\n;]+)/i);
    if (notesIdentify) {
      for (const h of notesIdentify[1].split(/[,\s]+/)) {
        const t = h.trim();
        if (t) identifyHosts.add(t.replace(/^sip:/i, "").split(":")[0]);
      }
    }
    if (/verimor\.com\.tr$/i.test(host) || [...identifyHosts].some((h) => /verimor/i.test(h))) {
      for (const h of ["sip.verimor.com.tr", "sip2.verimor.com.tr", "194.49.126.26", "185.159.116.16"]) {
        identifyHosts.add(h);
      }
    }
    // Asterisk identify match= must be IP or CIDR. Hostnames that fail DNS inside
    // the container (common on NineDeploy) log warnings and are skipped — but we
    // never write hostnames so apply always keeps the resolved IP list.
    const identifyMatches = new Set<string>();
    for (const h of identifyHosts) {
      if (!h) continue;
      if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(h) || isIP(h) === 6) {
        identifyMatches.add(h);
        continue;
      }
      try {
        const r = await dnsLookup(h, { family: 4, all: true });
        const addrs = Array.isArray(r) ? r : [r];
        for (const a of addrs) {
          if (a.address) identifyMatches.add(a.address);
        }
      } catch {
        /* use hardcoded / notes IPs only */
      }
    }
    if (!identifyMatches.size) {
      console.warn(
        `[config] trunk ${id}: no identify IPs resolved for ${[...identifyHosts].join(",")}`,
      );
    }
    pjsip.push(
      `[${id}]`,
      "type=aor",
      `contact=${contactUri}`,
      "qualify_frequency=60",
      "",
    );
    // An identify section without match= does not load; inbound calls then reach
    // the trunk through its registration (line=yes) only.
    if (identifyMatches.size) {
      pjsip.push(
        `[${id}]`,
        "type=identify",
        `endpoint=${id}`,
        ...[...identifyMatches].map((h) => `match=${h}`),
        "",
      );
    }
    if (doRegister) {
      pjsip.push(
        `[${id}]`,
        "type=registration",
        `outbound_auth=${authId}`,
        `server_uri=sip:${uriHost}:${port}`,
        `client_uri=sip:${pjsipConfValue(trunk.username)}@${fromDomain}`,
        // Without it the Contact user is "s" and inbound INVITEs arrive as sip:s@…,
        // which the DID pattern in from-trunk does not match (404).
        // doRegister implies a non-empty username
        ...(SAFE_SIP_USER.test(String(trunk.username)) ? [`contact_user=${trunk.username}`] : []),
        // line= + endpoint=: inbound INVITEs that echo Contact;line= match this
        // trunk without relying only on identify DNS (Verimor / multi-IP ITSPs).
        "line=yes",
        `endpoint=${id}`,
        // REGISTER must leave from the same transport, or its Contact carries
        // EXTERNAL_IP:5060 again and NAT drops inbound INVITEs.
        `transport=${tport}`,
        `retry_interval=60`,
        "expiration=300",
        "",
      );
    }
  }

  const resolveQueueDest = (
    destType: string | null | undefined,
    destId: string | null | undefined,
  ): string | null => {
    if (!destType || destType === "hangup") return "Hangup()";
    if (destType === "extension" && destId) {
      const e = exts.find((x) => x.id === destId || x.number === destId);
      const num = dialToken(e?.number ?? destId);
      return num ? `Goto(from-internal,${num},1)` : "Hangup()";
    }
    if (destType === "external" && dialToken(destId)) {
      // DestPicker offers "External number"; it used to fall through to Hangup().
      return `Stasis(monosip-outbound,${dialToken(destId)})`;
    }
    if (destType === "queue" && destId) {
      const qq = qs.find((x) => x.id === destId || x.number === destId);
      return qq ? `Goto(from-internal,${qq.number},1)` : null;
    }
    if ((destType === "ring_group" || destType === "ringgroup") && destId) {
      const rg = rgs.find((x) => x.id === destId || x.number === destId);
      return rg ? `Goto(from-internal,${rg.number},1)` : null;
    }
    if (destType === "voicemail" && destId) {
      const e = exts.find((x) => x.id === destId || x.number === destId);
      const num = dialToken(e?.number ?? destId);
      return num ? `Goto(from-internal,*${num},1)` : "Hangup()";
    }
    if (destType === "flow" && destId) {
      const flowId = destId.replace(/[^0-9A-Za-z-]/g, "");
      return flowId ? `Stasis(monosip-flow,${flowId})` : "Hangup()";
    }
    return "Hangup()";
  };

  // The built-in class is defined by the base musiconhold.conf, never by a row.
  const isDefaultMoh = (name: string) => name.trim().toLowerCase() === "default";
  const queueMohClass = (mohId: string | null): string => {
    const row = moh.find((m) => m.id === mohId);
    return row && !isDefaultMoh(row.name) ? mohSectionName(row.name) : "default";
  };

  const queuesConf: string[] = ["; Auto-generated by MonoSIP", ""];
  for (const q of qs) {
    const empty = queueEmptyRules(Boolean(q.joinemptyDestType));
    const mohClass = queueMohClass(q.mohId);
    queuesConf.push(
      `[${q.number}]`,
      `strategy=${QUEUE_STRATEGIES.has(q.strategy) ? q.strategy : "rrmemory"}`,
      `timeout=${Math.max(1, q.memberTimeout)}`,
      `retry=2`,
      `wrapuptime=${Math.max(0, q.wrapup)}`,
      `maxlen=${Math.max(0, q.maxCallers)}`,
      `joinempty=${empty.joinempty}`,
      `leavewhenempty=${empty.leavewhenempty}`,
      "ringinuse=no",
      // QEHOLDTIME / MEMBERINTERFACE after a member answers → CDR wait_sec + agent
      "setqueueentryvar=yes",
      "setinterfacevar=yes",
      `musicclass=${mohClass}`,
      // Periodic position: Asterisk say_number. Turkish has no number syntax, so it
      // used the English system voice. Channel language <pack>_ann points
      // digits/1–20 at the TTS sentence (qpos/N). Built-in hold time stays off
      // in that mode — the same say_number would speak the place as minutes.
      // Entry Playback(qhold) still runs when the queue asks for a wait estimate.
      ...(q.announcePosition
        ? [
            "announce-position=more",
            `announce-position-limit=${QUEUE_POSITION_SAY_LIMIT}`,
            "announce-holdtime=no",
            "announce-frequency=30",
            "queue-youarenext=qpos/1",
            "queue-thereare=monosip/queue-none",
            "queue-callswaiting=monosip/queue-none",
            "queue-thankyou=monosip/queue-none",
            "queue-quantity1=monosip/queue-none",
            "queue-quantity2=monosip/queue-none",
          ]
        : [
            "announce-position=no",
            q.announceHoldtime ? "announce-holdtime=yes" : "announce-holdtime=no",
            q.announceHoldtime ? "announce-frequency=30" : "announce-frequency=0",
          ]),
      "min-announce-frequency=15",
      // First join: MOH starts immediately; we play entry TTS ourselves (not Asterisk's first announce)
      "announce-to-first-user=no",
      "relative-periodic-announce=yes",
      "",
    );
    const members = qMembers.filter((m) => m.queueId === q.id && !m.paused);
    for (const m of members) {
      const ext = exts.find((e) => e.id === m.extensionId);
      if (!ext || ext.dnd) continue;
      const penalty = Math.max(0, m.penalty);
      queuesConf.push(`member => PJSIP/${ext.number},${penalty}`);
      queuesConf.push(`member => PJSIP/${webrtcEndpointId(ext.number)},${penalty}`);
    }
    queuesConf.push("");
  }

  const extensionsConf: string[] = [
    "; Auto-generated by MonoSIP",
    "",
    "[from-internal]",
    // Set() first + single-quoted JSON: System() shell otherwise mangles \" escapes
    // and nested CALLERID(num) parens are safer outside the curl -d string.
    "exten => *78,1,NoOp(DND on)",
    " same => n,Set(MONOSIP_DND_EXT=${CALLERID(num)})",
    ` same => n,${internalPost("dnd", '{"extension":"\${MONOSIP_DND_EXT}","dnd":true}')}`,
    " same => n,Playback(beep)",
    " same => n,Hangup()",
    "exten => *79,1,NoOp(DND off)",
    " same => n,Set(MONOSIP_DND_EXT=${CALLERID(num)})",
    ` same => n,${internalPost("dnd", '{"extension":"\${MONOSIP_DND_EXT}","dnd":false}')}`,
    " same => n,Playback(beep)",
    " same => n,Hangup()",
    "exten => *8,1,Pickup()",
    " same => n,Hangup()",
    ...directedPickupLines(),
    "exten => 700,1,Park()",
    " same => n,Hangup()",
    "",
  ];

  // Softphone / lab: dial flow extensionNumber → published (or draft) IVR
  for (const f of flowRows) {
    const num = (f.extensionNumber ?? "").trim();
    if (!/^\d{2,8}$/.test(num)) continue;
    extensionsConf.push(
      `; flow ${num}: ${confComment(f.name)}`,
      `exten => ${num},1,NoOp(Flow ${num})`,
      " same => n,Gosub(monosip-blacklist,s,1)",
      ` same => n,Stasis(monosip-flow,${f.id})`,
      ` same => n,Hangup()`,
      "",
    );
  }

  for (const ext of exts) {
    // Boss–secretary: ring secretary first when dialing the boss
    const secs = exts.filter((e) => e.bossSecretaryOf === ext.id && !e.dnd);
    const alwaysFwd = fwdRules.find(
      (f) => f.extensionId === ext.id && f.condition === "always",
    );
    let dialTarget = dialExtensionTargets(ext.number);
    let ringSec = 20;
    let alwaysExternal: string | null = null;
    // The secretary calling the boss must reach the boss, not ring their own phone.
    let secretaryNumber: string | null = null;
    const alwaysFwdNum = dialToken(
      alwaysFwd?.destId ? (resolveExtensionNumber(alwaysFwd.destId, exts) ?? alwaysFwd.destId) : "",
    );
    const alwaysExtNum = dialToken(alwaysFwd?.destId);
    if (secs[0]) {
      secretaryNumber = secs[0].number;
      dialTarget = dialExtensionTargets(secs[0].number);
    } else if (alwaysFwd?.destType === "extension" && alwaysFwdNum) {
      dialTarget = dialExtensionTargets(alwaysFwdNum);
      ringSec = alwaysFwd.ringSeconds;
    } else if (
      alwaysFwd?.destType === "external" &&
      alwaysExtNum &&
      ext.mobileForwardAllowed
    ) {
      alwaysExternal = alwaysExtNum;
      ringSec = alwaysFwd.ringSeconds;
    }
    const noans = fwdRules.find(
      (f) => f.extensionId === ext.id && f.condition === "noanswer",
    );
    if (noans) ringSec = noans.ringSeconds;

    // MixMonitor into shared recordings volume; register in DB on hangup via internal API
    const recFile = `/var/spool/asterisk/recording/\${UNIQUEID}-${ext.number}.wav`;
    const recRegister = internalPost(
      "recording",
      `{"callId":"\${UNIQUEID}","file":"\${MONOSIP_RECFILE}","extension":"${ext.number}","duration":\${MONOSIP_BILL}}`,
    );
    // on_demand / off / never: no auto MixMonitor. always and external record.
    // A call between extensions is kept when either side is set to record.
    const records = (mode?: string | null) => mode === "always" || mode === "external";
    const calleeRec = records(ext.recordingMode);
    const callerRecCond = exts
      .filter((e) => e.number !== ext.number && records(e.recordingMode))
      .map((e) => e.number)
      .filter((n) => /^\d+$/.test(n))
      .map((n) => `"\${CALLERID(num)}" = "${n}"`)
      .join(" | ");
    // One recording per caller channel. A transferred or forwarded call arrives here
    // again on the same channel: the IVR snoop (MONOSIP_FLOWREC) or the first leg's
    // MixMonitor is still running until hangup and already holds every leg.
    const recLines = [
      ` same => n,GotoIf($["\${MONOSIP_FLOWREC}" = "1" | "\${MONOSIP_RECFILE}" != ""]?recon)`,
      ` same => n,Set(MONOSIP_RECFILE=/data/recordings/\${UNIQUEID}-${ext.number}.wav)`,
      ` same => n,MixMonitor(${recFile})`,
      ` same => n(recon),NoOp(Recording on)`,
    ];

    extensionsConf.push(
      extensionHintLine(ext.number),
      `exten => ${ext.number},1,NoOp(Dial ${ext.number})`,
      // Caller and dialed number, including extension-to-extension.
      " same => n,Gosub(monosip-blacklist,s,1)",
      // DND → treat as BUSY (honor busy/noanswer forwarding)
      ` same => n,GotoIf($["\${DB(DND/${ext.number})}" = "1"]?dndbusy)`,
    );
    if (calleeRec) {
      extensionsConf.push(...recLines);
    } else if (callerRecCond) {
      // Callee is not recorded on its own. The calling extension still keeps the conversation.
      extensionsConf.push(
        ` same => n,GotoIf($[${callerRecCond}]?rec)`,
        ` same => n,Goto(norec)`,
        ` same => n(rec),NoOp(Record internal call to ${ext.number})`,
        ...recLines,
        ` same => n(norec),NoOp(Recording off)`,
      );
    }
    if (alwaysExternal) {
      // Stasis → continue → [monosip-trunk-dial]. The from-internal `h` never
      // runs there, so push a hangup handler that registers MixMonitor wherever
      // the channel ends (answered BYE mid-bridge or after Dial returns).
      extensionsConf.push(
        ` same => n,Set(MONOSIP_CALLEE=${alwaysExternal})`,
        ` same => n,Set(MONOSIP_CID=\${CALLERID(num)})`,
        ` same => n,Set(CHANNEL(hangup_handler_push)=monosip-rec-hangup,s,1)`,
        ` same => n,Stasis(monosip-outbound,${alwaysExternal})`,
        ` same => n,Hangup()`,
        ` same => n(dndbusy),Goto(s-BUSY-${ext.number},1)`,
        "",
      );
    } else {
      const cdrPost = internalPost(
        "cdr",
        `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"\${MONOSIP_CALLEE}","disposition":"\${DIALSTATUS}","billsec":\${MONOSIP_BILL},"duration":\${MONOSIP_DUR},"wait":"\${MONOSIP_WAIT}","direction":"internal","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
      );
      const dialArg = secretaryNumber ? "${MONOSIP_DIALTGT}" : dialTarget;
      extensionsConf.push(
        // Distinctive ring: short caller = internal, longer = external (desk phones use Alert-Info).
        // Escape ';' — bare ';' starts an Asterisk dialplan comment and truncates the Set().
        ` same => n,Set(MONOSIP_CALLEE=${ext.number})`,
        ...(secretaryNumber
          ? [
              ` same => n,Set(MONOSIP_DIALTGT=${dialTarget})`,
              ` same => n,ExecIf($["\${CALLERID(num)}" = "${secretaryNumber}"]?Set(MONOSIP_DIALTGT=${dialExtensionTargets(ext.number)}))`,
            ]
          : []),
        ` same => n,GotoIf($[\${LEN(\${CALLERID(num)})} > 5]?alerte)`,
        ` same => n,Set(PJSIP_HEADER(add,Alert-Info)=<http://127.0.0.1>\\;info=internal)`,
        ` same => n,Goto(dodial)`,
        ` same => n(alerte),Set(PJSIP_HEADER(add,Alert-Info)=<http://127.0.0.1>\\;info=external)`,
        // Notice, then the phone rings. A flow that already spoke it sets KVKK_DONE.
        ...(kvkkEnabled
          ? [
              ` same => n(dodial),GotoIf($["\${KVKK_DONE}" = "1"]?extdial)`,
              ` same => n,Set(__KVKK_DONE=1)`,
              kvkkPlaybackLine(kvkkPromptId),
              ` same => n(extdial),Dial(${dialArg},${ringSec},tT)`,
            ]
          : [` same => n(dodial),Dial(${dialArg},${ringSec},tT)`]),
        ...qosPrepLines(),
        // Ring time before answer (DIALEDTIME includes talk time)
        ` same => n,Set(MONOSIP_WAIT=\${IF($["\${DIALSTATUS}" = "ANSWER"]?$[\${MONOSIP_DUR} - \${MONOSIP_BILL}]:)})`,
        // Keep recording through no-answer/busy forwarding; the h handler or the
        // answered leg registers the file once the conversation is over.
        ` same => n,GotoIf($["\${MONOSIP_RECFILE}" = "" | "\${DIALSTATUS}" != "ANSWER"]?skiprec)`,
        ` same => n,StopMixMonitor()`,
        ` same => n,${recRegister}`,
        ` same => n,Set(MONOSIP_REC_DONE=1)`,
        ` same => n(skiprec),NoOp(Recording)`,
        ` same => n,${cdrPost}`,
        ` same => n,Set(MONOSIP_CDR_DONE=1)`,
        // ANSWER: hang up cleanly. Failures jump to per-status forward/missed handlers.
        ` same => n,GotoIf($["\${DIALSTATUS}" != "ANSWER"]?fwd)`,
        ` same => n,Hangup()`,
        ` same => n(fwd),Goto(s-\${DIALSTATUS}-${ext.number},1)`,
        ` same => n(dndbusy),Goto(s-BUSY-${ext.number},1)`,
        "",
      );
    }

    const missedCurl = [
      ` same => n,Set(MONOSIP_CID=\${CALLERID(num)})`,
      ` same => n,${internalPost("missed", `{"caller":"\${MONOSIP_CID}","target":"${ext.number}"}`)}`,
    ];

    // Per-extension dialstatus forwarding
    for (const st of ["NOANSWER", "BUSY", "CHANUNAVAIL"] as const) {
      const cond =
        st === "NOANSWER" ? "noanswer" : st === "BUSY" ? "busy" : "chanunavail";
      const rule = fwdRules.find((f) => f.extensionId === ext.id && f.condition === cond);
      const destNum =
        rule?.destType === "extension" && rule.destId
          ? dialToken(resolveExtensionNumber(rule.destId, exts) ?? rule.destId)
          : "";
      const externalNum = rule?.destType === "external" ? dialToken(rule.destId) : "";
      if (destNum) {
        // Max 5 hops + never visit same extension twice
        extensionsConf.push(
          `exten => s-${st}-${ext.number},1,Set(__FWDDEPTH=$[$\{IF($["$\{FWDDEPTH}"=""]?0:$\{FWDDEPTH})}+1])`,
          ` same => n,GotoIf($[\${FWDDEPTH} > 5]?fwdexceed)`,
          ` same => n,GotoIf($[",\${IF($["\${FWD_VISITED}"=""]?${ext.number}:\${FWD_VISITED})}," : ",${destNum},"]?fwdvisited)`,
          ` same => n,Set(__FWD_VISITED=\${IF($["\${FWD_VISITED}"=""]?${ext.number},${destNum}:\${FWD_VISITED},${destNum})})`,
          ` same => n,Goto(${destNum},1)`,
          ` same => n(fwdexceed),NoOp(Forward depth exceeded)`,
          ` same => n,Hangup()`,
          ` same => n(fwdvisited),NoOp(Forward already visited ${destNum})`,
          ` same => n,Hangup()`,
          "",
        );
      } else if (!rule || rule.destType === "voicemail") {
        // No saved row is voicemail, matching the portal form. A decline is BUSY;
        // without this the caller is hung up whenever only no-answer was stored.
        // No answer still counts as missed, then the caller can leave a message.
        const lines = [`exten => s-${st}-${ext.number},1,NoOp(${st} voicemail ${ext.number})`];
        if (st === "NOANSWER") lines.push(...missedCurl);
        lines.push(` same => n,Goto(*${ext.number},1)`, "");
        extensionsConf.push(...lines);
      } else if (
        externalNum &&
        ext.mobileForwardAllowed
      ) {
        extensionsConf.push(
          `exten => s-${st}-${ext.number},1,Set(MONOSIP_CALLEE=${externalNum})`,
          ` same => n,Set(MONOSIP_CID=\${CALLERID(num)})`,
          ` same => n,Set(CHANNEL(hangup_handler_push)=monosip-rec-hangup,s,1)`,
          ` same => n,Stasis(monosip-outbound,${externalNum})`,
          ` same => n,Hangup()`,
          "",
        );
      } else if (
        rule?.destType === "queue" &&
        dialToken(qs.find((x) => x.id === rule.destId || x.number === rule.destId)?.number)
      ) {
        const q = qs.find((x) => x.id === rule.destId || x.number === rule.destId)!;
        extensionsConf.push(`exten => s-${st}-${ext.number},1,Goto(${dialToken(q.number)},1)`, "");
      } else {
        const lines = [`exten => s-${st}-${ext.number},1,NoOp(${st} ${ext.number})`];
        if (st === "NOANSWER") lines.push(...missedCurl);
        lines.push(` same => n,Hangup()`, "");
        extensionsConf.push(...lines);
      }
    }
    // Dial() reports CONGESTION when the phone answers with an error (e.g. 503).
    // Goto(s-CONGESTION-<ext>) had no target and dropped the caller with no
    // forward or voicemail; treat it as unavailable.
    extensionsConf.push(
      `exten => s-CONGESTION-${ext.number},1,Goto(s-CHANUNAVAIL-${ext.number},1)`,
      "",
    );
  }

  extensionsConf.push(
    "exten => s-NOANSWER,1,Hangup()",
    "exten => s-BUSY,1,Hangup()",
    "exten => s-CHANUNAVAIL,1,Hangup()",
    "exten => s-CONGESTION,1,Hangup()",
    "exten => s-CANCEL,1,Hangup()",
    "",
    // Caller BYE during Dial aborts the dialplan — catch CDR here once.
    "exten => h,1,NoOp(Hangup handler CDR)",
    // CDR already posted (e.g. an unanswered leg that forwarded on): still file the recording.
    ` same => n,GotoIf($["\${MONOSIP_CDR_DONE}" = "1"]?hrec)`,
    ` same => n,GotoIf($["\${MONOSIP_QUEUE}" != ""]?hqueue)`,
    ` same => n,GotoIf($["\${MONOSIP_CALLEE}" = ""]?cdrdone)`,
    ...qosPrepLines(),
    // Caller BYE aborts the lines after Dial(), so the MixMonitor file never reached the panel.
    ` same => n(hrec),GotoIf($["\${MONOSIP_REC_DONE}" = "1" | "\${MONOSIP_RECFILE}" = ""]?reccdr)`,
    ` same => n,StopMixMonitor()`,
    // Flat var: nested () inside the CURL payload breaks the call.
    ` same => n,Set(MONOSIP_RECDUR=\${IF($["\${MONOSIP_BILL}" = ""]?0:\${MONOSIP_BILL})})`,
    ` same => n,${internalPost(
      "recording",
      `{"callId":"\${UNIQUEID}","file":"\${MONOSIP_RECFILE}","duration":\${MONOSIP_RECDUR}}`,
    )}`,
    ` same => n,Set(MONOSIP_REC_DONE=1)`,
    ` same => n(reccdr),NoOp(Recording)`,
    ` same => n,GotoIf($["\${MONOSIP_CDR_DONE}" = "1"]?cdrdone)`,
    ` same => n,Set(MONOSIP_WAIT=\${IF($["\${DIALSTATUS}" = "ANSWER" | "\${DIALSTATUS}" = ""]?$[\${MONOSIP_DUR} - \${MONOSIP_BILL}]:)})`,
    ` same => n,Set(MONOSIP_DISP=\${IF($["\${DIALSTATUS}"=""]?ANSWER:\${DIALSTATUS})})`,
    ` same => n,${internalPost(
      "cdr",
      `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"\${MONOSIP_CALLEE}","disposition":"\${MONOSIP_DISP}","billsec":\${MONOSIP_BILL},"duration":\${MONOSIP_DUR},"wait":"\${MONOSIP_WAIT}","direction":"internal","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
    )}`,
    " same => n,Goto(cdrdone)",
    // Caller left a queue (abandoned while waiting, or hung up on the agent)
    " same => n(hqueue),NoOp(Queue hangup CDR ${MONOSIP_QUEUE})",
    ...queueSelfUnpauseLines("${MONOSIP_QUEUE}", "hunpaused"),
    ...qosPrepLines({ dialedTime: false, cdrDuration: true }),
    ...queueOutcomeLines("hqout"),
    ` same => n,Set(MONOSIP_DISP=\${IF($["\${MONOSIP_AGENT}" = ""]?NOANSWER:ANSWER)})`,
    ` same => n,${internalPost(
      "cdr",
      `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"\${MONOSIP_QUEUE}","disposition":"\${MONOSIP_DISP}","billsec":\${MONOSIP_BILL},"duration":\${MONOSIP_CDRDUR},"direction":"internal","queueNumber":"\${MONOSIP_QUEUE}","extension":"\${MONOSIP_AGENT}","wait":"\${MONOSIP_QWAIT}","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
    )}`,
    " same => n(cdrdone),NoOp(CDR done)",
    // Hangup during Record() skips the lines after it. File the mailbox from here.
    ` same => n,GotoIf($["\${MONOSIP_VM_DONE}" = "1" | "\${MONOSIP_VMFILE}" = ""]?vmdone)`,
    ` same => n,Set(MONOSIP_VM_DONE=1)`,
    ` same => n,${internalPost(
      "voicemail",
      `{"extension":"\${MONOSIP_VMEXT}","caller":"\${MONOSIP_VMCID}","file":"\${MONOSIP_VMFILE}"}`,
    )}`,
    " same => n(vmdone),NoOp(Voicemail filed)",
    "",
  );

  // Voicemail deposit via Record → API (portal inbox). Path under the shared volume.
  // `#` or silence continues below and posts the file. A hangup skips those lines,
  // so the `h` extension posts MONOSIP_VMFILE instead. `k` keeps the wav on hangup.
  const vmRoot = voicemailDir();
  const vmDeposit = (ext: { number: string; voicemailGreeting: string | null }) => {
    const num = ext.number;
    const greet = (ext.voicemailGreeting ?? "").trim();
    return [
    `exten => *${num},1,NoOp(Voicemail deposit ${num})`,
    ` same => n,Answer()`,
    ...(greet ? [` same => n,Playback(monosip/${voicemailGreetingMediaId(num)})`] : []),
    ` same => n,Playback(beep)`,
    // Keep the number taken before Record(). The hangup path rewrites MONOSIP_CID
    // from CALLERID(num), which is often empty by then and showed up as a dash.
    ` same => n,Set(MONOSIP_VMCID=\${CALLERID(num)})`,
    ` same => n,GotoIf($["\${MONOSIP_VMCID}" != "" & "\${MONOSIP_VMCID}" != "-"]?vmkeep)`,
    ` same => n,Set(MONOSIP_VMCID=\${MONOSIP_CID})`,
    ` same => n(vmkeep),Set(MONOSIP_VMEXT=${num})`,
    ` same => n,Set(VMFILE=${vmRoot}/${num}-\${UNIQUEID})`,
    ` same => n,Set(MONOSIP_VMFILE=\${VMFILE}.wav)`,
    ` same => n,Record(\${MONOSIP_VMFILE},3,120,kq)`,
    ` same => n,${internalPost("voicemail", `{"extension":"${num}","caller":"\${MONOSIP_VMCID}","file":"\${MONOSIP_VMFILE}"}`)}`,
    ` same => n,Set(MONOSIP_VM_DONE=1)`,
    ` same => n,Hangup()`,
    "",
  ];
  };
  for (const ext of exts) {
    extensionsConf.push(...vmDeposit(ext));
  }

  // Ring groups / queues / emergency / outbound MUST stay in [from-internal]
  // (do not open another context before these).
  for (const rg of rgs) {
    const members = rgMembers
      .filter((m) => m.ringGroupId === rg.id)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((m) => exts.find((e) => e.id === m.extensionId))
      // DND members must not ring (the extension dialplan treats DND as busy;
      // ring groups dialled PJSIP/<n> directly and bypassed it).
      .filter((e) => e && !e.dnd);
    // unansweredDest* is saved by the admin API; it was never applied and every
    // unanswered ring group call was hung up.
    const rgFailover = resolveQueueDest(rg.unansweredDestType, rg.unansweredDestId) ?? "Hangup()";
    if (rg.strategy === "linear" || rg.strategy === "sequence") {
      // Ring one-by-one until answer
      const lines = [
        `; ring group ${rg.number}: ${confComment(rg.name)}`,
        `exten => ${rg.number},1,NoOp(Ring group ${rg.number} linear)`,
        " same => n,Gosub(monosip-blacklist,s,1)",
        ...(kvkkEnabled
          ? [
              ` same => n,GotoIf($["\${KVKK_DONE}" = "1"]?rgdial)`,
              ` same => n,Set(__KVKK_DONE=1)`,
              kvkkPlaybackLine(kvkkPromptId),
              ` same => n(rgdial),NoOp(KVKK)`,
            ]
          : []),
      ];
      for (const e of members) {
        lines.push(` same => n,Dial(${dialExtensionTargets(e!.number)},${rg.ringSeconds},tT)`);
        lines.push(` same => n,GotoIf($["\${DIALSTATUS}" = "ANSWER"]?rgdone)`);
      }
      lines.push(` same => n,${rgFailover}`, ` same => n(rgdone),Hangup()`, "");
      extensionsConf.push(...lines);
    } else {
      const dial = members.map((e) => dialExtensionTargets(e!.number)).join("&");
      extensionsConf.push(
        `; ring group ${rg.number}: ${confComment(rg.name)}`,
        `exten => ${rg.number},1,NoOp(Ring group ${rg.number})`,
        " same => n,Gosub(monosip-blacklist,s,1)",
        ...(kvkkEnabled
          ? [
              ` same => n,GotoIf($["\${KVKK_DONE}" = "1"]?rgdial)`,
              ` same => n,Set(__KVKK_DONE=1)`,
              kvkkPlaybackLine(kvkkPromptId),
              ` same => n(rgdial),NoOp(KVKK)`,
            ]
          : []),
        ...(dial ? [` same => n,Dial(${dial},${rg.ringSeconds},tT)`] : []),
        ` same => n,GotoIf($["\${DIALSTATUS}" = "ANSWER"]?rgdone)`,
        ` same => n,${rgFailover}`,
        ` same => n(rgdone),Hangup()`,
        "",
      );
    }
  }

  for (const q of qs) {
    const toApp = resolveQueueDest(q.timeoutDestType, q.timeoutDestId) ?? "Hangup()";
    const fullApp = resolveQueueDest(q.fullDestType, q.fullDestId) ?? "Hangup()";
    const jeApp = resolveQueueDest(q.joinemptyDestType, q.joinemptyDestId) ?? "Hangup()";
    const afterQueue = [
      ` same => n,GotoIf($["\${QUEUESTATUS}" = "TIMEOUT"]?qto)`,
      ` same => n,GotoIf($["\${QUEUESTATUS}" = "FULL"]?qfull)`,
      ` same => n,GotoIf($["\${QUEUESTATUS}" = "JOINEMPTY"]?qje)`,
      ` same => n,GotoIf($["\${QUEUESTATUS}" = "LEAVEEMPTY"]?qje)`,
      ` same => n,Hangup()`,
      ` same => n(qto),${toApp}`,
      ` same => n,Hangup()`,
      ` same => n(qfull),${fullApp}`,
      ` same => n,Hangup()`,
      ` same => n(qje),${jeApp}`,
      ` same => n,Hangup()`,
    ];
    // QUEUE_PRIO (set by flow VIP / priority var) is honored by Queue()
    // MEMBERINTERFACE=PJSIP/101 → agent extension for the portal call history
    const queueCdrLines = [
      ...qosPrepLines({ dialedTime: false, cdrDuration: true }),
      ` same => n,Set(MONOSIP_DISP=\${IF($["\${QUEUESTATUS}"=""]?ANSWER:\${QUEUESTATUS})})`,
      ...queueOutcomeLines("qout"),
      ` same => n,${internalPost(
        "cdr",
        `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"${q.number}","disposition":"\${MONOSIP_DISP}","billsec":\${MONOSIP_BILL},"duration":\${MONOSIP_CDRDUR},"direction":"internal","queueNumber":"${q.number}","extension":"\${MONOSIP_AGENT}","wait":"\${MONOSIP_QWAIT}","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
      )}`,
      ` same => n,Set(MONOSIP_CDR_DONE=1)`,
    ];
    // Queue-level MixMonitor (shared spool → recordings panel)
    const qRecFile = `/var/spool/asterisk/recording/\${UNIQUEID}-q${q.number}.wav`;
    const qRecRegister = internalPost(
      "recording",
      `{"callId":"\${UNIQUEID}","file":"/data/recordings/\${UNIQUEID}-q${q.number}.wav","extension":"${q.number}","duration":\${MONOSIP_BILL}}`,
    );
    // TTS announce language (sounds under /var/lib/asterisk/sounds/<lang>/)
    let qLang: "tr" | "en" = config.defaultLocale === "tr" ? "tr" : "en";
    try {
      const [srow] = await db.select().from(settings).limit(1);
      const s = SettingsSchema.parse(srow?.data ?? {});
      if (s.defaultLocale === "tr" || s.defaultLocale === "en") qLang = s.defaultLocale;
    } catch {
      /* keep env default */
    }
    qLang = queueLanguage(q.language, qLang);
    // Answer → MOH first → entry TTS → Queue (periodic position/holdtime while waiting)
    const mohName = queueMohClass(q.mohId);
    // Voice packs are looked up by name; only a language tag may come out of it.
    const chanLang = (
      q.announcePosition ? queueAnnounceLanguage(qLang, q.voice) : queueSoundLanguage(qLang, q.voice)
    ).replace(/[^A-Za-z0-9_-]/g, "");
    const queueHead = [
      `; queue ${q.number}: ${confComment(q.name)}`,
      `exten => ${q.number},1,NoOp(Queue ${q.number})`,
      " same => n,Gosub(monosip-blacklist,s,1)",
      ` same => n,Answer()`,
      // Hangup handler `h` posts the CDR if the caller leaves before Queue() returns
      ` same => n,Set(MONOSIP_QUEUE=${q.number})`,
      ` same => n,Set(MONOSIP_QSTART=)`,
      // Position on: <pack>_ann so periodic say_number plays qpos/N.
      // Otherwise the voice pack itself (tr_ema / en_male, falling back to tr / en).
      ` same => n,Set(CHANNEL(language)=${chanLang})`,
      ` same => n,Set(CHANNEL(musicclass)=${mohName})`,
      ...queueSelfPauseLines(q.number),
      ` same => n,GotoIf($["\${KVKK_DONE}" = "1"]?qkvkk)`,
      ` same => n,Set(__KVKK_DONE=1)`,
      kvkkEnabled ? kvkkPlaybackLine(kvkkPromptId) : ` same => n,NoOp(KVKK off)`,
      // The IVR snoop already records this caller for the whole call.
      ` same => n(qkvkk),ExecIf($["\${MONOSIP_FLOWREC}" != "1"]?MixMonitor(${qRecFile}))`,
      // Hold music starts right away
      ` same => n,StartMusicOnHold(${mohName})`,
      ` same => n,Wait(1)`,
    ];
    // First announcement: one cached TTS sentence; MOH pauses during Playback and resumes with Queue()
    if (q.announcePosition) {
      queueHead.push(
        ` same => n,Set(MYQPOS=$[$\{QUEUE_WAITING_COUNT(${q.number})} + 1])`,
        ` same => n,GotoIf($[\${MYQPOS} < 1]?qannhold)`,
        ` same => n,GotoIf($[\${MYQPOS} > 30]?qannhold)`,
        ` same => n,Playback(qpos/\${MYQPOS})`,
      );
    }
    // Optional first hold-time announcement (roughly position × 1 min, 1–30)
    if (q.announceHoldtime) {
      queueHead.push(
        ` same => n(qannhold),Set(MYQHOLD=$[$\{QUEUE_WAITING_COUNT(${q.number})} + 1])`,
        ` same => n,GotoIf($[\${MYQHOLD} < 1]?qjoin)`,
        ` same => n,GotoIf($[\${MYQHOLD} > 30]?qjoin)`,
        ` same => n,Playback(qhold/\${MYQHOLD})`,
        ` same => n(qjoin),NoOp(Join queue)`,
      );
    } else {
      queueHead.push(
        ` same => n(qannhold),NoOp(No hold announce)`,
        ` same => n(qjoin),NoOp(Join queue)`,
      );
    }
    const queueTail = [
      // Leave the position language before overflow (voicemail say_number).
      ...(q.announcePosition ? [` same => n,Set(CHANNEL(language)=${qLang})`] : []),
      ` same => n,StopMixMonitor()`,
      ...qosPrepLines({ dialedTime: false }),
      ` same => n,GotoIf($["\${MONOSIP_FLOWREC}" = "1"]?qrecdone)`,
      ` same => n,${qRecRegister}`,
      ` same => n(qrecdone),NoOp(Queue recording)`,
      ...queueSelfUnpauseLines(q.number, "qunpaused"),
      ...queueCdrLines,
      ...afterQueue,
    ];
    // QUEUE_PRIO channel var (set by flow VIP) is read by Queue() for priority jump
    const queueApp = `Queue(${q.number},tT,,,${Math.max(0, q.maxWait)})`;
    if (q.callbackEnabled) {
      // Offer callback (TTS), hangup keeps place; job dials when agents free
      extensionsConf.push(
        ...queueHead,
        ` same => n,Playback(queue-callback-offer)`,
        ` same => n,Read(CALLBACK_OPT,silence/1,1,,,2,5)`,
        ` same => n,GotoIf($["\${CALLBACK_OPT}" = "1"]?cb)`,
        ` same => n,Set(MONOSIP_QSTART=\${EPOCH})`,
        ` same => n,${queueApp}`,
        ...queueTail,
        ` same => n(cb),NoOp(Queue callback requested — keep place)`,
        ` same => n,Set(CBPLACE=$[$\{QUEUE_WAITING_COUNT(${q.number})} + 1])`,
        ` same => n,Set(MONOSIP_CID=\${CALLERID(num)})`,
        ` same => n,Set(DB(QCB/${q.number}/\${MONOSIP_CID})=\${EPOCH}|\${CBPLACE})`,
        ` same => n,${internalPost("queue-callback", `{"queue":"${q.number}","number":"\${MONOSIP_CID}","place":\${CBPLACE}}`)}`,
        // Callback keeps the caller's place — not an abandoned call
        ` same => n,Set(MONOSIP_CDR_DONE=1)`,
        ` same => n,StopMixMonitor()`,
        ...queueSelfUnpauseLines(q.number, "qcbunpause"),
        ` same => n,Playback(queue-callback-confirm)`,
        ` same => n,Hangup()`,
        "",
      );
    } else {
      extensionsConf.push(
        ...queueHead,
        ` same => n,Set(MONOSIP_QSTART=\${EPOCH})`,
        ` same => n,${queueApp}`,
        ...queueTail,
        "",
      );
    }
  }

  // Emergency numbers — always dial (skip the blacklist Gosub the _X. catch-all runs).
  // Sources from the policy engine's single EMERGENCY set (lib/call-policy.ts).
  const internalNumbers = [
    ...exts.map((e) => e.number),
    ...qs.map((q) => q.number),
    ...rgs.map((r) => r.number),
    ...flowRows.map((f) => f.extensionNumber ?? ""),
  ];
  const outboundRecPrep = outboundRecordingPrepLines(exts);

  for (const em of emergencyDialplanNumbers(EMERGENCY, internalNumbers)) {
    extensionsConf.push(
      `exten => ${em},1,NoOp(Emergency ${em})`,
      ...outboundRecPrep,
      ` same => n,Stasis(monosip-outbound,${em})`,
      ` same => n,Hangup()`,
      "",
    );
  }

  extensionsConf.push(
    "exten => _X.,1,NoOp(Outbound ${EXTEN})",
    // A short number that is not an extension comes back here from Stasis.
    // Without this, 900 → outbound → 900 loops and the caller hears nothing.
    ` same => n,GotoIf($["\${MONOSIP_OUTBOUND_TRIED}" = "1"]?nostuck)`,
    " same => n,Set(MONOSIP_OUTBOUND_TRIED=1)",
    " same => n,Gosub(monosip-blacklist,s,1)",
    // MixMonitor before Stasis → trunk continue (hangup handler registers the WAV).
    ...outboundRecPrep,
    " same => n,Stasis(monosip-outbound,${EXTEN})",
    " same => n,Hangup()",
    " same => n(nostuck),Playback(ss-noservice)",
    " same => n,Hangup()",
    "",
  );

  // Dedicated context for flow-runtime voicemail redirects (after from-internal)
  extensionsConf.push("[monosip-voicemail]", "");
  for (const ext of exts) {
    extensionsConf.push(
      `exten => *${ext.number},1,Goto(from-internal,*${ext.number},1)`,
      `exten => ${ext.number},1,Goto(from-internal,*${ext.number},1)`,
      "",
    );
  }

  // Website widgets: guest may only dial their widget DID
  extensionsConf.push(
    "[from-widget]",
    "exten => _X.,1,NoOp(Widget guest ${CHANNEL(endpoint)} dial ${EXTEN})",
    " same => n,GotoIf($[\"${EXTEN}\" = \"${MONOSIP_WIDGET_NUM}\"]?ok:deny)",
    " same => n(deny),Playback(ss-noservice)",
    " same => n,Hangup(21)",
    " same => n(ok),Set(TIMEOUT(absolute)=${IF($[\"${MONOSIP_WIDGET_MAX}\"=\"\"]?600:${MONOSIP_WIDGET_MAX})})",
    CALLER_NUM_FILTER,
    " same => n,Stasis(monosip-inbound,${EXTEN},${CALLERID(num)})",
    " same => n,Hangup()",
    "",
  );

  try {
    const widgets = await db.select().from(webWidgets).where(eq(webWidgets.enabled, true));
    for (const w of widgets) {
      extensionsConf.push(
        `; widget ${confComment(w.publicKey)} DID ${confComment(w.number)} -> ${confComment(w.destType)}:${confComment(w.destId)}`,
      );
    }
  } catch {
    /* migrations may lag */
  }

  extensionsConf.push(
    "[from-trunk]",
    "exten => _X.,1,NoOp(Inbound DID ${EXTEN})",
    // The caller number comes from the network. Reduced to dial characters it
    // cannot add an application argument or break a comparison further on.
    CALLER_NUM_FILTER,
    " same => n,Stasis(monosip-inbound,${EXTEN},${CALLERID(num)})",
    " same => n,Hangup()",
    // E.164 Request-URI (+90212…): "_X." never matches a leading "+", so these
    // INVITEs were answered 404. Routing compares DIDs with and without "+".
    "exten => _+X.,1,NoOp(Inbound DID ${EXTEN})",
    CALLER_NUM_FILTER,
    " same => n,Stasis(monosip-inbound,${EXTEN},${CALLERID(num)})",
    " same => n,Hangup()",
    // Request-URI user "s" (registration without a DID in Contact): take the DID from To.
    "exten => s,1,Set(MONOSIP_TO_DID=${FILTER(0-9+*#,${CUT(CUT(PJSIP_HEADER(read,To),@,1),:,2)})})",
    ' same => n,GotoIf($["${MONOSIP_TO_DID}" = "" | "${MONOSIP_TO_DID}" = "s"]?nodid)',
    " same => n,Goto(from-trunk,${MONOSIP_TO_DID},1)",
    " same => n(nodid),Hangup()",
    "",
    "[stasis-flow]",
    "exten => _X.,1,Stasis(monosip-flow,${EXTEN})",
    " same => n,Hangup()",
    "",
    // Flow transfer: Dial then re-enter Stasis with DIALSTATUS on failure
    "[monosip-flow-dial]",
    "exten => s,1,NoOp(Flow dial ${MONOSIP_DIAL_TARGET})",
    ...(kvkkEnabled
      ? [
          ` same => n,GotoIf($["\${KVKK_DONE}" = "1"]?flowdial)`,
          ` same => n,Set(__KVKK_DONE=1)`,
          kvkkPlaybackLine(kvkkPromptId),
          ` same => n(flowdial),NoOp(KVKK)`,
        ]
      : []),
    " same => n,Dial(PJSIP/${MONOSIP_DIAL_TARGET}&PJSIP/${MONOSIP_DIAL_TARGET}w,${IF($[\"${MONOSIP_DIAL_TIMEOUT}\"=\"\"]?30:${MONOSIP_DIAL_TIMEOUT})},tTm(${IF($[\"${MONOSIP_DIAL_MOH}\"=\"\"]?default:${MONOSIP_DIAL_MOH})}))",
    " same => n,GotoIf($[\"${DIALSTATUS}\" = \"ANSWER\"]?done)",
    " same => n,Stasis(monosip-flow,dial-failed,${DIALSTATUS})",
    " same => n,Hangup()",
    // Answered: write CDR + MOS before hangup (inbound/IVR quality samples)
    " same => n(done),NoOp(Flow dial answered — CDR)",
    ...qosPrepLines({ dialedTime: false, cdrDuration: true }).map((l) =>
      l.replace(" same => n,", " same => n,"),
    ),
    ` same => n,${internalPost(
      "cdr",
      `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"\${MONOSIP_DIAL_TARGET}","disposition":"ANSWERED","billsec":\${MONOSIP_BILL},"duration":\${MONOSIP_CDRDUR},"direction":"internal","extension":"\${MONOSIP_DIAL_TARGET}","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
    )}`,
    " same => n,Set(MONOSIP_CDR_DONE=1)",
    " same => n,Hangup()",
    "",
    // Caller BYE during answered Dial aborts the lines after Dial(); catch CDR here
    // so ChannelDestroyed does not finalize the inbound row as NOANSWER.
    "exten => h,1,NoOp(Flow dial hangup)",
    ` same => n,GotoIf($["\${MONOSIP_CDR_DONE}" = "1"]?fdone)`,
    ...qosPrepLines({ dialedTime: false, cdrDuration: true }),
    ` same => n,Set(MONOSIP_DISP=\${IF($["\${ANSWEREDTIME}" != "" & 0\${ANSWEREDTIME} > 0]?ANSWER:\${IF($["\${DIALSTATUS}"=""]?NOANSWER:\${DIALSTATUS})})})`,
    ` same => n,${internalPost(
      "cdr",
      `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"\${MONOSIP_DIAL_TARGET}","disposition":"\${MONOSIP_DISP}","billsec":\${IF($["\${ANSWEREDTIME}"!=""]?\${ANSWEREDTIME}:\${MONOSIP_BILL})},"duration":\${MONOSIP_CDRDUR},"direction":"internal","extension":"\${MONOSIP_DIAL_TARGET}","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
    )}`,
    " same => n,Set(MONOSIP_CDR_DONE=1)",
    " same => n(fdone),NoOp(Flow dial hangup done)",
    "",
    // ARI continue: trunk_XXXXXXXX_<digits> → Dial(PJSIP/digits@trunk_XXXXXXXX)
    "[monosip-trunk-dial]",
    // "[n]": a bare N in an Asterisk pattern means [2-9], so "_trunk_." never matched
    "exten => _tru[n]k_.,1,NoOp(Trunk dial ${EXTEN})",
    " same => n,Set(TRUNK=${EXTEN:0:14})",
    // Routes may prepend text; only dial characters reach the Dial() argument list.
    " same => n,Set(NUM=${FILTER(0-9A-Za-z*#+,${EXTEN:15})})",
    " same => n(dial),GosubIf($[${DIALPLAN_EXISTS(monosip-trunk-cli,${TRUNK},1)}]?monosip-trunk-cli,${TRUNK},1)",
    " same => n,Dial(PJSIP/${NUM}@${TRUNK},120)",
    // Provider failover: next trunk from MONOSIP_TRUNK_FALLBACK (set by ARI, '&'-separated)
    ' same => n,GotoIf($[("${DIALSTATUS}" = "CHANUNAVAIL" | "${DIALSTATUS}" = "CONGESTION") & "${MONOSIP_TRUNK_FALLBACK}" != ""]?next)',
    // Finalize CDR with real talk time (Stasis left via continue — no ARI hangup event)
    ...qosPrepLines({ dialedTime: false, cdrDuration: true }),
    ` same => n,${internalPost(
      "cdr",
      `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"\${NUM}","disposition":"\${DIALSTATUS}","billsec":\${MONOSIP_BILL},"duration":\${MONOSIP_CDRDUR},"direction":"outbound","trunk":"\${TRUNK}","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
    )}`,
    " same => n,Set(MONOSIP_CDR_DONE=1)",
    " same => n,Hangup()",
    " same => n(next),Set(TRUNK=${CUT(MONOSIP_TRUNK_FALLBACK,&,1)})",
    " same => n,Set(MONOSIP_TRUNK_FALLBACK=${CUT(MONOSIP_TRUNK_FALLBACK,&,2-)})",
    " same => n,NoOp(Trunk failover ${DIALSTATUS} → ${TRUNK})",
    " same => n,Goto(dial)",
    "",
    // Caller BYE during Dial aborts the lines after Dial(); catch CDR here.
    // Recording is usually handled by monosip-rec-hangup (hangup_handler_push).
    "exten => h,1,NoOp(Trunk dial hangup)",
    ` same => n,GotoIf($["\${MONOSIP_CDR_DONE}" = "1"]?tdone)`,
    ...qosPrepLines({ dialedTime: false, cdrDuration: true }),
    ` same => n,Set(MONOSIP_DISP=\${IF($["\${ANSWEREDTIME}" != "" & 0\${ANSWEREDTIME} > 0]?ANSWER:\${IF($["\${DIALSTATUS}"=""]?NOANSWER:\${DIALSTATUS})})})`,
    ` same => n,${internalPost(
      "cdr",
      `{"callId":"\${UNIQUEID}","caller":"\${MONOSIP_CID}","callee":"\${IF($["\${NUM}"=""]?\${MONOSIP_CALLEE}:\${NUM})}","disposition":"\${MONOSIP_DISP}","billsec":\${IF($["\${ANSWEREDTIME}"!=""]?\${ANSWEREDTIME}:\${MONOSIP_BILL})},"duration":\${MONOSIP_CDRDUR},"direction":"outbound","trunk":"\${TRUNK}","mos":"\${MONOSIP_MOS}","jitter":"\${MONOSIP_JIT}","packetLoss":"\${MONOSIP_LOSS}"}`,
    )}`,
    " same => n,Set(MONOSIP_CDR_DONE=1)",
    " same => n(tdone),NoOp(Trunk dial hangup done)",
    "",
    // Runs wherever the channel hangs up after hangup_handler_push (Stasis continue
    // to monosip-trunk-dial, mid-bridge BYE, or after Dial returns).
    "[monosip-rec-hangup]",
    "exten => s,1,NoOp(Register MixMonitor on hangup)",
    ` same => n,GotoIf($["\${MONOSIP_REC_DONE}" = "1" | "\${MONOSIP_RECFILE}" = ""]?done)`,
    " same => n,StopMixMonitor()",
    // Prefer ANSWEREDTIME (available after bridged Dial). Omit duration when 0 so
    // /internal/recording keeps the WAV and uses file length (explicit 0 deletes).
    ` same => n,Set(MONOSIP_RECDUR=\${IF($["\${ANSWEREDTIME}" != "" & 0\${ANSWEREDTIME} > 0]?\${ANSWEREDTIME}:\${IF($["\${MONOSIP_BILL}" != "" & 0\${MONOSIP_BILL} > 0]?\${MONOSIP_BILL}:)})})`,
    ` same => n,GotoIf($["\${MONOSIP_RECDUR}" = ""]?omitdur)`,
    ` same => n,${internalPost(
      "recording",
      `{"callId":"\${UNIQUEID}","file":"\${MONOSIP_RECFILE}","duration":\${MONOSIP_RECDUR}}`,
    )}`,
    " same => n,Goto(mark)",
    ` same => n(omitdur),${internalPost(
      "recording",
      `{"callId":"\${UNIQUEID}","file":"\${MONOSIP_RECFILE}"}`,
    )}`,
    " same => n(mark),Set(MONOSIP_REC_DONE=1)",
    " same => n(done),Return()",
    "",
    "[monosip-trunk-cli]",
    ...trks.flatMap((t) => trunkCliNameLines(`trunk_${t.id.slice(0, 8)}`, t.callerId)),
    "",
  );

  for (const route of inbound.sort((a, b) => a.priority - b.priority)) {
    extensionsConf.push(
      `; inbound ${confComment(route.did)} -> ${confComment(route.destType)}:${confComment(route.destId)} caller=${confComment(route.callerPattern ?? "*")}`,
    );
  }

  for (const route of outbound) {
    extensionsConf.push(
      `; outbound ${confComment(route.name)} pattern=${confComment(route.pattern)} trunks=${confComment(JSON.stringify(route.trunkIds))}`,
    );
  }

  // Live check so a blacklist row applies on the next call, including internal dials.
  extensionsConf.push(
    "[monosip-blacklist]",
    "exten => s,1,NoOp(Blacklist ${EXTEN} from ${CALLERID(num)})",
    " same => n,Set(MONOSIP_BLCID=${CALLERID(num)})",
    ` same => n,${internalPost("blacklist", '{"number":"\${EXTEN}","direction":"outbound"}')}`,
    ` same => n,GotoIf($["\${MONOSIP_HOOK:0:1}" = "1"]?block)`,
    ` same => n,${internalPost("blacklist", '{"number":"\${MONOSIP_BLCID}","direction":"inbound"}')}`,
    ` same => n,GotoIf($["\${MONOSIP_HOOK:0:1}" = "1"]?block)`,
    " same => n,Return()",
    " same => n(block),Hangup(17)",
    "",
  );

  // MOH under shared monosip volume (API upload + Asterisk playback)
  const mohConf = ["; MonoSIP musiconhold — generated", ""];
  const mohRoot = path.join(dir, "moh");
  await ensureDir(path.join(mohRoot, "default"));
  const mohDirs = ["default"];
  const sections = new Set<string>();
  for (const m of moh) {
    // [default] comes from the base musiconhold.conf; a second one here was listed twice.
    if (isDefaultMoh(m.name)) continue;
    const section = mohSectionName(m.name);
    if (sections.has(section)) {
      console.warn(`[config] hold music class ${JSON.stringify(m.name)} skipped: duplicate of [${section}]`);
      continue;
    }
    sections.add(section);
    const dirName = mohDirName(m.name);
    const classDir = path.join(mohRoot, dirName);
    // Upgrade: a class that shared the old replaced-characters directory takes its
    // files along, unless a class with exactly that name owns the directory.
    const legacy = legacyMohDirName(m.name);
    if (legacy !== dirName && !moh.some((o) => mohDirName(o.name) === legacy)) {
      await rename(path.join(mohRoot, legacy), classDir).catch(() => undefined);
    }
    await ensureDir(classDir);
    mohConf.push(`[${section}]`, "mode=files", `directory=${classDir}`, "");
    mohDirs.push(dirName);
  }
  const mohFiles = await mohFilesFingerprint(mohRoot, mohDirs);
  const mohFilesChanged = mohFilesDirty || mohFiles !== lastMohFiles;
  lastMohFiles = mohFiles;
  mohFilesDirty = false;

  const writeOpts = { mode: 0o644 } as const;
  /** Write a config file; true when its content actually changed. */
  const put = async (name: string, content: string): Promise<boolean> => {
    const file = path.join(dir, name);
    const before = await readFile(file, "utf8").catch(() => null);
    await writeFile(file, content, writeOpts);
    return before !== content;
  };
  // First run after boot reloads everything (Asterisk may have loaded older files)
  // except the ACL, which only reloads on a real change — an ACL reload already
  // reloads res_pjsip, see reloadPlan.
  const changes: ConfigChanges = {
    pjsip: (await put("pjsip_monosip.conf", pjsip.join("\n"))) || firstReload,
    acl: await put("acl_monosip.conf", namedAclConf.join("\n")),
    queues: (await put("queues_monosip.conf", queuesConf.join("\n"))) || firstReload,
    extensions: (await put("extensions_monosip.conf", extensionsConf.join("\n"))) || firstReload,
    moh: (await put("musiconhold_monosip.conf", mohConf.join("\n"))) || firstReload || mohFilesChanged,
  };

  await ensureAsteriskCanReadConfig(dir);
  // One reload path only. The API reloads over the CLI when it can (all-in-one);
  // reload.flag (watched by start-asterisk.sh / the Compose sidecar) is the fallback.
  // Writing both made two reload sequences race — the deadlock described above.
  // Seed sets MONOSIP_ASTERISK_CLI_RELOAD=0 so it never blocks on Asterisk.
  const cliReloaded =
    process.env.MONOSIP_ASTERISK_CLI_RELOAD !== "0" ? await reloadAsteriskCli(changes) : false;
  if (!cliReloaded) {
    await writeFile(path.join(dir, "reload.flag"), `${Date.now()}\n`, writeOpts);
  }

  // Keep dialplan DND checks in sync with Postgres
  try {
    const { seedDndFromDb } = await import("../lib/astdb-dnd.js");
    await seedDndFromDb(exts.map((e) => ({ number: e.number, dnd: e.dnd })));
  } catch (e) {
    console.warn("[config] DND AstDB seed skipped:", (e as Error).message);
  }

  // Queue TTS pack: position/holdtime + callback offer/confirm prompts
  const needAnnounce = qs.some(
    (q) => q.announcePosition || q.announceHoldtime || q.callbackEnabled,
  );
  if (needAnnounce) {
    void import("../lib/queue-announce-tts.js")
      .then(({ ensureQueueAnnounceSounds }) => ensureQueueAnnounceSounds())
      .catch((e) => console.warn("[config] queue TTS pack:", (e as Error).message));
  }
}

export async function tryReloadAsterisk(): Promise<boolean> {
  try {
    await writeAsteriskConfig();
    const auth = Buffer.from(
      `${config.asterisk.ariUser}:${config.asterisk.ariPassword}`,
    ).toString("base64");
    const res = await fetch(`${config.asterisk.ariUrl}/ari/asterisk/info`, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
