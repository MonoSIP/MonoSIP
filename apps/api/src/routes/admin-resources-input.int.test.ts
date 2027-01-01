import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { rmSync } from "node:fs";
import { eq, inArray, like, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  apiKeys,
  blacklist,
  cdr,
  holidays,
  inboundRoutes,
  mohClasses,
  prompts,
  schedules,
  secrets,
} from "../db/schema.js";
import { mohClassDir } from "../lib/moh-audio.js";
import { auth, buildApp, cleanupActors, closeDb, seedActors, type Fixtures } from "../test/helpers.js";

/**
 * Input the admin API must refuse with a message the form can show, storing
 * nothing: values that are not what the field holds, and a second copy of
 * something that can only exist once.
 */

let app: FastifyInstance;
let fx: Fixtures;
let seq = 0;
const uniq = () => `${Date.now().toString(36)}${seq++}`;
const digits = () => `${String(Date.now()).slice(-5)}${seq++}`;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  fx = await seedActors();
});

afterAll(async () => {
  await cleanupActors(fx);
  await app.close();
  await closeDb();
});

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1/admin${url}`, headers: auth(fx.adminToken), payload: payload as never });

function upload(url: string, filename: string, body: Buffer) {
  const boundary = `----monosipinput${uniq()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: audio/mpeg\r\n\r\n`,
  );
  return app.inject({
    method: "POST",
    url: `/api/v1/admin${url}`,
    headers: { ...auth(fx.adminToken), "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([head, body, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
}

describe("schedules", () => {
  const made: string[] = [];
  afterEach(async () => {
    if (made.length) await db.delete(schedules).where(inArray(schedules.id, made));
    made.length = 0;
  });
  const create = async (body: Record<string, unknown>) => {
    const res = await call("POST", "/schedules", body);
    if (res.statusCode === 200) made.push(res.json().id);
    return res;
  };

  it("409 for a second schedule with a name that exists, whatever its case or outer spaces", async () => {
    const name = `Office ${uniq()}`;
    expect((await create({ name })).statusCode).toBe(200);
    for (const twin of [name, name.toUpperCase(), `  ${name.toLowerCase()} `]) {
      const res = await create({ name: twin });
      expect(res.statusCode, twin).toBe(409);
      expect(res.json()).toEqual({ error: "A schedule with this name already exists" });
    }
    expect(await db.select().from(schedules).where(sql`lower(btrim(${schedules.name})) = ${name.toLowerCase()}`)).toHaveLength(1);
  });

  it("409 for renaming a schedule to another one's name; its own name stays savable", async () => {
    const a = `Day ${uniq()}`;
    const b = `Night ${uniq()}`;
    const first = await create({ name: a });
    const second = await create({ name: b });
    const clash = await call("PATCH", `/schedules/${second.json().id}`, { name: a.toUpperCase() });
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toEqual({ error: "A schedule with this name already exists" });
    expect((await db.select().from(schedules).where(eq(schedules.id, second.json().id)))[0].name).toBe(b);
    // The form sends the name back with every save, and may only change its case.
    expect((await call("PATCH", `/schedules/${first.json().id}`, { name: a, overrideMode: "open" })).statusCode).toBe(200);
    expect((await call("PATCH", `/schedules/${first.json().id}`, { name: a.toUpperCase() })).statusCode).toBe(200);
    expect((await call("PATCH", `/schedules/${second.json().id}`, { name: `${b} 2` })).statusCode).toBe(200);
    expect((await call("PATCH", `/schedules/${second.json().id}`, { overrideMode: "closed" })).statusCode).toBe(200);
  });

  it("keeps two schedules an older version stored under one name editable", async () => {
    const name = `Twin ${uniq()}`;
    const rows = await db.insert(schedules).values([{ name }, { name }]).returning();
    made.push(...rows.map((r) => r.id));
    const res = await call("PATCH", `/schedules/${rows[1].id}`, { name, overrideMode: "closed" });
    expect(res.statusCode).toBe(200);
    expect((await db.select().from(schedules).where(eq(schedules.id, rows[1].id)))[0].overrideMode).toBe("closed");
  });

  it("400 for a blank name, a day outside the week and a range without length", async () => {
    const range = { dayOfWeek: 1, startTime: "09:00", endTime: "18:00", status: "open" };
    const bad: Array<Record<string, unknown>> = [
      { name: "" },
      { name: "   " },
      { name: `S ${uniq()}`, ranges: [{ ...range, dayOfWeek: 7 }] },
      { name: `S ${uniq()}`, ranges: [{ ...range, dayOfWeek: -1 }] },
      { name: `S ${uniq()}`, ranges: [{ ...range, endTime: "09:00" }] },
      { name: `S ${uniq()}`, ranges: [{ ...range, endTime: "25:00" }] },
    ];
    for (const body of bad) {
      const res = await create(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().details.issues[0].message).toEqual(expect.any(String));
    }
    // An end before the start is a night shift (22:00-06:00), which the dialplan follows.
    expect((await create({ name: `S ${uniq()}`, ranges: [{ ...range, startTime: "22:00", endTime: "06:00" }] })).statusCode).toBe(200);
  });
});

describe("blacklist", () => {
  it("409 for the same pattern and direction twice, 400 for a pattern that is no number", async () => {
    const pattern = `+90555${digits()}*`;
    const first = await call("POST", "/blacklist", { pattern, direction: "inbound" });
    expect(first.statusCode).toBe(200);
    const twin = await call("POST", "/blacklist", { pattern: ` ${pattern} `, direction: "inbound" });
    expect(twin.statusCode).toBe(409);
    expect(twin.json()).toEqual({ error: "This number is already on the blacklist for this direction" });
    const other = await call("POST", "/blacklist", { pattern, direction: "outbound" });
    expect(other.statusCode).toBe(200);
    for (const junk of ["hello world", "12!!", "***", ""]) {
      expect((await call("POST", "/blacklist", { pattern: junk })).statusCode, junk).toBe(400);
    }
    expect(await db.select().from(blacklist).where(eq(blacklist.pattern, pattern))).toHaveLength(2);
    await db.delete(blacklist).where(eq(blacklist.pattern, pattern));
  });
});

describe("inbound routes", () => {
  const TAKEN = { error: "An inbound route for this number and caller pattern already exists" };
  let did: string;
  afterEach(async () => {
    await db.delete(inboundRoutes).where(like(inboundRoutes.did, `${did}%`));
  });
  const route = (extra: Record<string, unknown> = {}) => ({ did, destType: "hangup", destId: null, ...extra });

  it("409 for a second route with the same number and caller pattern", async () => {
    did = `850${digits()}`;
    const first = await call("POST", "/routes/inbound", route());
    expect(first.statusCode).toBe(200);
    // No pattern and an empty one are the same rule: every caller.
    for (const callerPattern of [undefined, null, ""]) {
      const res = await call("POST", "/routes/inbound", route({ callerPattern }));
      expect(res.statusCode, String(callerPattern)).toBe(409);
      expect(res.json()).toEqual(TAKEN);
    }
    const narrowed = await call("POST", "/routes/inbound", route({ callerPattern: "0532*" }));
    expect(narrowed.statusCode).toBe(200);
    expect((await call("POST", "/routes/inbound", route({ callerPattern: "0532*" }))).statusCode).toBe(409);
    expect(await db.select().from(inboundRoutes).where(eq(inboundRoutes.did, did))).toHaveLength(2);
  });

  it("409 for an edit that lands on another route; an edit that keeps its own number is saved", async () => {
    did = `851${digits()}`;
    const first = await call("POST", "/routes/inbound", route());
    const narrowed = await call("POST", "/routes/inbound", route({ callerPattern: "0532*" }));
    const other = await call("POST", "/routes/inbound", route({ did: `${did}9` }));
    const widen = await call("PATCH", `/routes/inbound/${narrowed.json().id}`, { callerPattern: null });
    expect(widen.statusCode).toBe(409);
    expect(widen.json()).toEqual(TAKEN);
    const moved = await call("PATCH", `/routes/inbound/${other.json().id}`, { did });
    expect(moved.statusCode).toBe(409);
    expect((await db.select().from(inboundRoutes).where(eq(inboundRoutes.id, other.json().id)))[0].did).toBe(`${did}9`);
    // The form sends every field back.
    const same = await call("PATCH", `/routes/inbound/${first.json().id}`, route({ callerPattern: "", priority: 5 }));
    expect(same.statusCode).toBe(200);
    expect(same.json().priority).toBe(5);
    expect((await call("PATCH", `/routes/inbound/${narrowed.json().id}`, { callerPattern: "0533*" })).statusCode).toBe(200);
    expect((await call("PATCH", `/routes/inbound/${narrowed.json().id}`, { priority: 7 })).statusCode).toBe(200);
    const gone = "00000000-0000-4000-8000-000000000000";
    expect((await call("PATCH", `/routes/inbound/${gone}`, { did })).statusCode).toBe(404);
    expect((await call("PATCH", `/routes/inbound/${gone}`, { priority: 1 })).statusCode).toBe(404);
  });

  it("keeps twin routes an older version stored editable", async () => {
    did = `852${digits()}`;
    const rows = await db
      .insert(inboundRoutes)
      .values([
        { did, destType: "hangup" },
        { did, destType: "hangup" },
      ])
      .returning();
    const res = await call("PATCH", `/routes/inbound/${rows[1].id}`, route({ priority: 3 }));
    expect(res.statusCode).toBe(200);
  });

  it("400 for a destination that needs a target and has none, on create and on edit", async () => {
    did = `853${digits()}`;
    const none = await call("POST", "/routes/inbound", route({ destType: "queue" }));
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toContain("needs a target");
    const ok = await call("POST", "/routes/inbound", route());
    const edit = await call("PATCH", `/routes/inbound/${ok.json().id}`, { destType: "extension", destId: "" });
    expect(edit.statusCode).toBe(400);
    expect(edit.json().error).toContain("needs a target");
    expect((await db.select().from(inboundRoutes).where(eq(inboundRoutes.id, ok.json().id)))[0].destType).toBe("hangup");
  });
});

describe("API keys", () => {
  const made: string[] = [];
  afterEach(async () => {
    if (made.length) await db.delete(apiKeys).where(inArray(apiKeys.id, made));
    made.length = 0;
  });
  const create = async (body: Record<string, unknown>) => {
    const res = await call("POST", "/api-keys", body);
    if (res.statusCode === 200) made.push(res.json().id);
    return res;
  };
  const count = async () => (await db.select({ id: apiKeys.id }).from(apiKeys)).length;

  it("400 for an allowed address that is neither an address nor a network", async () => {
    const before = await count();
    for (const entry of ["999.999.1.1", "not-an-ip", "10.0.0.0/99", "10.0.0.1/", "2001:db8::/200", "example.com"]) {
      const res = await create({ name: "K", allowedIps: ["10.0.0.1", entry] });
      expect(res.statusCode, entry).toBe(400);
      expect(res.json().details.issues[0]).toMatchObject({
        path: ["allowedIps", 1],
        message: "Use an IPv4 or IPv6 address, or a network such as 10.0.0.0/8",
      });
    }
    expect(await count()).toBe(before);
  });

  it("400 for a blank or oversized name and a prefix without digits", async () => {
    const before = await count();
    const bad: Array<Record<string, unknown>> = [
      { name: "" },
      { name: "   " },
      { name: "x".repeat(101) },
      { name: "a\nb" },
      { name: "K", prefixes: ["abc!!"] },
      { name: "K", prefixes: ["+"] },
    ];
    for (const body of bad) {
      const res = await create(body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(res.json().error).toBe("Validation failed");
    }
    expect(await count()).toBe(before);
  });

  it("stores addresses, networks and prefixes as typed, without the blank lines", async () => {
    const res = await create({
      name: "Good",
      allowedIps: [" 10.0.0.0/8 ", "", "192.168.1.5", "2001:db8::1", "2001:db8::/32"],
      prefixes: ["+90 532", " 0850", ""],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().allowedIps).toEqual(["10.0.0.0/8", "192.168.1.5", "2001:db8::1", "2001:db8::/32"]);
    expect(res.json().prefixes).toEqual(["+90 532", "0850"]);
  });

  it("applies the same rules to an edit and keeps the key as it was", async () => {
    const key = await create({ name: "Edit me", allowedIps: ["10.0.0.1"], prefixes: ["0850"] });
    const id = key.json().id as string;
    const bad: Array<Record<string, unknown>> = [
      { allowedIps: ["10.0.0.0/99"] },
      { allowedIps: ["not-an-ip"] },
      { prefixes: ["abc!!"] },
      { name: "" },
      { name: "  " },
    ];
    for (const body of bad) {
      expect((await call("PATCH", `/api-keys/${id}`, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, id));
    expect(row).toMatchObject({ name: "Edit me", allowedIps: ["10.0.0.1"], prefixes: ["0850"] });
    const ok = await call("PATCH", `/api-keys/${id}`, { name: "Renamed", allowedIps: ["10.1.0.0/16"] });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ name: "Renamed", allowedIps: ["10.1.0.0/16"] });
  });
});

describe("prompts", () => {
  it("400 for a prompt with a name and nothing to play, or without a name", async () => {
    const name = `silent-${uniq()}`;
    for (const body of [{ name }, { name, ttsText: "   " }, { name, ttsText: "", synthesize: true }]) {
      const res = await call("POST", "/prompts", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json()).toEqual({ error: "A prompt needs text to speak or an audio file" });
    }
    for (const bad of ["", "   ", "x".repeat(101), "a\nb"]) {
      expect((await call("POST", "/prompts", { name: bad, ttsText: "hello" })).statusCode).toBe(400);
    }
    expect(await db.select().from(prompts).where(eq(prompts.name, name))).toHaveLength(0);
    const spoken = await call("POST", "/prompts", { name, ttsText: "Welcome" });
    expect(spoken.statusCode).toBe(200);
    await db.delete(prompts).where(eq(prompts.id, spoken.json().id));
  });
});

describe("audio that cannot be used", () => {
  const JUNK = Buffer.from("this is certainly not a sound file ".repeat(8));
  // With a converter installed it fails on the bytes; without one the format is refused up front.
  const REFUSALS = [
    "This file is not usable audio",
    "This audio format needs ffmpeg in the API image. Upload a WAV file instead.",
    "Unsupported audio format without ffmpeg. Upload WAV, or install ffmpeg in the API image (MP3/OGG/M4A).",
  ];
  const expectRefusal = (res: { statusCode: number; body: string; json: () => { error: string } }) => {
    expect(res.statusCode).toBe(400);
    expect(REFUSALS).toContain(res.json().error);
    // Neither the converter's output nor where the server keeps its files.
    expect(res.body).not.toMatch(/ffmpeg version|Invalid data|moh\/|sounds\/|\/tmp|\/var|\/data/);
  };

  it("answers a hold-music upload with a short message and logs the detail", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const moh = await call("POST", "/moh", { name: `junk-${uniq()}` });
    const id = moh.json().id as string;
    try {
      const res = await upload(`/moh/${id}/upload`, "noise.mp3", JUNK);
      expectRefusal(res);
      expect((await db.select().from(mohClasses).where(eq(mohClasses.id, id)))[0].files).toEqual([]);
      if (res.json().error === REFUSALS[0]) {
        expect(warn).toHaveBeenCalledWith("[audio] upload not stored:", expect.any(Error));
      }
    } finally {
      warn.mockRestore();
      rmSync(mohClassDir(moh.json().name), { recursive: true, force: true });
      await db.delete(mohClasses).where(eq(mohClasses.id, id));
    }
  });

  it("answers prompt uploads the same way", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const name = `junk-${uniq()}`;
    const kept = await call("POST", "/prompts", { name: `kept-${name}`, ttsText: "hello" });
    try {
      expectRefusal(await upload("/prompts/upload", `${name}.mp3`, JUNK));
      expectRefusal(await upload(`/prompts/${kept.json().id}/upload`, "noise.mp3", JUNK));
      expectRefusal(await call("POST", "/prompts", { name, audioBase64: JUNK.toString("base64") }));
      expect(await db.select().from(prompts).where(eq(prompts.name, name))).toHaveLength(0);
      expect((await db.select().from(prompts).where(eq(prompts.id, kept.json().id)))[0].filePath).toBeNull();
    } finally {
      warn.mockRestore();
      await db.delete(prompts).where(eq(prompts.id, kept.json().id));
    }
  });

  it("400 for a hold-music class created with file names that are paths", async () => {
    const name = `files-${uniq()}`;
    for (const file of ["../../etc/passwd", "/etc/passwd", ".hidden.wav", "a\\b.wav", ""]) {
      expect((await call("POST", "/moh", { name, files: [file] })).statusCode, file).toBe(400);
    }
    expect(await db.select().from(mohClasses).where(eq(mohClasses.name, name))).toHaveLength(0);
  });
});

describe("holidays and secrets", () => {
  it("400 for a holiday name that is blank or spans lines, one by one and in a list", async () => {
    const date = "2037-03-03";
    for (const name of ["", "   ", "a\nb", "x".repeat(101)]) {
      expect((await call("POST", "/holidays", { date, name })).statusCode).toBe(400);
      expect((await call("POST", "/holidays/import", { items: [{ date, name: "Fine" }, { date, name }] })).statusCode).toBe(400);
    }
    expect(await db.select().from(holidays).where(eq(holidays.date, date))).toHaveLength(0);
    expect((await call("POST", "/holidays/import", { items: [{ date, name: "Fine" }] })).statusCode).toBe(200);
    await db.delete(holidays).where(eq(holidays.date, date));
  });

  it("400 for a secret without a usable name", async () => {
    const before = (await db.select({ id: secrets.id }).from(secrets)).length;
    for (const name of ["", "  ", "a\nb", "x".repeat(101)]) {
      expect((await call("POST", "/secrets", { name, value: "v" })).statusCode).toBe(400);
    }
    expect(await db.select({ id: secrets.id }).from(secrets)).toHaveLength(before);
  });
});

describe("values already refused: the rules stay in place", () => {
  it("400 for counts and durations out of range", async () => {
    const number = digits().slice(0, 6);
    const bad: Array<[string, Record<string, unknown>]> = [
      ["/queues", { name: "Q", number, maxWait: -5 }],
      ["/queues", { name: "Q", number, maxWait: 9_999_999_999 }],
      ["/queues", { name: "Q", number, wrapup: -1 }],
      ["/queues", { name: "   ", number }],
      ["/ring-groups", { name: "R", number, ringSeconds: -1 }],
      ["/ring-groups", { name: "x".repeat(10_000), number }],
      ["/ring-groups", { name: 5, number }],
      ["/trunks", { name: "T", host: "not a host!!" }],
      ["/routes/outbound", { name: "", pattern: "_X.", trunkIds: [] }],
      ["/routes/outbound", { name: "O", pattern: 5, trunkIds: "x" }],
      ["/webhooks", { url: "nope", events: ["call.ended"] }],
      ["/webhooks", { url: "https://example.com/h", events: [] }],
      ["/devices", { extensionId: fx.extensionId, mac: "zz:zz" }],
    ];
    for (const [url, body] of bad) {
      const res = await call("POST", url, body);
      expect(res.statusCode, `${url} ${JSON.stringify(body).slice(0, 60)}`).toBe(400);
    }
  });

  it("400 for a trunk edited to a host that is not one", async () => {
    const trunk = await call("POST", "/trunks", { name: `T ${uniq()}`, host: "sip.example.com" });
    expect(trunk.statusCode).toBe(200);
    const res = await call("PATCH", `/trunks/${trunk.json().id}`, { host: "bad host/;" });
    expect(res.statusCode).toBe(400);
    expect(res.json().details.issues[0].message).toBe("Use a host name or an IP address");
    await call("DELETE", `/trunks/${trunk.json().id}`);
  });

  it("404, not 500, for a flow id that is not an id", async () => {
    for (const url of ["/flows/abc", "/flows/abc/draft", "/flows/abc/versions"]) {
      expect((await call("GET", url)).statusCode, url).toBe(404);
    }
  });

  it("a flow whose Start leads nowhere cannot be published", async () => {
    const flow = await call("POST", "/flows", { name: `Empty ${uniq()}` });
    const id = flow.json().id as string;
    const message = "The flow does nothing: connect Start to a step";
    expect((await call("POST", `/flows/${id}/validate`)).json()).toEqual({ ok: false, errors: [message] });
    const publish = await call("POST", `/flows/${id}/publish`);
    expect(publish.statusCode).toBe(400);
    expect(publish.json()).toEqual({ errors: [message] });
    await call("DELETE", `/flows/${id}`);
  });
});

describe("call log export", () => {
  const TOTAL = 4000;
  const WINDOW = "from=2033-05-01T00:00:00Z&to=2033-05-02T00:00:00Z";
  afterAll(async () => {
    await db.delete(cdr).where(like(cdr.callId, "exp-%"));
  });

  it("exports every call the filter matches, newest first, each once", async () => {
    // Three calls a second, told apart below the millisecond: what a busy
    // day looks like, and what a batch boundary must not trip over.
    await db.execute(sql`
      insert into cdr (call_id, started_at, direction, caller, callee, disposition)
      select 'exp-' || g,
             timestamptz '2033-05-01T06:00:00Z' + (g / 3) * interval '1 second' + (g % 7) * interval '1 microsecond',
             'inbound', '0532' || g, '100', 'ANSWERED'
      from generate_series(1, ${TOTAL}) g
    `);
    const expected = await db
      .select({ callId: cdr.callId })
      .from(cdr)
      .where(like(cdr.callId, "exp-%"))
      .orderBy(sql`${cdr.startedAt} desc, ${cdr.id} desc`);
    expect(expected).toHaveLength(TOTAL);

    const res = await call("GET", `/cdr/export?${WINDOW}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    const lines = res.body.split("\n");
    expect(lines[0]).toBe("callId,startedAt,direction,caller,callee,disposition,duration,billsec,dnd");
    expect(lines).toHaveLength(TOTAL + 1);
    expect(lines.slice(1).map((l) => l.split(",")[0])).toEqual(expected.map((r) => r.callId));

    // One call more than two batches hold: the last batch is a single row.
    await db.execute(sql`
      insert into cdr (call_id, started_at, direction) values ('exp-last', timestamptz '2033-05-01T01:00:00Z', 'outbound')
    `);
    const more = (await call("GET", `/cdr/export?${WINDOW}`)).body.split("\n");
    expect(more).toHaveLength(TOTAL + 2);
    expect(more[TOTAL + 1].startsWith("exp-last,2033-05-01T01:00:00.000Z,outbound,")).toBe(true);
    expect(new Set(more).size).toBe(more.length);
  });

  it("is a header alone when nothing matches", async () => {
    const res = await call("GET", "/cdr/export?from=2034-01-01T00:00:00Z&to=2034-01-01T00:00:01Z");
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("callId,startedAt,direction,caller,callee,disposition,duration,billsec,dnd\n");
  });
});
