import net from "node:net";
import tls from "node:tls";
import { readFile } from "node:fs/promises";
import path from "node:path";

export type SmtpConfig = {
  host: string;
  port?: number | null;
  user?: string | null;
  password?: string | null;
  from?: string | null;
  to: string;
};

export type SmtpAttachment = {
  filename: string;
  contentType?: string;
  /** Absolute path or raw Buffer */
  path?: string;
  buffer?: Buffer;
};

/** One header value on one line: a CR/LF would start a new header (or SMTP command). */
function oneLine(value: string): string {
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

/** RFC 2047 encoded-word for non-ASCII headers (Turkish subjects arrived as mojibake). */
function encodeHeader(value: string): string {
  const v = oneLine(value);
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

/** Text body with CRLF line ends and SMTP dot-stuffing (RFC 5321 §4.5.2). */
function smtpBody(body: string): string {
  return body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
}

/** Minimal SMTP client (AUTH LOGIN; STARTTLS on 25/587, implicit TLS on 465). Supports optional attachments. */
export async function sendSmtpMail(
  cfg: SmtpConfig,
  subject: string,
  body: string,
  attachments: SmtpAttachment[] = [],
): Promise<void> {
  const port = cfg.port || 587;
  const from = oneLine(cfg.from || cfg.user || "monosip@localhost").replace(/[<>]/g, "");
  const useStartTls = port === 587 || port === 25;
  // Port 465 is TLS from the first byte; talking plain SMTP to it just hangs.
  const implicitTls = port === 465;

  // SNI must be a hostname: Node throws when servername is an IP address, which
  // made every TLS send to an SMTP host configured by IP fail.
  const servername = net.isIP(cfg.host) ? undefined : cfg.host;

  const loaded: Array<{ filename: string; contentType: string; data: Buffer }> = [];
  for (const a of attachments) {
    let data = a.buffer;
    if (!data && a.path) data = await readFile(a.path);
    if (!data) continue;
    loaded.push({
      filename: oneLine(a.filename || path.basename(a.path ?? "attach.bin")).replace(/"/g, ""),
      contentType: oneLine(a.contentType ?? "application/octet-stream"),
      data,
    });
  }

  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      void run().catch((e: unknown) => {
        // Close the connection on a failed exchange: otherwise the socket stays
        // open (and keeps the process alive) until the server gives up on it.
        secure.destroy();
        sock.destroy();
        reject(e);
      });
    };
    const sock: net.Socket = implicitTls
      ? tls.connect({ host: cfg.host, port, servername, rejectUnauthorized: false }, onReady)
      : net.connect({ host: cfg.host, port }, onReady);
    sock.setEncoding("utf8");
    sock.on("error", reject);

    let buf = "";
    let secure: net.Socket | tls.TLSSocket = sock;

    function write(line: string) {
      secure.write(line + "\r\n");
    }

    function readCode(): Promise<{ code: number; text: string }> {
      return new Promise((res, rej) => {
        // Cleared once a reply arrives, so a finished send does not hold the
        // event loop open for 20 s per command.
        const timer = setTimeout(() => {
          secure.off("data", onData);
          rej(new Error("SMTP timeout"));
        }, 20_000);
        const onData = (chunk: string) => {
          buf += chunk;
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() as string; // split() always yields at least one element
          for (const line of lines) {
            const m = /^(\d{3})[ -]/.exec(line);
            if (m && !line.startsWith(`${m[1]}-`)) {
              clearTimeout(timer);
              secure.off("data", onData);
              res({ code: Number(m[1]), text: line });
              return;
            }
          }
        };
        secure.on("data", onData);
      });
    }

    async function expect(ok: number | number[]) {
      const allowed = Array.isArray(ok) ? ok : [ok];
      const r = await readCode();
      if (!allowed.includes(r.code)) throw new Error(`SMTP ${r.text}`);
      return r;
    }

    async function run() {
      await expect(220);
      write(`EHLO monosip`);
      await expect(250);

      if (useStartTls) {
        write("STARTTLS");
        await expect(220);
        // Anything read before the handshake was sent in plain text; a MITM could
        // have queued fake replies there for the encrypted session (CVE-2011-0411 class).
        buf = "";
        secure = tls.connect({ socket: sock, servername, rejectUnauthorized: false });
        secure.setEncoding("utf8");
        // A server that stalls mid-handshake must not hang the send forever.
        await new Promise<void>((r, j) => {
          const timer = setTimeout(() => j(new Error("SMTP TLS handshake timeout")), 20_000);
          (secure as tls.TLSSocket).once("secureConnect", () => {
            clearTimeout(timer);
            r();
          });
          secure.once("error", (e) => {
            clearTimeout(timer);
            j(e);
          });
        });
        write(`EHLO monosip`);
        await expect(250);
      }

      if (cfg.user && cfg.password) {
        write("AUTH LOGIN");
        await expect(334);
        write(Buffer.from(cfg.user).toString("base64"));
        await expect(334);
        write(Buffer.from(cfg.password).toString("base64"));
        await expect(235);
      }

      write(`MAIL FROM:<${from}>`);
      await expect(250);
      const rcpts = cfg.to
        .split(/[,;]/)
        .map((s) => oneLine(s).replace(/[<>]/g, ""))
        .filter(Boolean);
      for (const addr of rcpts) {
        write(`RCPT TO:<${addr}>`);
        await expect([250, 251]);
      }
      write("DATA");
      await expect(354);

      const boundary = `monosip_${Date.now().toString(36)}`;
      const headers = [
        `From: ${from}`,
        `To: ${rcpts.join(", ")}`,
        `Subject: ${encodeHeader(subject)}`,
        `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
        "MIME-Version: 1.0",
      ];

      let payload: string;
      if (loaded.length === 0) {
        payload = [
          ...headers,
          "Content-Type: text/plain; charset=utf-8",
          "",
          smtpBody(body),
          ".",
        ].join("\r\n");
      } else {
        const chunks: string[] = [
          ...headers,
          `Content-Type: multipart/mixed; boundary="${boundary}"`,
          "",
          `--${boundary}`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          smtpBody(body),
        ];
        for (const a of loaded) {
          chunks.push(
            `--${boundary}`,
            `Content-Type: ${a.contentType}; name="${a.filename}"`,
            "Content-Transfer-Encoding: base64",
            `Content-Disposition: attachment; filename="${a.filename}"`,
            "",
            a.data.toString("base64").replace(/.{76}/g, (m) => m + "\r\n").trim(),
          );
        }
        chunks.push(`--${boundary}--`, ".");
        payload = chunks.join("\r\n");
      }

      secure.write(payload + "\r\n");
      await expect(250);
      write("QUIT");
      secure.end();
      resolve();
    }
  });
}
