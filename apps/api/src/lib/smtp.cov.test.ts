import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/** Every client connection is redirected to the fake server, whatever port the config names. */
const target = vi.hoisted(() => ({ port: 0, connects: [] as number[] }));

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  const connect = ((opts: net.NetConnectOpts, cb: () => void) => {
    target.connects.push((opts as net.TcpNetConnectOpts).port);
    return actual.connect({ ...(opts as net.TcpNetConnectOpts), host: "127.0.0.1", port: target.port }, cb);
  }) as typeof actual.connect;
  return { ...actual, connect, default: { ...actual.default, connect } };
});

vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();
  const connect = ((opts: tls.ConnectionOptions, cb?: () => void) => {
    if (opts.port !== undefined) {
      target.connects.push(opts.port);
      return actual.connect({ ...opts, host: "127.0.0.1", port: target.port }, cb);
    }
    return actual.connect(opts, cb);
  }) as typeof actual.connect;
  return { ...actual, connect, default: { ...actual.default, connect } };
});

import { sendSmtpMail } from "./smtp.js";

// Throwaway self-signed key/cert generated only for this loopback test server;
// it protects nothing and is not used anywhere else.
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgCnJyaFlK2IJJs7y1
A1zWoNFSYHcyROld04yjyRKoLy6hRANCAATf82oMgvGn8xgLyF/h9WSE+VwCBngi
bIC7vA6XTGnYjCkHohNSF3Uvsl12MlY4xFrHHTBMqVcqvDn3XTnzwGob
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBXjCCAQSgAwIBAgIUJfQYYz6SS72XBqwo+fOYvehvC3gwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyODIyMDIzOFoYDzIxMjYxMjA0
MjIwMjM4WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATf82oMgvGn8xgLyF/h9WSE+VwCBngibIC7vA6XTGnYjCkHohNSF3Uv
sl12MlY4xFrHHTBMqVcqvDn3XTnzwGobozIwMDAdBgNVHQ4EFgQUyBOMXQpUt0e0
TUotoQyihMO5DmswDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiEA
8A80giJMNJnu2j8tITRlW01+32c3flhkgvEnbhFwqQACIBwBeIGZobZspqRE98t0
nV5HFuOE4fEkWpW/hrTsBPgw
-----END CERTIFICATE-----`;

type Mode = {
  /** TLS from the first byte (port 465). */
  implicit?: boolean;
  /** Reply to send for a command verb instead of the default; "silent" sends nothing. */
  replies?: Record<string, string>;
  /** After answering STARTTLS, send plain garbage instead of a TLS handshake. */
  breakTls?: boolean;
  /** After answering STARTTLS, never answer the TLS handshake. */
  stallTls?: boolean;
};

type Session = { commands: string[]; data: string; secureAfterStartTls: boolean; closed: Promise<void> };

let mode: Mode = {};
let sessions: Session[] = [];
let plain: net.Server;
let implicit: tls.Server;

function serve(raw: net.Socket | tls.TLSSocket) {
  let closedResolve!: () => void;
  const s: Session = { commands: [], data: "", secureAfterStartTls: false, closed: new Promise((r) => (closedResolve = r)) };
  sessions.push(s);
  raw.on("close", () => closedResolve());
  raw.on("error", () => {});
  let sock: net.Socket | tls.TLSSocket = raw;
  let buf = "";
  let inData = false;
  const send = (line: string) => sock.write(line + "\r\n");
  const reply = (verb: string, dflt: string) => {
    const r = mode.replies?.[verb] ?? dflt;
    if (r !== "silent") send(r);
  };
  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (inData) {
        if (line === ".") {
          inData = false;
          reply("END", "250 queued");
        } else s.data += line + "\n";
        continue;
      }
      s.commands.push(line);
      const verb = line.split(/[ :]/)[0]!.toUpperCase();
      if (verb === "EHLO") reply("EHLO", "250-hello\r\nnot a reply line\r\n250 OK");
      else if (verb === "STARTTLS") {
        reply("STARTTLS", "220 go ahead");
        if (mode.replies?.STARTTLS) return;
        sock.off("data", onData);
        if (mode.breakTls) {
          // Answer the client's TLS ClientHello with plain text.
          raw.once("data", () => raw.write("this is not tls\r\n"));
          return;
        }
        if (mode.stallTls) return; // swallow the ClientHello, never answer
        const t = new tls.TLSSocket(raw as net.Socket, { isServer: true, key: KEY, cert: CERT });
        t.on("error", () => {});
        s.secureAfterStartTls = true;
        sock = t;
        t.on("data", onData);
        return;
      } else if (verb === "AUTH") reply("AUTH", "334 VXNlcm5hbWU6");
      else if (verb === "MAIL") reply("MAIL", "250 ok");
      else if (verb === "RCPT") reply("RCPT", "251 will forward");
      else if (verb === "DATA") {
        reply("DATA", "354 go");
        inData = true;
      } else if (verb === "QUIT") send("221 bye");
      else if (s.commands.at(-2) === "AUTH LOGIN") reply("USER", "334 UGFzc3dvcmQ6");
      else reply("PASS", "235 ok");
    }
  };
  sock.on("data", onData);
  // Greeting arrives split in two TCP writes so the client has to buffer it.
  const greet = mode.replies?.GREET ?? "220 fake ESMTP";
  if (greet !== "silent") {
    sock.write(greet.slice(0, 3));
    setImmediate(() => sock.write(greet.slice(3) + "\r\n"));
  }
}

beforeAll(async () => {
  plain = net.createServer(serve);
  implicit = tls.createServer({ key: KEY, cert: CERT }, serve);
  await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => implicit.listen(0, "127.0.0.1", r));
});

afterAll(async () => {
  await new Promise((r) => plain.close(r));
  await new Promise((r) => implicit.close(r));
});

const portOf = (srv: net.Server) => (srv.address() as net.AddressInfo).port;

function use(m: Mode) {
  mode = m;
  sessions = [];
  target.connects = [];
  target.port = portOf(m.implicit ? implicit : plain);
}

const tmp: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("sendSmtpMail", () => {
  it("defaults to 587 with STARTTLS, AUTH LOGIN, RFC 2047 subject and dot-stuffed body", async () => {
    use({});
    await sendSmtpMail(
      // An IP host must not be sent as TLS SNI (Node throws on it).
      { host: "127.0.0.1", user: "bob@example.test", password: "pw", to: "a@x.test; <b@x.test>,, " },
      "Günlük özet",
      "line1\n.hidden\nline3",
    );
    expect(target.connects).toEqual([587]);
    const s = sessions[0]!;
    await s.closed;
    expect(s.secureAfterStartTls).toBe(true);
    expect(s.commands).toEqual([
      "EHLO monosip",
      "STARTTLS",
      "EHLO monosip",
      "AUTH LOGIN",
      Buffer.from("bob@example.test").toString("base64"),
      Buffer.from("pw").toString("base64"),
      "MAIL FROM:<bob@example.test>",
      "RCPT TO:<a@x.test>",
      "RCPT TO:<b@x.test>",
      "DATA",
      "QUIT",
    ]);
    expect(s.data).toContain(`Subject: =?UTF-8?B?${Buffer.from("Günlük özet").toString("base64")}?=`);
    expect(s.data).toContain("From: bob@example.test\n");
    expect(s.data).toContain("To: a@x.test, b@x.test\n");
    expect(s.data).toContain("Content-Type: text/plain; charset=utf-8\n");
    expect(s.data).toContain("line1\n..hidden\nline3\n");
  });

  it("uses implicit TLS on 465 and skips AUTH without a password", async () => {
    use({ implicit: true });
    await sendSmtpMail({ host: "mail.example.test", port: 465, user: "u", from: "Ops <ops@x.test>", to: "c@x.test" }, "Plain subject", "hi");
    expect(target.connects).toEqual([465]);
    const s = sessions[0]!;
    await s.closed;
    expect(s.commands).toEqual(["EHLO monosip", "MAIL FROM:<Ops ops@x.test>", "RCPT TO:<c@x.test>", "DATA", "QUIT"]);
    expect(s.data).toContain("Subject: Plain subject\n");
  });

  it("speaks plain SMTP on other ports, falls back to a default sender and sends attachments", async () => {
    use({});
    const dir = mkdtempSync(path.join(tmpdir(), "smtp-cov-"));
    tmp.push(dir);
    const file = path.join(dir, "rec.wav");
    writeFileSync(file, Buffer.alloc(100, 7));
    await sendSmtpMail({ host: "127.0.0.1", port: 2525, to: "d@x.test" }, "Report", "see attached", [
      { filename: 'q"uo\nted.txt', contentType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") },
      { filename: "", path: file },
      { filename: "", buffer: Buffer.from("x") },
      { filename: "nothing.bin" },
    ]);
    expect(target.connects).toEqual([2525]);
    const s = sessions[0]!;
    await s.closed;
    expect(s.commands).not.toContain("STARTTLS");
    expect(s.commands).toContain("MAIL FROM:<monosip@localhost>");
    const m = /boundary="([^"]+)"/.exec(s.data);
    expect(m).not.toBeNull();
    const b = m![1]!;
    expect(s.data).toContain(`--${b}\nContent-Type: text/plain; charset=utf-8\n\nsee attached\n`);
    expect(s.data).toContain('Content-Type: text/csv; name="quo ted.txt"');
    expect(s.data).toContain(Buffer.from("a,b\n1,2\n").toString("base64"));
    expect(s.data).toContain('Content-Type: application/octet-stream; name="rec.wav"');
    // 100 bytes → 136 base64 chars, wrapped at 76.
    const b64 = Buffer.alloc(100, 7).toString("base64");
    expect(s.data).toContain(`${b64.slice(0, 76)}\n${b64.slice(76)}\n`);
    expect(s.data).toContain('filename="attach.bin"');
    expect(s.data).not.toContain("nothing.bin");
    expect(s.data).toContain(`--${b}--\n`);
  });

  it("rejects on an unexpected reply and closes the connection", async () => {
    use({ replies: { RCPT: "550 no such user" } });
    await expect(sendSmtpMail({ host: "127.0.0.1", port: 2525, to: "e@x.test" }, "s", "b")).rejects.toThrow(
      "SMTP 550 no such user",
    );
    await sessions[0]!.closed;
    expect(sessions[0]!.commands).not.toContain("DATA");
  });

  it("rejects when the STARTTLS handshake fails", async () => {
    use({ breakTls: true });
    await expect(sendSmtpMail({ host: "127.0.0.1", port: 25, to: "f@x.test" }, "s", "b")).rejects.toThrow();
    await sessions[0]!.closed;
  });

  it("gives up when the server stalls the STARTTLS handshake", async () => {
    use({ stallTls: true });
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      // Only the handshake timer (armed after STARTTLS was answered) is shortened.
      realSetTimeout(fn, ms === 20_000 && sessions[0]?.commands.includes("STARTTLS") ? 20 : ms)) as typeof setTimeout);
    await expect(sendSmtpMail({ host: "127.0.0.1", port: 587, to: "f@x.test" }, "s", "b")).rejects.toThrow(
      "SMTP TLS handshake timeout",
    );
    await sessions[0]!.closed;
  });

  it("rejects when STARTTLS is refused", async () => {
    use({ replies: { STARTTLS: "454 TLS not available" } });
    await expect(sendSmtpMail({ host: "127.0.0.1", port: 25, to: "f@x.test" }, "s", "b")).rejects.toThrow(
      "SMTP 454 TLS not available",
    );
    await sessions[0]!.closed;
  });

  it("times out when the server never answers, and closes the connection", async () => {
    use({ replies: { GREET: "silent" } });
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, ms === 20_000 ? 5 : ms)) as typeof setTimeout);
    await expect(sendSmtpMail({ host: "127.0.0.1", port: 2525, to: "g@x.test" }, "s", "b")).rejects.toThrow("SMTP timeout");
    await sessions[0]!.closed;
  });

  it("rejects when the server cannot be reached", async () => {
    use({});
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    target.port = portOf(srv);
    await new Promise((r) => srv.close(r));
    await expect(sendSmtpMail({ host: "127.0.0.1", port: 2525, to: "h@x.test" }, "s", "b")).rejects.toThrow(/ECONNREFUSED/);
  });
});
