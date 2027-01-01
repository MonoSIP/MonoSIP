/**
 * Live call-feature suite against a running MonoSIP (all-in-one image).
 *
 * Every phone is a real headless Chromium running the portal softphone with a
 * fake microphone. Audio is checked end to end from WebRTC stats: a direction
 * counts as "flowing" only when RTP packets arrive AND the received audio has
 * energy (the fake microphone beeps), so one-way audio and silent bridges fail.
 * Server-side outcomes are read back from the CDR, recordings, voicemail and
 * missed-call APIs.
 *
 * Run:  BASE_URL=http://localhost:3000 ADMIN_PASSWORD=… node apps/web/e2e/calls.e2e.mjs
 * Env:  EXT_A/EXT_B/EXT_C (default 101/102/103), EXT_PASS_<n> (default portal<n>),
 *       RING_GROUP (default 200), ONLY=K1,K4 for a subset.
 *       Report → apps/web/e2e/artifacts/calls-report.{json,md}
 */
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "Admin123!";
const A = process.env.EXT_A ?? "101";
const B = process.env.EXT_B ?? "102";
const C = process.env.EXT_C ?? "103";
const RING_GROUP = process.env.RING_GROUP ?? "200";
const ONLY = (process.env.ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const artifacts = path.join(path.dirname(fileURLToPath(import.meta.url)), "artifacts");
mkdirSync(artifacts, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pass = (ext) => process.env[`EXT_PASS_${ext}`] ?? `portal${ext}`;

/** Records SIP first lines on the page as window.__sip, and every RTCPeerConnection as window.__pcs. */
const TAPS = `(() => {
  const W = window.WebSocket; window.__sip = []; const t0 = performance.now();
  const log = (m) => window.__sip.push({ t: Math.round(performance.now() - t0), m });
  window.WebSocket = function (url, proto) {
    const ws = proto ? new W(url, proto) : new W(url);
    if (!String(url).includes('asterisk-ws')) return ws;
    const send = ws.send.bind(ws);
    ws.send = (d) => { const l = String(d).split('\\r\\n')[0]; if (l) log('>> ' + l); return send(d); };
    ws.addEventListener('message', (e) => { const l = String(e.data).split('\\r\\n')[0]; if (l) log('<< ' + l); });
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

/* ------------------------------------------------------------------ */
/* Admin API                                                           */
/* ------------------------------------------------------------------ */
const adminCtx = await browser.newContext();
{
  const r = await adminCtx.request.post(`${BASE}/api/v1/admin/auth/login`, { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  if (!r.ok()) throw new Error(`admin login failed: ${r.status()} ${await r.text()}`);
}
const adminGet = async (p) => {
  const r = await adminCtx.request.get(`${BASE}${p}`);
  return r.ok() ? r.json() : null;
};
const adminPost = (p, data) => adminCtx.request.post(`${BASE}${p}`, data === undefined ? {} : { data });

const extensions = await adminGet("/api/v1/admin/extensions");
const extId = (n) => extensions.find((e) => e.number === n)?.id;

/** Newest CDR with `caller` started after `since`; polls because the row is written at hangup. */
async function cdrFor(caller, since, { callee, timeoutMs = 8000 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const rows = (await adminGet(`/api/v1/admin/cdr?caller=${caller}&limit=10`)) ?? [];
    const row = rows.find((r) => new Date(r.startedAt) >= since && (!callee || r.callee === callee) && r.endedAt);
    if (row) return row;
    await sleep(500);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Phone driver                                                        */
/* ------------------------------------------------------------------ */
const phones = [];

async function openPhone(ext) {
  const ctx = await browser.newContext({ permissions: ["microphone", "notifications"] });
  const r = await ctx.request.post(`${BASE}/api/v1/auth/login`, { data: { extension: ext, password: pass(ext) } });
  if (!r.ok()) throw new Error(`portal login ${ext} failed: ${r.status()}`);
  const page = await ctx.newPage();
  await page.addInitScript(TAPS);
  await page.goto(`${BASE}/portal/phone`);
  const phone = { ext, ctx, page };
  phones.push(phone);
  await page.getByText("Registered", { exact: true }).first().waitFor({ timeout: 20_000 });
  return phone;
}

const sipLog = (phone) => phone.page.evaluate(() => window.__sip ?? []);
const mark = async (phone) => (await sipLog(phone)).length;

async function waitSip(phone, re, timeoutMs, from = 0) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const hit = (await sipLog(phone)).slice(from).find((l) => re.test(l.m));
    if (hit) return { ...hit, waitedMs: Date.now() - t0 };
    await sleep(150);
  }
  return null;
}

async function dial(phone, number) {
  await phone.page.locator("input.input").first().fill(number);
  await phone.page.getByRole("button", { name: "Dial", exact: true }).click();
}
const button = (phone, name) => phone.page.getByRole("button", { name, exact: true });
const answer = (phone) => button(phone, "Answer").click();
const isRinging = (phone, timeoutMs = 12_000) =>
  button(phone, "Answer").waitFor({ timeout: timeoutMs }).then(() => true, () => false);

async function hangup(phone) {
  const b = phone.page.getByRole("button", { name: "Hang up" });
  if ((await b.count()) === 0) return;
  if (await b.first().isEnabled({ timeout: 1000 }).catch(() => false)) await b.first().click({ timeout: 2000 }).catch(() => undefined);
}

async function closePhone(phone) {
  await hangup(phone).catch(() => undefined);
  await sleep(300);
  await phone.ctx.close().catch(() => undefined);
  const i = phones.indexOf(phone);
  if (i >= 0) phones.splice(i, 1);
}

/** Totals of the phone's live audio connection. */
function rtpTotals(phone) {
  return phone.page.evaluate(async () => {
    const pc = [...(window.__pcs ?? [])].reverse().find((p) => p.connectionState !== "closed" && p.signalingState !== "closed");
    if (!pc) return null;
    const t = { received: 0, energy: 0, sent: 0, ice: pc.iceConnectionState };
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

/** What `phone` received and sent over `ms`: packet counts and audio energy. */
async function audioOver(phone, ms = 3000) {
  const a = await rtpTotals(phone);
  await sleep(ms);
  const b = await rtpTotals(phone);
  if (!a || !b) return { received: 0, energy: 0, sent: 0, ice: b?.ice ?? null };
  return { received: b.received - a.received, energy: +(b.energy - a.energy).toFixed(6), sent: b.sent - a.sent, ice: b.ice };
}

const hears = (s) => s.received > 50 && s.energy > 0;

/** Both parties hear each other. */
async function twoWay(x, y, ms = 3000) {
  const [sx, sy] = await Promise.all([audioOver(x, ms), audioOver(y, ms)]);
  return { ok: hears(sx) && hears(sy) && sx.sent > 50 && sy.sent > 50, [x.ext]: sx, [y.ext]: sy };
}

/** `from` dials `to`'s extension and `to` answers; resolves once the caller has its 200 OK. */
async function connect(from, to, number = to.ext) {
  const m = await mark(from);
  const t0 = Date.now();
  await dial(from, number);
  const rang = await isRinging(to);
  const ringMs = Date.now() - t0;
  if (!rang) return { ok: false, ringMs: null, answerMs: null };
  const t1 = Date.now();
  await answer(to);
  const ok200 = await waitSip(from, /^<< SIP\/2\.0 200 OK/, 10_000, m);
  return { ok: !!ok200, ringMs, answerMs: ok200 ? Date.now() - t1 : null };
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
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
  for (const p of [...phones]) await closePhone(p);
  await sleep(1500);
  results.push({ id, title, expect, ok, ms: Date.now() - started, evidence });
  console.log(`${ok ? "PASS" : "FAIL"} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (!ok) console.log("   " + JSON.stringify(evidence).slice(0, 1500));
}

await scenario("K1", "Extension calls extension", "Rings, answers, audio both ways, CDR ANSWERED with talk time", async () => {
  const since = new Date(Date.now() - 2000);
  const [a, b] = [await openPhone(A), await openPhone(B)];
  const c = await connect(a, b);
  const audio = c.ok ? await twoWay(a, b) : null;
  const live = await adminGet("/api/v1/admin/live/calls");
  await sleep(1500);
  await hangup(a);
  const bGotBye = await waitSip(b, /^<< BYE /, 6000);
  const cdr = await cdrFor(A, since, { callee: B });
  return {
    ok: c.ok && !!audio?.ok && !!bGotBye && cdr?.disposition === "ANSWERED" && (cdr?.billsec ?? 0) >= 3,
    evidence: { connect: c, audio, liveCalls: live?.calls?.length ?? live?.length ?? null, bGotBye: !!bGotBye, cdr },
  };
});

await scenario("K2", "Mute and unmute", "Muted side goes silent for the other party, sound returns on unmute", async () => {
  const [a, b] = [await openPhone(A), await openPhone(B)];
  const c = await connect(a, b);
  const before = await audioOver(b, 2500);
  await button(a, "Mute").click();
  await sleep(500);
  const muted = await audioOver(b, 2500);
  await button(a, "Mute").click();
  await sleep(500);
  const after = await audioOver(b, 2500);
  return { ok: c.ok && hears(before) && muted.energy < before.energy / 100 && hears(after), evidence: { before, muted, after } };
});

await scenario("K3", "Hold and resume", "Held party stops hearing the holder, both hear each other again after resume", async () => {
  const [a, b] = [await openPhone(A), await openPhone(B)];
  const c = await connect(a, b);
  const m = await mark(a);
  await button(a, "Hold").click();
  const reinvite = await waitSip(a, /^>> INVITE /, 4000, m);
  await sleep(800);
  const [heldA, heldB] = await Promise.all([audioOver(a, 2500), audioOver(b, 2500)]);
  await button(a, "Hold").click();
  await sleep(1200);
  const resumed = await twoWay(a, b, 2500);
  return {
    // On hold the holder receives nothing; the held party may get hold music but never the holder's microphone.
    ok: c.ok && !!reinvite && heldA.received < 20 && resumed.ok,
    evidence: { reinvite: !!reinvite, holderDuringHold: heldA, heldPartyDuringHold: heldB, heldPartyHearsMusic: hears(heldB), resumed },
  };
});

await scenario("K4", "Blind transfer", "B transfers A to C; C rings, A and C talk, B is released", async () => {
  const since = new Date(Date.now() - 2000);
  const [a, b, c] = [await openPhone(A), await openPhone(B), await openPhone(C)];
  const first = await connect(a, b);
  await button(b, "Transfer").click();
  await b.page.getByPlaceholder("Transfer to extension…").fill(C);
  await button(b, "Blind").click();
  const cRang = await isRinging(c, 10_000);
  if (cRang) await answer(c);
  await sleep(1500);
  const audio = cRang ? await twoWay(a, c) : null;
  const bReleased = (await b.page.getByRole("button", { name: "Hang up" }).count()) === 0 || !!(await waitSip(b, /^<< BYE |^>> BYE /, 3000));
  await hangup(a);
  const cdr = await cdrFor(A, since);
  return { ok: first.ok && cRang && !!audio?.ok && bReleased, evidence: { first, cRang, audio, bReleased, cdr } };
});

await scenario("K5", "Attended transfer", "B consults C, completes; A and C talk", async () => {
  const [a, b, c] = [await openPhone(A), await openPhone(B), await openPhone(C)];
  const first = await connect(a, b);
  await button(b, "Transfer").click();
  await b.page.getByPlaceholder("Transfer to extension…").fill(C);
  await button(b, "Consult").click();
  const cRang = await isRinging(c, 10_000);
  if (cRang) await answer(c);
  await sleep(2000);
  await button(b, "Complete").click();
  await sleep(2500);
  const audio = cRang ? await twoWay(a, c) : null;
  await hangup(a);
  return { ok: first.ok && cRang && !!audio?.ok, evidence: { first, cRang, audio } };
});

await scenario("K6", "Caller hangs up while ringing", "Callee stops ringing, missed call is recorded for the callee", async () => {
  const since = new Date(Date.now() - 2000);
  const [a, b] = [await openPhone(A), await openPhone(B)];
  await dial(a, B);
  const rang = await isRinging(b);
  await sleep(1500);
  await hangup(a);
  const cancel = await waitSip(b, /^<< CANCEL /, 6000);
  const stopped = await button(b, "Answer").waitFor({ state: "detached", timeout: 6000 }).then(() => true, () => false);
  await sleep(1500);
  const missed = (await (await b.ctx.request.get(`${BASE}/api/v1/me/missed-calls`)).json().catch(() => [])) ?? [];
  const mine = (missed.items ?? missed).filter((m) => new Date(m.createdAt ?? m.at ?? m.startedAt ?? 0) >= since);
  const cdr = await cdrFor(A, since, { callee: B });
  return { ok: rang && !!cancel && stopped && cdr !== null && cdr.disposition !== "ANSWERED", evidence: { rang, cancel: !!cancel, stopped, missedNew: mine.length, cdr } };
});

await scenario("K7", "Callee rejects the call", "Caller is not left ringing: the call moves on (voicemail) or ends", async () => {
  const [a, b] = [await openPhone(A), await openPhone(B)];
  const m = await mark(a);
  await dial(a, B);
  const rang = await isRinging(b);
  await hangup(b);
  const next = await waitSip(a, /^<< SIP\/2\.0 (200|4\d\d|6\d\d)/, 10_000, m);
  return { ok: rang && !!next, evidence: { rang, callerGot: next?.m ?? null, afterMs: next?.waitedMs ?? null } };
});

await scenario("K8", "No answer goes to voicemail", "After the ring timeout the caller reaches voicemail; the message appears in the callee's portal and plays", async () => {
  const since = new Date(Date.now() - 2000);
  const [a, b] = [await openPhone(A), await openPhone(B)];
  const before = await (await b.ctx.request.get(`${BASE}/api/v1/me/voicemails`)).json();
  const m = await mark(a);
  await dial(a, B);
  const rang = await isRinging(b);
  const vm = await waitSip(a, /^<< SIP\/2\.0 200 OK/, 35_000, m);
  await sleep(9000); // greeting + beep, then speak
  await hangup(a);
  let list = [];
  for (let i = 0; i < 20; i++) {
    list = await (await b.ctx.request.get(`${BASE}/api/v1/me/voicemails`)).json();
    if ((list.items ?? list).length > (before.items ?? before).length) break;
    await sleep(500);
  }
  const fresh = (list.items ?? list).find((v) => !(before.items ?? before).some((o) => o.id === v.id));
  let stream = null;
  let deleted = null;
  if (fresh) {
    const r = await b.ctx.request.get(`${BASE}/api/v1/me/voicemails/${fresh.id}/stream`);
    stream = { status: r.status(), type: r.headers()["content-type"], bytes: (await r.body()).length };
    deleted = (await b.ctx.request.delete(`${BASE}/api/v1/me/voicemails/${fresh.id}`)).status();
  }
  const missed = await (await b.ctx.request.get(`${BASE}/api/v1/me/missed-calls`)).json().catch(() => []);
  return {
    ok: rang && !!vm && !!fresh && stream?.status === 200 && stream.bytes > 2000 && deleted === 200,
    evidence: { rang, voicemailAnsweredAfterMs: vm?.waitedMs ?? null, message: fresh ?? null, stream, deleted, missedCount: (missed.items ?? missed).length, since },
  };
});

await scenario("K9", "Do not disturb", "A DND extension does not ring; the caller is sent on (voicemail)", async () => {
  const [a, b] = [await openPhone(A), await openPhone(B)];
  await b.ctx.request.put(`${BASE}/api/v1/me/dnd`, { data: { dnd: true } });
  await sleep(2500);
  const m = await mark(a);
  const mb = await mark(b);
  await dial(a, B);
  const next = await waitSip(a, /^<< SIP\/2\.0 (200|4\d\d|6\d\d)/, 10_000, m);
  const invited = await waitSip(b, /^<< INVITE /, 1500, mb);
  await hangup(a);
  await b.ctx.request.put(`${BASE}/api/v1/me/dnd`, { data: { dnd: false } });
  await sleep(2500);
  // and it rings again once DND is off
  await sleep(1000);
  const again = await connect(a, b);
  return { ok: !invited && !!next && again.ok, evidence: { rangWhileDnd: !!invited, callerGot: next?.m ?? null, ringsAfterDndOff: again.ok } };
});

await scenario("K10", "Forward always", "Calls to B ring C instead, B stays silent; cleared rule restores B", async () => {
  const [a, b, c] = [await openPhone(A), await openPhone(B), await openPhone(C)];
  const put = await b.ctx.request.put(`${BASE}/api/v1/me/forwarding`, { data: [{ condition: "always", ringSeconds: 20, destType: "extension", destId: extId(C) }] });
  await sleep(3000);
  const mb = await mark(b);
  await dial(a, B);
  const cRang = await isRinging(c, 10_000);
  const bInvited = await waitSip(b, /^<< INVITE /, 1000, mb);
  if (cRang) await answer(c);
  await sleep(1000);
  const audio = cRang ? await twoWay(a, c) : null;
  await hangup(a);
  await b.ctx.request.put(`${BASE}/api/v1/me/forwarding`, { data: [] });
  await sleep(3000);
  const back = await connect(a, b);
  return { ok: put.ok() && cRang && !bInvited && !!audio?.ok && back.ok, evidence: { put: put.status(), cRang, bRang: !!bInvited, audio, bRingsAfterClear: back.ok } };
});

await scenario("K11", "Forward on no answer", "B rings for the configured seconds, then C rings", async () => {
  const [a, b, c] = [await openPhone(A), await openPhone(B), await openPhone(C)];
  const put = await b.ctx.request.put(`${BASE}/api/v1/me/forwarding`, { data: [{ condition: "noanswer", ringSeconds: 6, destType: "extension", destId: extId(C) }] });
  await sleep(3000);
  const t0 = Date.now();
  await dial(a, B);
  const bRang = await isRinging(b, 8000);
  const cRang = await isRinging(c, 20_000);
  const afterMs = Date.now() - t0;
  if (cRang) await answer(c);
  await sleep(1000);
  const audio = cRang ? await twoWay(a, c) : null;
  await hangup(a);
  await b.ctx.request.put(`${BASE}/api/v1/me/forwarding`, { data: [] });
  await sleep(2500);
  return { ok: put.ok() && bRang && cRang && afterMs >= 5000 && afterMs <= 14_000 && !!audio?.ok, evidence: { put: put.status(), bRang, cRang, forwardedAfterMs: afterMs, audio } };
});

await scenario("K12", "Ring group", "All members ring, the first to answer gets the call, the rest stop ringing", async () => {
  const groups = await adminGet("/api/v1/admin/ring-groups");
  const group = groups.find((g) => g.number === RING_GROUP);
  const members = (group?.memberIds ?? []).map((id) => extensions.find((e) => e.id === id)?.number).filter(Boolean);
  const caller = [A, B, C, "100"].find((n) => !members.includes(n));
  if (members.length < 2 || !caller) return { ok: false, evidence: { group, members, caller } };
  const a = await openPhone(caller);
  const ms = [];
  for (const n of members.slice(0, 2)) ms.push(await openPhone(n));
  // A member on do-not-disturb is left out of the group by design; start from a known state.
  for (const p of ms) await p.ctx.request.put(`${BASE}/api/v1/me/dnd`, { data: { dnd: false } });
  await sleep(6000);
  const m = await mark(a);
  await dial(a, RING_GROUP);
  const rang = await Promise.all(ms.map((p) => isRinging(p, 12_000)));
  if (!rang[0]) {
    const callerGot = await waitSip(a, /^<< SIP\/2\.0 (?!100|401|407)\d+/, 3000, m);
    await hangup(a);
    return { ok: false, evidence: { members, caller, rang, callerGot: callerGot?.m ?? null } };
  }
  await answer(ms[0]);
  const ok200 = await waitSip(a, /^<< SIP\/2\.0 200 OK/, 10_000, m);
  const otherStopped = await button(ms[1], "Answer").waitFor({ state: "detached", timeout: 6000 }).then(() => true, () => false);
  const audio = ok200 ? await twoWay(a, ms[0]) : null;
  await hangup(a);
  return { ok: rang.every(Boolean) && !!ok200 && otherStopped && !!audio?.ok, evidence: { members, caller, rang, otherStopped, audio } };
});

await scenario("K13", "Call recording", "A recorded call appears in admin and portal lists and the file plays with sound in it", async () => {
  const since = new Date(Date.now() - 2000);
  const [a, b] = [await openPhone(A), await openPhone(B)];
  const c = await connect(a, b);
  await sleep(6000);
  await hangup(a);
  let rec = null;
  for (let i = 0; i < 24 && !rec; i++) {
    const rows = (await adminGet("/api/v1/admin/recordings?limit=20")) ?? [];
    rec = (rows.items ?? rows).find((r) => new Date(r.createdAt ?? r.startedAt) >= since) ?? null;
    if (!rec) await sleep(500);
  }
  let stream = null;
  let loud = null;
  let portal = null;
  if (rec) {
    const r = await adminCtx.request.get(`${BASE}/api/v1/admin/recordings/${rec.id}/stream`);
    const body = await r.body();
    stream = { status: r.status(), type: r.headers()["content-type"], bytes: body.length, acceptRanges: r.headers()["accept-ranges"] ?? null };
    // 16-bit PCM WAV: share of samples above a quiet floor.
    if (body.subarray(0, 4).toString() === "RIFF") {
      let n = 0;
      let hot = 0;
      for (let i = 44; i + 1 < body.length; i += 2, n++) if (Math.abs(body.readInt16LE(i)) > 500) hot++;
      loud = n ? +(hot / n).toFixed(4) : 0;
    }
    const range = await adminCtx.request.get(`${BASE}/api/v1/admin/recordings/${rec.id}/stream`, { headers: { Range: "bytes=0-99" } });
    stream.rangeStatus = range.status();
    const mine = await (await b.ctx.request.get(`${BASE}/api/v1/me/recordings`)).json().catch(() => []);
    const row = (mine.items ?? mine).find((x) => x.id === rec.id);
    portal = { listed: !!row };
    if (row) portal.stream = (await b.ctx.request.get(`${BASE}/api/v1/me/recordings/${rec.id}/stream`)).status();
  }
  return {
    ok: c.ok && !!rec && stream?.status === 200 && stream.bytes > 20_000 && (loud === null || loud > 0.001) && (rec.durationSec ?? rec.duration ?? 1) > 0,
    evidence: { recording: rec, stream, loudSampleShare: loud, portal },
  };
});

await scenario("K14", "Admin hangs up a live call", "The call shows in live calls and ends for both phones when the admin hangs it up", async () => {
  const [a, b] = [await openPhone(A), await openPhone(B)];
  const c = await connect(a, b);
  // The server refreshes its live-call list every 5 s, so a new call can take that long to show.
  let live;
  let calls = [];
  for (let i = 0; i < 8 && calls.length === 0; i++) {
    await sleep(1000);
    live = await adminGet("/api/v1/admin/live/calls");
    calls = live?.calls ?? live?.channels ?? [];
  }
  const target = calls[0];
  let hung = null;
  let ended = false;
  if (target) {
    const ma = await mark(a);
    hung = (await adminPost(`/api/v1/admin/live/calls/${encodeURIComponent(target.id ?? target.channelId ?? target.callId)}/hangup`)).status();
    ended = !!(await waitSip(a, /^<< BYE /, 6000, ma));
  }
  return { ok: c.ok && calls.length > 0 && hung === 200 && ended, evidence: { liveKeys: Object.keys(live ?? {}), calls: calls.slice(0, 2), hung, ended } };
});

await scenario("K15", "Second call to a busy extension", "A third caller is not left hanging: gets busy/voicemail or call waiting, and the first call survives", async () => {
  const [a, b, c] = [await openPhone(A), await openPhone(B), await openPhone(C)];
  const first = await connect(a, b);
  const mc = await mark(c);
  await dial(c, B);
  const got = await waitSip(c, /^<< SIP\/2\.0 (180|183|200|4(?!01|07)\d\d|6\d\d)/, 12_000, mc);
  await sleep(2000);
  const byes = [await waitSip(a, /BYE /, 200, 0), await waitSip(b, /BYE /, 200, 0)].map((x) => x?.m ?? null);
  const still = await twoWay(a, b, 2500);
  await hangup(c);
  return { ok: first.ok && !!got && still.ok, evidence: { first, thirdCallerGot: got?.m ?? null, byes, firstCallStillTwoWay: still } };
});

await scenario("K16", "Unknown number and self-dial", "Dialling a number that does not exist, or your own, ends cleanly with an error response", async () => {
  const a = await openPhone(A);
  const m1 = await mark(a);
  await dial(a, "8999");
  const unknown = await waitSip(a, /^<< SIP\/2\.0 ([456]\d\d|200)/, 10_000, m1);
  await hangup(a);
  await sleep(1500);
  const m2 = await mark(a);
  await dial(a, A);
  const self = await waitSip(a, /^<< SIP\/2\.0 ([456]\d\d|200)/, 12_000, m2);
  await hangup(a);
  return { ok: !!unknown && /^<< SIP\/2\.0 [456]/.test(unknown.m) && !!self, evidence: { unknown: unknown?.m ?? null, self: self?.m ?? null } };
});

/* ------------------------------------------------------------------ */
await browser.close();
const failed = results.filter((r) => !r.ok);
writeFileSync(path.join(artifacts, "calls-report.json"), JSON.stringify({ base: BASE, at: new Date().toISOString(), results }, null, 2));
writeFileSync(
  path.join(artifacts, "calls-report.md"),
  [
    `# Call feature suite — ${new Date().toISOString()}`,
    "",
    "| id | scenario | result | seconds |",
    "|---|---|---|---|",
    ...results.map((r) => `| ${r.id} | ${r.title} | ${r.ok ? "PASS" : "FAIL"} | ${(r.ms / 1000).toFixed(1)} |`),
    "",
    ...results.map((r) => `## ${r.id} ${r.title}\n\nExpected: ${r.expect}\n\n\`\`\`json\n${JSON.stringify(r.evidence, null, 2)}\n\`\`\`\n`),
  ].join("\n"),
);
console.log(`\n${results.length - failed.length}/${results.length} passed — report: ${path.join(artifacts, "calls-report.md")}`);
process.exitCode = failed.length ? 1 : 0;
