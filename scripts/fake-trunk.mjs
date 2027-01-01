/**
 * Fake SIP provider for trunk tests (no deps, plain UDP + RTP). Runs next to
 * Asterisk, e.g. inside the all-in-one container, so no real carrier is called.
 *
 *   node fake-trunk.mjs serve <seconds>
 *       Provider side on SIP_PORT (5080): answers what MonoSIP dials out.
 *       MODE=answer|busy|unavail|noanswer, RING_MS=300, HANGUP_MS=0 (provider BYE).
 *   node fake-trunk.mjs call <did> <caller> <holdMs> [dtmfDigits]
 *       Inbound call from the provider to TRUNK_HOST:TRUNK_PORT (127.0.0.1:5070).
 *       CANCEL_AFTER_MS=3000 hangs up while it is still ringing.
 *   node fake-trunk.mjs load <did> <calls> <holdMs> [staggerMs]
 *       That many inbound calls at once from one process; prints per-call setup
 *       time and RTP continuity, then the aggregate.
 *
 * Each SIP event and a final summary (RTP in/out, whether the received audio was
 * more than silence) is printed as one JSON line.
 */
import dgram from "node:dgram";
import crypto from "node:crypto";

const [mode, ...args] = process.argv.slice(2);
const IP = process.env.LOCAL_IP ?? "127.0.0.1";
const SIP_PORT = Number(process.env.SIP_PORT ?? (mode === "serve" ? 5080 : 5084));
const RTP_PORT = Number(process.env.RTP_PORT ?? SIP_PORT + 2);
const TRUNK_HOST = process.env.TRUNK_HOST ?? "127.0.0.1";
const TRUNK_PORT = Number(process.env.TRUNK_PORT ?? 5070);
const MODE = process.env.MODE ?? "answer";
const RING_MS = Number(process.env.RING_MS ?? 300);
const HANGUP_MS = Number(process.env.HANGUP_MS ?? 0);

const out = (o) => console.log(JSON.stringify({ t: Date.now(), ...o }));
const rnd = (n = 8) => crypto.randomBytes(n).toString("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ SIP parsing ------------------------------ */

function parse(buf) {
  const text = buf.toString("utf8");
  const [head, ...rest] = text.split("\r\n\r\n");
  const lines = head.split("\r\n");
  const first = lines.shift();
  const headers = [];
  for (const l of lines) {
    const i = l.indexOf(":");
    if (i > 0) headers.push([l.slice(0, i).trim(), l.slice(i + 1).trim()]);
  }
  const get = (n) => headers.find(([k]) => k.toLowerCase() === n.toLowerCase())?.[1];
  const all = (n) => headers.filter(([k]) => k.toLowerCase() === n.toLowerCase()).map(([, v]) => v);
  const isResponse = first.startsWith("SIP/2.0");
  return {
    first,
    isResponse,
    status: isResponse ? Number(first.split(" ")[1]) : null,
    method: isResponse ? (get("CSeq") ?? "").split(" ")[1] : first.split(" ")[0],
    uri: isResponse ? null : first.split(" ")[1],
    get,
    all,
    body: rest.join("\r\n\r\n"),
  };
}

/**
 * Remote RTP address from an SDP body. The PBX advertises its public address to
 * trunks, which a provider running next to it on loopback cannot reach, so media
 * goes to the signalling address with the advertised port (what a media-latching
 * provider does). RTP_FOLLOW_SDP=1 uses the SDP address as written.
 */
function sdpTarget(sdp) {
  const ip = /^c=IN IP4 (\S+)/m.exec(sdp)?.[1];
  const port = Number(/^m=audio (\d+)/m.exec(sdp)?.[1]);
  if (!ip || !port) return null;
  return { ip: process.env.RTP_FOLLOW_SDP === "1" ? ip : TRUNK_HOST, port, advertised: ip };
}

const sdp = (rtpPort) =>
  [
    "v=0",
    `o=- ${Date.now()} 1 IN IP4 ${IP}`,
    "s=fake-trunk",
    `c=IN IP4 ${IP}`,
    "t=0 0",
    `m=audio ${rtpPort} RTP/AVP 0 101`,
    "a=rtpmap:0 PCMU/8000",
    "a=rtpmap:101 telephone-event/8000",
    "a=fmtp:101 0-16",
    "a=sendrecv",
    "",
  ].join("\r\n");

const userOf = (v) => /sips?:([^@;>]+)@/.exec(v ?? "")?.[1] ?? null;

/* --------------------------------- RTP ---------------------------------- */

/** G.711 µ-law of one 16-bit sample. */
function ulaw(sample) {
  const BIAS = 0x84;
  let s = Math.max(-32635, Math.min(32635, sample));
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  s += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1);
  return ~(sign | (exp << 4) | ((s >> (exp + 3)) & 0x0f)) & 0xff;
}

