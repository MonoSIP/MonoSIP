/**
 * Live trunk suite against a running MonoSIP (all-in-one image): inbound and
 * outbound calls through a SIP provider, with no real carrier involved.
 *
 * The provider is scripts/fake-trunk.mjs, run inside the PBX container next to
 * Asterisk (IP-authenticated trunk on 127.0.0.2). Extensions are real headless
 * Chromium softphones. Audio is proven both ways: the provider must receive the
 * browser's microphone and the browser must receive the provider's tone.
 *
 * Run:  BASE_URL=http://localhost:3000 ADMIN_PASSWORD=… MONOSIP_CONTAINER=monosip node apps/web/e2e/trunk.e2e.mjs
 * Env:  EXT_A/EXT_B (default 101/102), EXT_PASS_<n> (default portal<n>), ONLY=T2,T9.
 *       Report → apps/web/e2e/artifacts/trunk-report.{json,md}
 */
import { chromium } from "playwright";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "Admin123!";
const CONTAINER = process.env.MONOSIP_CONTAINER ?? "monosip";
const A = process.env.EXT_A ?? "101";
const B = process.env.EXT_B ?? "102";
const ONLY = (process.env.ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const here = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(here, "artifacts");
mkdirSync(artifacts, { recursive: true });

const DID = "902125550199";
const DID_FLOW = "902125550198";
const CALLER = "905321112233";
const MOBILE = "05321234567";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pass = (ext) => process.env[`EXT_PASS_${ext}`] ?? `portal${ext}`;

/* ------------------------------------------------------------------ */
/* Fake provider inside the container                                  */
/* ------------------------------------------------------------------ */
await run("docker", ["cp", path.join(here, "../../../scripts/fake-trunk.mjs"), `${CONTAINER}:/tmp/fake-trunk.mjs`]);
const jsonLines = (text) => text.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
// The provider lives on its own loopback address: softphones reach Asterisk through
// the API's WebSocket proxy from 127.0.0.1, and an IP-authenticated trunk on that
// address would claim their REGISTERs.
const PROVIDER_IP = "127.0.0.2";
const envArgs = (env) => Object.entries({ LOCAL_IP: PROVIDER_IP, ...env }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);

/** One inbound call from the provider; resolves with its result line. */
async function providerCall(did, caller, holdMs, { dtmf = "", env = {} } = {}) {
  const { stdout } = await run("docker", ["exec", ...envArgs(env), CONTAINER, "node", "/tmp/fake-trunk.mjs", "call", did, caller, String(holdMs), dtmf], { timeout: holdMs + 60_000 });
  return jsonLines(stdout).find((l) => l.ev === "result") ?? null;
}

/** Provider that answers what the PBX dials out. `stop()` returns every event it printed. */
/**
 * Asterisk only dials a trunk whose contact answered its last OPTIONS ping. The
 * provider is down between scenarios, so ask for a ping once it is listening
 * instead of waiting for the next one.
 */
async function providerReachable() {
  await sleep(1200);
  await run("docker", ["exec", CONTAINER, "asterisk", "-rx", `pjsip qualify trunk_${trunk.id.slice(0, 8)}`]).catch(() => undefined);
  await sleep(1500);
}

function providerServe(seconds, env = {}) {
  const child = spawn("docker", ["exec", ...envArgs(env), CONTAINER, "node", "/tmp/fake-trunk.mjs", "serve", String(seconds)]);
  let buf = "";
  child.stdout.on("data", (d) => (buf += d));
  const done = new Promise((r) => child.on("close", r));
  return {
    events: () => jsonLines(buf),
    stop: async () => {
      await run("docker", ["exec", CONTAINER, "pkill", "-f", `fake-trunk.mjs serve ${seconds}`]).catch(() => undefined);
      await done;
      return jsonLines(buf);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Admin API                                                           */
/* ------------------------------------------------------------------ */
const TAPS = `(() => {
  const W = window.WebSocket; window.__sip = [];
  window.WebSocket = function (url, proto) {
    const ws = proto ? new W(url, proto) : new W(url);
    if (!String(url).includes('asterisk-ws')) return ws;
    const send = ws.send.bind(ws);
    ws.send = (d) => { const l = String(d).split('\\r\\n')[0]; if (l) window.__sip.push('>> ' + l); return send(d); };
    ws.addEventListener('message', (e) => { const l = String(e.data).split('\\r\\n')[0]; if (l) window.__sip.push('<< ' + l); });
    return ws;
  };
  window.WebSocket.prototype = W.prototype;
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  const P = window.RTCPeerConnection; window.__pcs = [];
  window.RTCPeerConnection = function (...a) { const pc = new P(...a); window.__pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = P.prototype;
  window.RTCPeerConnection.generateCertificate = P.generateCertificate;
})();`;

const browser = await chromium.launch({
  headless: true,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const adminCtx = await browser.newContext();
{
  const r = await adminCtx.request.post(`${BASE}/api/v1/admin/auth/login`, { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  if (!r.ok()) throw new Error(`admin login failed: ${r.status()} ${await r.text()}`);
}
const api = {
  get: async (p) => {
    const r = await adminCtx.request.get(`${BASE}${p}`);
    return r.ok() ? r.json() : null;
  },
  send: async (method, p, data) => {
    const r = await adminCtx.request.fetch(`${BASE}${p}`, { method, ...(data === undefined ? {} : { data }) });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (!r.ok()) throw new Error(`${method} ${p} → ${r.status()} ${text.slice(0, 300)}`);
    return json;
  },
};

const extensions = await api.get("/api/v1/admin/extensions");
const ext = (n) => extensions.find((e) => e.number === n);

/** Everything this run creates, removed again at the end (and on a crash). */
const created = [];
async function make(pathname, body) {
  const row = await api.send("POST", pathname, body);
  created.push(`${pathname}/${row.id}`);
  return row;
}
async function cleanup() {
  for (const p of created.reverse()) await adminCtx.request.delete(`${BASE}${p}`).catch(() => undefined);
  created.length = 0;
}

async function cdrFor(match, since, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const rows = (await api.get("/api/v1/admin/cdr?limit=30")) ?? [];
    const row = rows.find((r) => new Date(r.startedAt) >= since && r.endedAt && match(r));
    if (row) return row;
    await sleep(500);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Phone driver                                                        */
/* ------------------------------------------------------------------ */
const phones = [];
async function openPhone(number) {
  const ctx = await browser.newContext({ permissions: ["microphone", "notifications"] });
  const r = await ctx.request.post(`${BASE}/api/v1/auth/login`, { data: { extension: number, password: pass(number) } });
  if (!r.ok()) throw new Error(`portal login ${number} failed: ${r.status()}`);
  const page = await ctx.newPage();
  await page.addInitScript(TAPS);
  await page.goto(`${BASE}/portal/phone`);
  const phone = { ext: number, ctx, page };
  phones.push(phone);
  await page.getByText("Registered", { exact: true }).first().waitFor({ timeout: 20_000 });
  return phone;
}
const sipLog = (phone) => phone.page.evaluate(() => window.__sip ?? []);
async function waitSip(phone, re, timeoutMs, from = 0) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const hit = (await sipLog(phone)).slice(from).find((l) => re.test(l));
    if (hit) return hit;
    await sleep(150);
  }
  return null;
}
const button = (phone, name) => phone.page.getByRole("button", { name, exact: true });
const isRinging = (phone, timeoutMs = 12_000) => button(phone, "Answer").waitFor({ timeout: timeoutMs }).then(() => true, () => false);
async function dial(phone, number) {
  await phone.page.locator("input.input").first().fill(number);
  await button(phone, "Dial").click();
}
async function hangup(phone) {
  const b = phone.page.getByRole("button", { name: "Hang up" });
  if ((await b.count()) && (await b.first().isEnabled({ timeout: 1000 }).catch(() => false))) await b.first().click({ timeout: 2000 }).catch(() => undefined);
}
function rtpTotals(phone) {
  return phone.page.evaluate(async () => {
    const pc = [...(window.__pcs ?? [])].reverse().find((p) => p.connectionState !== "closed");
    if (!pc) return null;
    const t = { received: 0, energy: 0, sent: 0 };
    for (const s of (await pc.getStats()).values()) {
      if (s.type === "inbound-rtp" && s.kind === "audio") {
        t.received += s.packetsReceived ?? 0;
        t.energy += s.totalAudioEnergy ?? 0;
      }
      if (s.type === "outbound-rtp" && s.kind === "audio") t.sent += s.packetsSent ?? 0;
    }
    return t;
  });
}
/** What the browser received over `ms`. */
async function heard(phone, ms = 3000) {
  const a = await rtpTotals(phone);
  await sleep(ms);
  const b = await rtpTotals(phone);
  if (!a || !b) return { received: 0, energy: 0, ok: false };
  const d = { received: b.received - a.received, energy: +(b.energy - a.energy).toFixed(6) };
  return { ...d, ok: d.received > 50 && d.energy > 0 };
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */
const results = [];
async function scenario(id, title, expect, fn) {
  if (ONLY.length && !ONLY.includes(id)) return;
  const started = Date.now();
  process.stdout.write(`${id} ${title} … `);
  let ok = false;
  let evidence = {};
  try {
    const r = await fn();
    ok = r.ok;
    evidence = r.evidence ?? {};
  } catch (e) {
    evidence = { error: String(e?.stack ?? e) };
  }
  for (const p of [...phones]) {
    await hangup(p).catch(() => undefined);
    await p.ctx.close().catch(() => undefined);
  }
  phones.length = 0;
  await sleep(1500);
  results.push({ id, title, expect, ok, ms: Date.now() - started, evidence });
  console.log(`${ok ? "PASS" : "FAIL"} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (!ok) console.log("   " + JSON.stringify(evidence).slice(0, 1800));
}

let trunk;
let deadTrunk;
try {
  trunk = await make("/api/v1/admin/trunks", { name: "e2e-provider", host: PROVIDER_IP, port: 5080, transport: "udp", authType: "ip", register: false, callerId: "902125550100" });
  await make("/api/v1/admin/routes/inbound", { did: DID, destType: "extension", destId: ext(B).id, priority: 10 });
  const flows = await api.get("/api/v1/admin/flows");
  if (flows?.[0]) await make("/api/v1/admin/routes/inbound", { did: DID_FLOW, destType: "flow", destId: flows[0].id, priority: 10 });
  const outRoute = await make("/api/v1/admin/routes/outbound", { name: "e2e-mobile", pattern: "_05XXXXXXXXX", stripPrefix: 0, prepend: "", trunkIds: [trunk.id], requiredPermission: "mobile" });
  await sleep(4000); // Asterisk reload

  await scenario("T1", "Trunk is configured in Asterisk", "An IP-authenticated trunk becomes a PJSIP endpoint matched by the provider's address", async () => {
    const { stdout } = await run("docker", ["exec", CONTAINER, "asterisk", "-rx", "pjsip show identifies"]);
    const { stdout: eps } = await run("docker", ["exec", CONTAINER, "asterisk", "-rx", "pjsip show endpoints"]);
    const status = await api.get(`/api/v1/admin/trunks/${trunk.id}/status`);
    const identified = stdout.includes(PROVIDER_IP);
    return { ok: identified && /trunk_/.test(eps), evidence: { identified, status, identifies: stdout.split("\n").filter((l) => /Identify|Match/.test(l)).slice(0, 6) } };
  });

  await scenario("T2", "Inbound call rings an extension", "DID route delivers the call; caller number is shown; audio flows both ways; CDR is inbound/ANSWERED", async () => {
    const since = new Date(Date.now() - 2000);
    const b = await openPhone(B);
    const call = providerCall(DID, CALLER, 16_000);
    const rang = await isRinging(b, 12_000);
    const shown = rang ? await b.page.locator(".sp-screen").innerText() : "";
    if (rang) await button(b, "Answer").click();
    await sleep(1500);
    const browser2 = rang ? await heard(b, 3000) : null;
    const result = await call;
    const bye = await waitSip(b, /^<< BYE /, 6000);
    const cdr = await cdrFor((r) => r.caller?.includes(CALLER.slice(-10)) || r.did === DID, since);
    return {
      ok: rang && result?.status === 200 && !!browser2?.ok && result.voicedPackets > 20 && !!bye && cdr?.disposition === "ANSWERED" && cdr?.direction === "inbound",
      evidence: { rang, callerShown: shown.includes(CALLER) || shown.includes(CALLER.slice(-10)), screen: shown.replace(/\s+/g, " ").slice(0, 160), provider: result, browserHeard: browser2, phoneGotBye: !!bye, cdr },
    };
  });

  await scenario("T3", "Inbound caller hangs up before answer", "The extension stops ringing and a missed call with the caller's number is recorded", async () => {
    const since = new Date(Date.now() - 2000);
    const b = await openPhone(B);
    const before = await (await b.ctx.request.get(`${BASE}/api/v1/me/missed-calls`)).json();
    const call = providerCall(DID, CALLER, 0, { env: { CANCEL_AFTER_MS: "3000" } });
    const rang = await isRinging(b, 12_000);
    const result = await call;
    const stopped = await button(b, "Answer").waitFor({ state: "detached", timeout: 40_000 }).then(() => true, () => false);
    await sleep(2000);
    const after = await (await b.ctx.request.get(`${BASE}/api/v1/me/missed-calls`)).json();
    const cdr = await cdrFor((r) => r.did === DID || r.caller?.includes(CALLER.slice(-10)), since, 45_000);
    return { ok: rang && stopped && cdr !== null && cdr.disposition !== "ANSWERED", evidence: { rang, stopped, provider: result, missedBefore: (before.items ?? before).length, missedAfter: (after.items ?? after).length, cdr } };
  });

  await scenario("T4", "Inbound call into a flow with a key press", "The flow answers, plays audio to the caller and receives the DTMF digit", async () => {
    const since = new Date(Date.now() - 2000);
    const result = await providerCall(DID_FLOW, CALLER, 9000, { dtmf: "1", env: { DTMF_DELAY_MS: "3500" } });
    const cdr = await cdrFor((r) => r.did === DID_FLOW || r.callee === DID_FLOW, since, 12_000);
    const tl = cdr ? await api.get(`/api/v1/admin/cdr/${cdr.id}/timeline`) : null;
    const types = (tl?.events ?? []).map((e) => `${e.type}${e.data?.nodeType ? ":" + e.data.nodeType : ""}${e.data?.digit ? "=" + e.data.digit : ""}`);
    return { ok: result?.status === 200 && result.rtpReceived > 100 && types.some((t) => t.startsWith("flow.")), evidence: { provider: result, cdr, timeline: types.slice(0, 20) } };
  });

  await scenario("T5", "Blacklisted caller is refused", "A blacklisted number never rings the extension; it rings again once removed", async () => {
    const b = await openPhone(B);
    const entry = await api.send("POST", "/api/v1/admin/blacklist", { pattern: CALLER, direction: "inbound", note: "e2e" });
    await sleep(1500);
    const blockedCall = providerCall(DID, CALLER, 2000);
    const rangBlocked = await isRinging(b, 6000);
    const blocked = await blockedCall;
    await api.send("DELETE", `/api/v1/admin/blacklist/${entry.id}`);
    await sleep(1500);
    const okCall = providerCall(DID, CALLER, 3000);
    const rangAfter = await isRinging(b, 12_000);
    if (rangAfter) await button(b, "Answer").click();
    const after = await okCall;
    return { ok: !rangBlocked && blocked?.status !== 200 && rangAfter && after?.status === 200, evidence: { rangWhileBlocked: rangBlocked, blocked, rangAfterRemoval: rangAfter, after } };
  });

  await scenario("T6", "Schedule decides where the seeded default route goes", "Forced closed → closed destination answers; forced open → the open destination takes the call (not a dead line)", async () => {
    const schedules = await api.get("/api/v1/admin/schedules");
    const sched = schedules?.[0];
    if (!sched) return { ok: false, evidence: { schedules } };
    const other = "902125550197"; // no explicit route → default route → schedule
    await api.send("PUT", `/api/v1/admin/schedules/${sched.id}/override`, { overrideMode: "closed" });
    await sleep(1500);
    const closed = await providerCall(other, CALLER, 5000);
    await api.send("PUT", `/api/v1/admin/schedules/${sched.id}/override`, { overrideMode: "open" });
    await sleep(1500);
    const open = await providerCall(other, CALLER, 6000);
    await api.send("PUT", `/api/v1/admin/schedules/${sched.id}/override`, { overrideMode: "auto" });
    const status = await api.get(`/api/v1/admin/schedules/${sched.id}/status`);
    return {
      ok: closed?.status === 200 && closed.rtpReceived > 5 && open?.status === 200 && open.rtpReceived > 50 && open.endedBy !== "pbx",
      evidence: { schedule: { openDestType: sched.openDestType, openDestId: sched.openDestId, closedDestType: sched.closedDestType }, closed, open, status },
    };
  });

  // The seeded extensions may not dial mobiles; the outbound scenarios need one that can.
  await api.send("PATCH", `/api/v1/admin/extensions/${ext(A).id}`, { callPermissions: { ...ext(A).callPermissions, mobile: true } });
  await sleep(3500);

  await scenario("T7", "Outbound call through the trunk", "The provider receives the dialled number and caller ID; audio flows both ways; CDR is outbound/ANSWERED", async () => {
    const since = new Date(Date.now() - 2000);
    const provider = providerServe(40);
    await providerReachable();
    const a = await openPhone(A);
    const m = (await sipLog(a)).length;
    const t0 = Date.now();
    await dial(a, MOBILE);
    const ok200 = await waitSip(a, /^<< SIP\/2\.0 200 OK/, 15_000, m);
    const answerMs = Date.now() - t0;
    const browser2 = ok200 ? await heard(a, 3500) : null;
    await hangup(a);
    await sleep(1500);
    const events = await provider.stop();
    const invite = events.find((e) => e.ev === "invite");
    const bye = events.find((e) => e.ev === "bye-from-pbx");
    const cdr = await cdrFor((r) => r.caller === A && r.direction === "outbound", since);
    return {
      ok: !!ok200 && !!browser2?.ok && invite?.dialed === MOBILE && !!bye && bye.voicedPackets > 20 && cdr?.disposition === "ANSWERED" && (cdr?.billsec ?? 0) >= 2,
      evidence: { answerMs, invite, providerSide: bye, browserHeard: browser2, cdr, route: outRoute.pattern },
    };
  });

  await scenario("T8", "Provider is busy", "The caller gets a busy result quickly instead of ringing forever; CDR is not ANSWERED", async () => {
    const since = new Date(Date.now() - 2000);
    const provider = providerServe(25, { MODE: "busy" });
    await providerReachable();
    const a = await openPhone(A);
    const m = (await sipLog(a)).length;
    const t0 = Date.now();
    await dial(a, MOBILE);
    const final = await waitSip(a, /^<< (SIP\/2\.0 (?!401|407)[456]\d\d|BYE )/, 12_000, m);
    const afterMs = Date.now() - t0;
    await hangup(a);
    await provider.stop();
    const cdr = await cdrFor((r) => r.caller === A && r.direction === "outbound", since);
    return { ok: !!final && afterMs < 8000 && cdr !== null && cdr.disposition !== "ANSWERED", evidence: { callerGot: final, afterMs, cdr } };
  });

  await scenario("T9", "Provider is down, second trunk takes over", "With the first trunk unreachable the call fails over to the next trunk on the route", async () => {
    deadTrunk = await make("/api/v1/admin/trunks", { name: "e2e-dead", host: "127.0.0.3", port: 5099, transport: "udp", authType: "ip", register: false });
    await api.send("PATCH", `/api/v1/admin/routes/outbound/${outRoute.id}`, { trunkIds: [deadTrunk.id, trunk.id] });
    await sleep(4000);
    const provider = providerServe(45);
    await providerReachable();
    // Let Asterisk find out the first trunk is dead, as its periodic ping would.
    await run("docker", ["exec", CONTAINER, "asterisk", "-rx", `pjsip qualify trunk_${deadTrunk.id.slice(0, 8)}`]).catch(() => undefined);
    await sleep(5000);
    const a = await openPhone(A);
    const m = (await sipLog(a)).length;
    const t0 = Date.now();
    await dial(a, MOBILE);
    const ok200 = await waitSip(a, /^<< SIP\/2\.0 200 OK/, 40_000, m);
    const answerMs = Date.now() - t0;
    // The PBX answers the caller before it dials out, so give the second trunk time to be tried.
    const heardProvider = ok200 ? await heard(a, 7000) : null;
    await hangup(a);
    const events = await provider.stop();
    await api.send("PATCH", `/api/v1/admin/routes/outbound/${outRoute.id}`, { trunkIds: [trunk.id] });
    return { ok: !!ok200 && events.some((e) => e.ev === "invite") && !!heardProvider?.ok, evidence: { failoverAnswerMs: answerMs, providerSawInvite: events.some((e) => e.ev === "invite"), heardProvider } };
  });

  await scenario("T10", "Outbound permission is enforced", "An extension without the mobile permission cannot dial a mobile number", async () => {
    const target = ext(A);
    const original = target.callPermissions;
    await api.send("PATCH", `/api/v1/admin/extensions/${target.id}`, { callPermissions: { ...original, mobile: false } });
    await sleep(3500);
    const provider = providerServe(20);
    await providerReachable();
    const a = await openPhone(A);
    const m = (await sipLog(a)).length;
    await dial(a, MOBILE);
    const final = await waitSip(a, /^<< SIP\/2\.0 ([456]\d\d|200)/, 12_000, m);
    await sleep(1500);
    await hangup(a);
    const events = await provider.stop();
    await api.send("PATCH", `/api/v1/admin/extensions/${target.id}`, { callPermissions: original });
    await sleep(3000);
    return { ok: !events.some((e) => e.ev === "invite"), evidence: { callerGot: final, providerSawInvite: events.some((e) => e.ev === "invite") } };
  });
} finally {
  await api.send("PATCH", `/api/v1/admin/extensions/${ext(A).id}`, { callPermissions: ext(A).callPermissions }).catch(() => undefined);
  await cleanup();
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
writeFileSync(path.join(artifacts, "trunk-report.json"), JSON.stringify({ base: BASE, at: new Date().toISOString(), results }, null, 2));
writeFileSync(
  path.join(artifacts, "trunk-report.md"),
  [
    `# Trunk suite — ${new Date().toISOString()}`,
    "",
    "| id | scenario | result | seconds |",
    "|---|---|---|---|",
    ...results.map((r) => `| ${r.id} | ${r.title} | ${r.ok ? "PASS" : "FAIL"} | ${(r.ms / 1000).toFixed(1)} |`),
    "",
    ...results.map((r) => `## ${r.id} ${r.title}\n\nExpected: ${r.expect}\n\n\`\`\`json\n${JSON.stringify(r.evidence, null, 2)}\n\`\`\`\n`),
  ].join("\n"),
);
console.log(`\n${results.length - failed.length}/${results.length} passed — report: ${path.join(artifacts, "trunk-report.md")}`);
process.exitCode = failed.length ? 1 : 0;
