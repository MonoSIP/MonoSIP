import type { FastifyInstance } from "fastify";
import { stat } from "node:fs/promises";
import { requireAdmin } from "../lib/auth.js";
import { consumeLines, followAppends, pickLogFile, readTail } from "../lib/log-tail.js";

/** Logger files, richest first. `console.log` is the foreground log from the all-in-one script. */
const LOG_FILES = process.env.ASTERISK_LOG_FILE
  ? [process.env.ASTERISK_LOG_FILE]
  : ["/var/log/asterisk/full", "/var/log/asterisk/messages", "/var/log/asterisk/console.log"];
const TAIL_LINES = 200;
const TAIL_BYTES = 64 * 1024;

async function resolveLog(): Promise<string | null> {
  const found: Array<{ file: string; size: number; mtimeMs: number }> = [];
  for (const file of LOG_FILES) {
    try {
      const st = await stat(file);
      if (st.isFile()) found.push({ file, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      /* try the next file */
    }
  }
  // `full` is touched empty at boot. Following it hides the foreground console log.
  return pickLogFile(found);
}

/**
 * Live Asterisk log for the reports screen. Admin cookie only.
 * Recent lines first, then each new line as it is appended.
 */
export function asteriskLogRoutes(app: FastifyInstance) {
  app.get("/api/v1/admin/reports/asterisk-log", async (req, reply) => {
    const actor = await requireAdmin(req, reply);
    if (!actor || actor.type !== "admin") return;

    reply.hijack();
    const raw = reply.raw;
    raw.socket?.setNoDelay(true);
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    // Some proxies hold the first small chunk. A comment forces the flush.
    raw.write(`:${" ".repeat(2048)}\n\n`);

    const send = (event: string, data: string) => {
      if (raw.writableEnded) return;
      raw.write(`event: ${event}\ndata: ${data.replace(/\r/g, "")}\n\n`);
    };

    let pending = "";
    let closed = false;
    const push = (chunk: string) => {
      if (closed) return;
      const next = consumeLines(pending, chunk);
      pending = next.pending;
      for (const line of next.lines) send("line", line);
    };

    let stop = () => {};
    let look: ReturnType<typeof setInterval> | undefined;
    const beat = setInterval(() => {
      if (!closed && !raw.writableEnded) raw.write(": ping\n\n");
    }, 15_000);

    const follow = async (file: string): Promise<void> => {
      const tail = await readTail(file, TAIL_LINES, TAIL_BYTES);
      if (closed) return;
      // Rotated away between the pick and the read: wait for a log again
      // instead of leaving the stream open with nothing but pings.
      if (tail == null) return waitForLog();
      send("meta", JSON.stringify({ state: "open" }));
      for (const line of tail.lines) send("line", line);
      stop = followAppends(file, tail.size, push);
    };

    const waitForLog = () => {
      send("meta", JSON.stringify({ state: "missing" }));
      const timer = setInterval(() => {
        void resolveLog().then((found) => {
          // `look !== timer`: an earlier tick already started following; a
          // second follower would leak its file watcher and double every line.
          if (!found || closed || look !== timer) return;
          clearInterval(timer);
          look = undefined;
          // An unreadable log must not become an unhandled rejection (fatal).
          void follow(found).catch(fail);
        });
      }, 1000);
      look = timer;
    };

    const arm = async () => {
      const file = await resolveLog();
      if (closed) return;
      if (!file) return waitForLog();
      await follow(file);
    };

    const done = () => {
      closed = true;
      clearInterval(beat);
      if (look) clearInterval(look);
      stop();
      if (!raw.writableEnded) raw.end();
    };
    const fail = () => {
      if (!closed) send("meta", JSON.stringify({ state: "missing" }));
    };
    req.raw.on("close", done);
    void arm().catch(fail);
  });
}