/** One call's RTP leg: sends a 440 Hz tone, counts what comes back. */
class Media {
  constructor(port) {
    this.port = port;
    this.sock = dgram.createSocket("udp4");
    this.target = null;
    this.sent = 0;
    this.received = 0;
    this.voiced = 0;
    this.timer = null;
    this.seq = 1;
    this.ts = 0;
    this.ssrc = crypto.randomBytes(4).readUInt32BE(0);
    this.dtmfSeen = [];
    this.firstRxAt = null;
    this.lastRxAt = null;
    this.sock.on("message", (m) => {
      if (m.length < 12) return;
      if ((m[1] & 0x7f) === 101) {
        if (m.length >= 16 && m[13] & 0x80 && !this.dtmfSeen.includes(m[12])) this.dtmfSeen.push(m[12]);
        return;
      }
      this.received++;
      this.lastRxAt = Date.now();
      this.firstRxAt ??= this.lastRxAt;
      // µ-law silence is 0xFF/0x7F; anything else in the payload is real audio.
      const payload = m.subarray(12);
      let loud = 0;
      for (const b of payload) if (b !== 0xff && b !== 0x7f && b !== 0xfe && b !== 0x7e) loud++;
      if (loud > payload.length / 4) this.voiced++;
    });
  }

  bind() {
    return new Promise((r) => this.sock.bind(this.port, IP, r));
  }

  header(pt, marker) {
    const h = Buffer.alloc(12);
    h[0] = 0x80;
    h[1] = (marker ? 0x80 : 0) | pt;
    h.writeUInt16BE(this.seq++ & 0xffff, 2);
    h.writeUInt32BE(this.ts >>> 0, 4);
    h.writeUInt32BE(this.ssrc, 8);
    return h;
  }

  start(target) {
    this.target = target;
    if (this.timer) return;
    let phase = 0;
    this.timer = setInterval(() => {
      const payload = Buffer.alloc(160);
      for (let i = 0; i < 160; i++) payload[i] = TONE[phase++ % TONE.length];
      this.sock.send(Buffer.concat([this.header(0, this.sent === 0), payload]), this.target.port, this.target.ip);
      this.sent++;
      this.ts += 160;
    }, 20);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  close() {
    this.stop();
    this.sock.close();
  }

  /** RFC 2833 digits, 160 ms each. */
  async dtmf(digits) {
    const code = (d) => (d === "*" ? 10 : d === "#" ? 11 : Number(d));
    for (const d of digits) {
      const ts = this.ts;
      for (let i = 0; i < 8; i++) {
        const p = Buffer.alloc(4);
        p[0] = code(d);
        p[1] = (i >= 5 ? 0x80 : 0) | 10;
        p.writeUInt16BE(Math.min(160 * (i + 1), 1280), 2);
        const h = this.header(101, i === 0);
        h.writeUInt32BE(ts >>> 0, 4);
        this.sock.send(Buffer.concat([h, p]), this.target.port, this.target.ip);
        await sleep(20);
      }
      await sleep(250);
    }
  }

  summary() {
    // 50 packets a second are due between the first and the last one received.
    const due = this.firstRxAt ? Math.max(1, Math.round((this.lastRxAt - this.firstRxAt) / 20) + 1) : 0;
    return {
      rtpSent: this.sent,
      rtpReceived: this.received,
      rtpLossPct: due ? +Math.max(0, (100 * (due - this.received)) / due).toFixed(2) : null,
      voicedPackets: this.voiced,
      dtmfReceived: this.dtmfSeen,
    };
  }
}

/** One 8 kHz period-aligned stretch of a 440 Hz tone, µ-law. */
const TONE = Buffer.from(Array.from({ length: 800 }, (_, i) => ulaw(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000)))));

let nextRtpPort = RTP_PORT;
async function newMedia() {
  const m = new Media(nextRtpPort);
  nextRtpPort += 2;
  await m.bind();
  return m;
}

/* --------------------------------- SIP ---------------------------------- */

const sip = dgram.createSocket("udp4");
const send = (text, port, host) => sip.send(Buffer.from(text), port, host);

function reply(req, rinfo, code, reason, { toTag, body, contact } = {}) {
  const to = req.get("To");
  const lines = [
    `SIP/2.0 ${code} ${reason}`,
    ...req.all("Via").map((v) => `Via: ${v}`),
    ...req.all("Record-Route").map((v) => `Record-Route: ${v}`),
    `From: ${req.get("From")}`,
    `To: ${toTag && !/;tag=/.test(to) ? `${to};tag=${toTag}` : to}`,
    `Call-ID: ${req.get("Call-ID")}`,
    `CSeq: ${req.get("CSeq")}`,
    ...(contact ? [`Contact: <sip:fake@${IP}:${SIP_PORT}>`] : []),
    "User-Agent: fake-trunk",
    ...(body ? ["Content-Type: application/sdp"] : []),
    `Content-Length: ${body ? Buffer.byteLength(body) : 0}`,
    "",
    body ?? "",
  ];
  send(lines.join("\r\n"), rinfo.port, rinfo.address);
}

/* ------------------------------ serve mode ------------------------------ */

async function serve(seconds) {
  const calls = new Map();
  sip.on("message", (buf, rinfo) => {
    if (buf.length < 8) return; // keep-alive
    const m = parse(buf);
    if (m.isResponse) return;
    const id = m.get("Call-ID");
    if (m.method === "OPTIONS") return reply(m, rinfo, 200, "OK");
    if (m.method === "REGISTER") return reply(m, rinfo, 200, "OK", { toTag: rnd(4) });
    if (m.method === "INVITE") {
      if (calls.has(id)) {
        const c = calls.get(id);
        if (c.answered) reply(m, rinfo, 200, "OK", { toTag: c.tag, body: sdp(c.media.port), contact: true }); // re-INVITE / retransmit
        return;
      }
      const c = { tag: rnd(4), answered: false, rinfo, req: m };
      calls.set(id, c);
      out({
        ev: "invite",
        dialed: userOf(m.uri),
        to: userOf(m.get("To")),
        from: userOf(m.get("From")),
        fromDisplay: /^"?([^"<]*)"?\s*</.exec(m.get("From") ?? "")?.[1]?.trim() ?? null,
        pai: userOf(m.get("P-Asserted-Identity")),
        rpid: userOf(m.get("Remote-Party-ID")),
      });
      reply(m, rinfo, 100, "Trying");
      if (MODE === "busy") return reply(m, rinfo, 486, "Busy Here", { toTag: c.tag });
      if (MODE === "unavail") return reply(m, rinfo, 503, "Service Unavailable", { toTag: c.tag });
      reply(m, rinfo, 180, "Ringing", { toTag: c.tag, contact: true });
      if (MODE === "noanswer") return;
      setTimeout(async () => {
        if (c.cancelled) return;
        c.media = await newMedia();
        c.answered = true;
        c.remote = sdpTarget(m.body);
        reply(m, rinfo, 200, "OK", { toTag: c.tag, body: sdp(c.media.port), contact: true });
        if (c.remote) c.media.start(c.remote);
        out({ ev: "answered", rtpTarget: c.remote });
        if (HANGUP_MS > 0) setTimeout(() => bye(c), HANGUP_MS);
      }, RING_MS);
      return;
    }
    if (m.method === "ACK") return;
    if (m.method === "CANCEL") {
      const c = calls.get(id);
      reply(m, rinfo, 200, "OK");
      if (c && !c.answered) {
        c.cancelled = true;
        reply(c.req, c.rinfo, 487, "Request Terminated", { toTag: c.tag });
        out({ ev: "cancelled" });
      }
      return;
    }
    if (m.method === "BYE") {
      reply(m, rinfo, 200, "OK");
      const c = calls.get(id);
      c?.media?.stop();
      out({ ev: "bye-from-pbx", ...(c?.media?.summary() ?? {}) });
      return;
    }
    reply(m, rinfo, 200, "OK");
  });

  /** Provider-side hangup of an answered call. */
  function bye(c) {
    const m = c.req;
    const target = /<([^>]+)>/.exec(m.get("Contact") ?? "")?.[1] ?? `sip:${c.rinfo.address}:${c.rinfo.port}`;
    send(
      [
        `BYE ${target} SIP/2.0`,
        `Via: SIP/2.0/UDP ${IP}:${SIP_PORT};branch=z9hG4bK${rnd()};rport`,
        "Max-Forwards: 70",
        `From: ${m.get("To")};tag=${c.tag}`,
        `To: ${m.get("From")}`,
        `Call-ID: ${m.get("Call-ID")}`,
        "CSeq: 1 BYE",
        "Content-Length: 0",
        "",
        "",
      ].join("\r\n"),
      c.rinfo.port,
      c.rinfo.address,
    );
    c.media?.stop();
    out({ ev: "bye-from-provider", ...(c.media?.summary() ?? {}) });
  }

  await sleep(seconds * 1000);
  out({ ev: "done", calls: calls.size, answered: [...calls.values()].filter((c) => c.answered).length });
  for (const c of calls.values()) c.media?.close();
}

/* ------------------------------- call mode ------------------------------ */

/** Call-ID → handler for everything the PBX sends about that dialog. */
const dialogs = new Map();

/** One inbound call from the provider side; resolves with its outcome. */
async function placeCall(did, caller, holdMs, dtmf) {
  const media = await newMedia();
  const callId = `${rnd()}@${IP}`;
  const tag = rnd(4);
  let toHeader = `<sip:${did}@${TRUNK_HOST}:${TRUNK_PORT}>`;
  let target = `sip:${did}@${TRUNK_HOST}:${TRUNK_PORT}`;
  let cseq = 1;
  const inviteBranch = `z9hG4bK${rnd()}`;
  // INVITE and its CANCEL share one branch and CSeq number; everything else is a new transaction.
  const req = (method, uri, extra = [], body = "") =>
    [
      `${method} ${uri} SIP/2.0`,
      `Via: SIP/2.0/UDP ${IP}:${SIP_PORT};branch=${method === "INVITE" || method === "CANCEL" ? inviteBranch : `z9hG4bK${rnd()}`};rport`,
      "Max-Forwards: 70",
      `From: "${caller}" <sip:${caller}@${IP}:${SIP_PORT}>;tag=${tag}`,
      `To: ${toHeader}`,
      `Call-ID: ${callId}`,
      `CSeq: ${method === "ACK" || method === "CANCEL" ? 1 : cseq} ${method}`,
      `Contact: <sip:${caller}@${IP}:${SIP_PORT}>`,
      "User-Agent: fake-trunk",
      ...extra,
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body,
    ].join("\r\n");

  const state = { final: null, answeredAt: null, ended: null, ringAt: null, rtpTargets: [] };
  const started = Date.now();
  dialogs.set(callId, (m, rinfo) => {
    if (!m.isResponse) {
      if (m.method === "BYE") {
        reply(m, rinfo, 200, "OK");
        state.ended = "pbx";
        media.stop();
      } else {
        reply(m, rinfo, 200, "OK", m.method === "INVITE" ? { body: sdp(media.port), contact: true } : {});
        // A re-INVITE may move the PBX's media (new port after a bridge): follow it like a real provider.
        const moved = m.method === "INVITE" ? sdpTarget(m.body) : null;
        if (moved) {
          media.start(moved);
          state.rtpTargets.push(`${moved.ip}:${moved.port}`);
        }
      }
      return;
    }
    if (m.method !== "INVITE") return;
    if (m.status >= 180 && m.status < 200 && state.ringAt === null) state.ringAt = Date.now() - started;
    if (m.status >= 200) {
      toHeader = m.get("To");
      const contact = /<([^>]+)>/.exec(m.get("Contact") ?? "")?.[1];
      if (m.status === 200 && contact) target = contact;
      send(req("ACK", m.status === 200 ? target : `sip:${did}@${TRUNK_HOST}:${TRUNK_PORT}`), TRUNK_PORT, TRUNK_HOST);
      if (state.final === null) {
        state.final = m.status;
        if (m.status === 200) {
          state.answeredAt = Date.now() - started;
          const t = sdpTarget(m.body);
          if (t) {
            media.start(t);
            state.rtpTargets.push(`${t.ip}:${t.port}`);
          }
        }
      }
    }
  });

  const invite = req("INVITE", target, ["Content-Type: application/sdp"], sdp(media.port));
  send(invite, TRUNK_PORT, TRUNK_HOST);
  // RFC 3261 timer A: resend the INVITE until anything comes back.
  let gotReply = false;
  const first = dialogs.get(callId);
  dialogs.set(callId, (m, rinfo) => {
    gotReply = true;
    first(m, rinfo);
  });
  const cancelAfter = Number(process.env.CANCEL_AFTER_MS ?? 0);
  for (let wait = 500, t = 0; t < 30_000 && state.final === null; t += 100) {
    await sleep(100);
    if (!gotReply && t >= wait) {
      send(invite, TRUNK_PORT, TRUNK_HOST);
      wait += Math.min(wait, 4000);
    }
    // Caller gives up while it is still ringing.
    if (cancelAfter && t >= cancelAfter && !state.cancelled) {
      state.cancelled = true;
      send(req("CANCEL", `sip:${did}@${TRUNK_HOST}:${TRUNK_PORT}`), TRUNK_PORT, TRUNK_HOST);
    }
  }
  if (state.final === 200) {
    if (dtmf) {
      await sleep(Number(process.env.DTMF_DELAY_MS ?? 2500));
      await media.dtmf(dtmf);
    }
    const until = Date.now() + holdMs;
    while (Date.now() < until && !state.ended) await sleep(100);
    if (!state.ended) {
      cseq = 2;
      send(req("BYE", target), TRUNK_PORT, TRUNK_HOST);
      state.ended = "provider";
      media.stop();
      await sleep(400);
    }
  }
  const result = { did, caller, status: state.final, ringMs: state.ringAt, answerMs: state.answeredAt, endedBy: state.ended, rtpTargets: state.rtpTargets, ...media.summary() };
  media.close();
  dialogs.delete(callId);
  return result;
}

function routeDialogs() {
  sip.on("message", (buf, rinfo) => {
    if (buf.length < 8) return;
    const m = parse(buf);
    const handler = dialogs.get(m.get("Call-ID"));
    if (handler) handler(m, rinfo);
    else if (!m.isResponse) reply(m, rinfo, m.method === "OPTIONS" ? 200 : 481, m.method === "OPTIONS" ? "OK" : "Call/Transaction Does Not Exist");
  });
}

async function call(did, caller, holdMs, dtmf) {
  routeDialogs();
  out({ ev: "result", ...(await placeCall(did, caller, holdMs, dtmf)) });
}

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);

async function load(did, count, holdMs, staggerMs) {
  routeDialogs();
  const started = Date.now();
  const results = await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      await sleep(i * staggerMs);
      return placeCall(did, `90555${String(1000000 + i).slice(1)}`, holdMs, "");
    }),
  );
  const answered = results.filter((r) => r.status === 200);
  const setup = answered.map((r) => r.answerMs).sort((a, b) => a - b);
  const loss = answered.map((r) => r.rtpLossPct ?? 100).sort((a, b) => a - b);
  out({
    ev: "load",
    calls: count,
    answered: answered.length,
    failed: results.filter((r) => r.status !== 200).map((r) => r.status),
    setupMs: { p50: pct(setup, 50), p95: pct(setup, 95), max: setup.at(-1) ?? null },
    rtpLossPct: { p50: pct(loss, 50), p95: pct(loss, 95), max: loss.at(-1) ?? null },
    noAudio: answered.filter((r) => r.rtpReceived < 50).length,
    silentAudio: answered.filter((r) => r.rtpReceived >= 50 && r.voicedPackets === 0).length,
    droppedByPbx: answered.filter((r) => r.endedBy === "pbx").length,
    wallMs: Date.now() - started,
  });
}

/* --------------------------------- main --------------------------------- */

await new Promise((r) => sip.bind(SIP_PORT, IP, r));
if (mode === "serve") await serve(Number(args[0] ?? 60));
else if (mode === "call") await call(args[0], args[1] ?? "905551112233", Number(args[2] ?? 4000), args[3] ?? "");
else if (mode === "load") await load(args[0], Number(args[1] ?? 5), Number(args[2] ?? 10_000), Number(args[3] ?? 100));
else {
  console.error("usage: fake-trunk.mjs serve <seconds> | call <did> <caller> <holdMs> [dtmf] | load <did> <calls> <holdMs> [staggerMs]");
  process.exitCode = 2;
}
sip.close();
