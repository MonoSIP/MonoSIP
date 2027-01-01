import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * Generated config must stay inert whatever is stored: names, numbers, codecs,
 * hosts and class names are fed hostile values and the written files are checked.
 */

const BASE = vi.hoisted(() => {
  const base = `${process.env.TMPDIR ?? "/tmp"}/monosip-cw-inert-test`;
  process.env.ASTERISK_CONFIG_DIR = base;
  process.env.RECORDINGS_DIR = `${base}/recordings`;
  process.env.UPLOADS_DIR = `${base}/uploads`;
  process.env.MONOSIP_ASTERISK_CLI_RELOAD = "0";
  process.env.MONOSIP_SIP_GUARD = "0";
  process.env.EXTERNAL_IP = "10.6.6.9";
  return base;
});

const state = vi.hoisted(() => ({
  tables: new Map<unknown, unknown[]>(),
  updateFails: false,
  updates: [] as unknown[],
  externalIp: "203.0.113.10" as string | null,
  widgets: [] as unknown[] | Error,
  sec: { sipIpAllowlist: [] as string[], sipIpDenylist: [] as string[] } as unknown,
  bans: [] as unknown[] | Error,
  dnsResult: {} as Record<string, unknown>,
  dndFails: false,
  ttsFails: false,
  exec: [] as Array<{ file: string; args: string[] }>,
  execImpl: null as null | ((file: string, args: string[]) => { stdout: string } | Error),
}));

vi.mock("../db/client.js", () => {
  const select = () => {
    let rows: unknown[] = [];
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        rows = state.tables.get(t) ?? [];
        return chain;
      },
      where: () => chain,
      limit: () => chain,
      orderBy: () => chain,
      then: (res: (v: unknown[]) => void, rej?: (e: unknown) => void) =>
        (rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows)).then(res, rej),
    };
    return chain;
  };
  const update = () => {
    const chain: Record<string, unknown> = {
      set: (v: unknown) => {
        state.updates.push(v);
        return chain;
      },
      where: () => chain,
      then: (res: (v: unknown) => void, rej?: (e: unknown) => void) =>
        (state.updateFails ? Promise.reject(new Error("db down")) : Promise.resolve([])).then(res, rej),
    };
    return chain;
  };
  return { db: { select, update }, pool: {} };
});

vi.mock("../lib/crypto.js", () => ({
  decrypt: (s: string) => {
    if (s.startsWith("bad")) throw new Error("bad ciphertext");
    return s.replace(/^enc:/, "");
  },
  encrypt: (s: string) => `enc:${s}`,
  deriveSipPassword: () => "derivedRandomSecret",
}));

vi.mock("../lib/external-ip.js", () => ({ resolveExternalIp: async () => state.externalIp }));

vi.mock("../lib/widget-sessions.js", () => ({
  listActiveWidgetSessions: async () => {
    if (state.widgets instanceof Error) throw state.widgets;
    return state.widgets;
  },
}));

vi.mock("../lib/security-settings.js", () => ({
  loadSecuritySettings: async () => {
    if (state.sec instanceof Error) throw state.sec;
    return state.sec;
  },
}));

vi.mock("../lib/ip-bans.js", () => ({
  listActiveIpBans: async () => {
    if (state.bans instanceof Error) throw state.bans;
    return state.bans;
  },
}));

vi.mock("../lib/astdb-dnd.js", () => ({
  seedDndFromDb: async () => {
    if (state.dndFails) throw new Error("ami down");
  },
}));

vi.mock("../lib/queue-announce-tts.js", () => ({
  ensureQueueAnnounceSounds: async () => {
    if (state.ttsFails) throw new Error("tts down");
  },
}));

vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => {
    const r = state.dnsResult[host];
    if (r === undefined || r instanceof Error) throw r ?? new Error("ENOTFOUND");
    return r;
  },
}));

vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void,
  ) => {
    state.exec.push({ file, args });
    const r = state.execImpl ? state.execImpl(file, args) : new Error("no exec");
    if (r instanceof Error) cb(r);
    else cb(null, { stdout: r.stdout, stderr: "" });
  },
}));

import {
  extensions,
  flows,
  mohClasses,
  outboundRoutes,
  queueMembers,
  queues,
  ringGroupMembers,
  ringGroups,
  settings,
  trunks,
  webWidgets,
  inboundRoutes,
  extensionForwarding,
} from "../db/schema.js";
import path from "node:path";
import { confComment, markMohFilesChanged, pjsipConfValue, writeAsteriskConfig } from "./config-writer.js";
import { mohDirName } from "../lib/moh-class.js";

const ROOT = path.join(BASE);
const read = (name: string) => readFileSync(`${BASE}/${name}`, "utf8");

function ext(number: string, extra: Record<string, unknown> = {}) {
  return {
    id: `id-${number}`,
    number,
    name: `Ext ${number}`,
    sipSecretEnc: `enc:pw${number}`,
    recordingMode: "on_demand",
    mobileForwardAllowed: false,
    dnd: false,
    bossSecretaryOf: null,
    voicemailGreeting: null,
    ...extra,
  };
}

function trunk(extra: Record<string, unknown> = {}) {
  return {
    id: "aaaaaaaa-1111-4111-8111-111111111111",
    name: "Provider",
    host: "203.0.113.50",
    port: 5060,
    transport: "udp",
    authType: "userpass",
    username: "acct",
    secretEnc: "enc:secret",
    callerId: null,
    fromDomain: null,
    outboundProxy: null,
    register: true,
    codecs: ["ulaw", "alaw"],
    maxChannels: 10,
    notes: null,
    enabled: true,
    ...extra,
  };
}

function queue(extra: Record<string, unknown> = {}) {
  return {
    id: "q-1",
    name: "Support",
    number: "600",
    strategy: "ringall",
    memberTimeout: 15,
    wrapup: 5,
    maxWait: 300,
    maxCallers: 20,
    announceHoldtime: false,
    announcePosition: false,
    mohId: null,
    timeoutDestType: null,
    timeoutDestId: null,
    fullDestType: null,
    fullDestId: null,
    joinemptyDestType: null,
    joinemptyDestId: null,
    callbackEnabled: false,
    language: null,
    voice: null,
    ...extra,
  };
}

function seed(t: Partial<Record<string, unknown[]>>) {
  state.tables = new Map<unknown, unknown[]>([
    [extensions, t.extensions ?? []],
    [trunks, t.trunks ?? []],
    [queues, t.queues ?? []],
    [queueMembers, t.queueMembers ?? []],
    [ringGroups, t.ringGroups ?? []],
    [ringGroupMembers, t.ringGroupMembers ?? []],
    [inboundRoutes, t.inboundRoutes ?? []],
    [outboundRoutes, t.outboundRoutes ?? []],
    [extensionForwarding, t.extensionForwarding ?? []],
    [mohClasses, t.mohClasses ?? []],
    [flows, t.flows ?? []],
    [settings, t.settings ?? []],
    [webWidgets, t.webWidgets ?? []],
  ]);
}

/** One dialplan exten block (from its first line to the next blank line). */
function block(conf: string, firstLine: string): string {
  const start = conf.indexOf(firstLine);
  expect(start, `missing ${firstLine}`).toBeGreaterThanOrEqual(0);
  const end = conf.indexOf("\n\n", start);
  return conf.slice(start, end === -1 ? undefined : end);
}

beforeEach(() => {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(BASE, { recursive: true });
  state.updateFails = false;
  state.updates = [];
  state.externalIp = "203.0.113.10";
  state.widgets = [];
  state.sec = { sipIpAllowlist: [], sipIpDenylist: [] };
  state.bans = [];
  state.dnsResult = {};
  state.dndFails = false;
  state.ttsFails = false;
  state.exec = [];
  state.execImpl = null;
  process.env.MONOSIP_ASTERISK_CLI_RELOAD = "0";
  seed({});
});

const HOSTILE = [
  "${SHELL(id)}",
  "$[1+1]",
  "x)\nexten => 1,1,System(id)",
  "]\n[evil]\ntype=endpoint",
  "a;b",
  "a,b",
  'q"uo\'te',
  "back\\slash",
  "Destek & Satış - Çağrı/İş",
];

/** Lines Asterisk executes or loads: everything except `;` comment lines. */
const live = (conf: string) => conf.split("\n").filter((l) => !l.startsWith(";"));

/** No section, option or exten line the stored value could have started. */
function expectNoInjectedLine(conf: string) {
  const lines = live(conf).join("\n");
  expect(lines).not.toMatch(/^\[evil/m);
  expect(lines).not.toMatch(/^exten => 1,1/m);
  expect(lines).not.toMatch(/^(set_var=X|a1inj|direct_media=yes)/m);
  expect(lines).not.toMatch(/^type=endpoint\n(?!context=|from_domain=)/m);
}

/** Dialplan and queue files: also nothing Asterisk would evaluate or execute. */
function expectInert(conf: string) {
  expectNoInjectedLine(conf);
  const lines = live(conf).join("\n");
  expect(lines).not.toContain("${SHELL");
  expect(lines).not.toContain("$[1+1]");
  expect(lines).not.toContain("System(");
}

describe("value helpers", () => {
  it("pjsipConfValue drops every control character", () => {
    expect(pjsipConfValue("a\r\nb\u0000c\td\u007fe")).toBe("abcde");
  });

  it("confComment keeps text on one line", () => {
    expect(confComment("a\nexten => 1,1,System(id)\r\u0000b\u2028c")).toBe("a exten => 1,1,System(id) b c");
    expect(confComment(null)).toBe("");
    expect(confComment("Satış & Destek")).toBe("Satış & Destek");
  });
});

describe("free-text names never reach a dialplan argument", () => {
  it("queue, ring group and flow names become comments", async () => {
    const e = ext("101");
    const rows = HOSTILE.map((name, i) => ({ name, n: i }));
    seed({
      extensions: [e],
      queues: rows.map(({ name, n }) => queue({ id: `q-${n}`, number: `60${n}`, name })),
      ringGroups: rows.flatMap(({ name, n }) => [
        { id: `rg-a${n}`, name, number: `70${n}`, strategy: "ringall", ringSeconds: 10, unansweredDestType: null, unansweredDestId: null },
        { id: `rg-l${n}`, name, number: `71${n}`, strategy: "linear", ringSeconds: 10, unansweredDestType: null, unansweredDestId: null },
      ]),
      flows: rows.map(({ name, n }) => ({ id: `f-${n}`, name, extensionNumber: `90${n}` })),
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expectInert(conf);
    for (const { n } of rows) {
      expect(conf).toContain(`exten => 60${n},1,NoOp(Queue 60${n})`);
      expect(conf).toContain(`exten => 70${n},1,NoOp(Ring group 70${n})`);
      expect(conf).toContain(`exten => 71${n},1,NoOp(Ring group 71${n} linear)`);
      expect(conf).toContain(`exten => 90${n},1,NoOp(Flow 90${n})`);
    }
    // The label stays readable for whoever opens the file.
    expect(conf).toContain("; queue 608: Destek & Satış - Çağrı/İş");
    expect(conf).toContain("; ring group 708: Destek & Satış - Çağrı/İş");
    expect(conf).toContain("; flow 908: Destek & Satış - Çağrı/İş");
    expect(conf).toContain("; queue 602: x) exten => 1,1,System(id)");
    expectInert(read("queues_monosip.conf"));
  });

  it("extension and widget caller names stay inside one callerid line", async () => {
    state.widgets = HOSTILE.map((callerName, i) => ({
      sipUser: `wg${i}`,
      password: "pw",
      widgetNumber: "9001",
      maxCallSeconds: 60,
      callerName,
    }));
    seed({ extensions: HOSTILE.map((name, i) => ext(`12${i}`, { name })) });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expectNoInjectedLine(pjsip);
    expect(pjsip).toContain('callerid="x)exten = 1,1,System(id)" <122>');
    expect(pjsip).toContain('callerid="quo\'te" <126>');
    expect(pjsip).toContain('callerid="backslash" <127>');
    expect(pjsip).toContain('callerid="Destek & Satış - Çağrı/İş" <128>');
    expect(pjsip).toContain('callerid="a\\;b" <wg4>');
    for (const l of pjsip.split("\n").filter((x) => x.startsWith("callerid="))) {
      expect(l).toMatch(/^callerid="[^"<>\\]*(\\;[^"<>\\]*)*" <[0-9a-z]+>$/);
    }
  });

  it("route and widget notes are comments on one line", async () => {
    seed({
      inboundRoutes: [{ did: "850\nexten => 1,1,System(id)", destType: "queue", destId: "x\n[evil]", callerPattern: "*\nexten => 1,1,System(id)", priority: 1 }],
      outboundRoutes: [{ name: "Out\nexten => 1,1,System(id)", pattern: "0.\n[evil]", trunkIds: ["t\n1"] }],
      webWidgets: [{ publicKey: "pk\n[evil]", number: "9\nexten => 1,1,System(id)", destType: "queue", destId: "x\n[evil]" }],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expectInert(conf);
    expect(conf).toContain("; inbound 850 exten => 1,1,System(id) -> queue:x [evil] caller=* exten => 1,1,System(id)");
    expect(conf).toContain("; outbound Out exten => 1,1,System(id) pattern=0. [evil] trunks=");
    expect(conf).toContain("; widget pk [evil] DID 9 exten => 1,1,System(id) -> queue:x [evil]");
  });
});

describe("rows with a number that is not a number", () => {
  it("are left out instead of being written into section names and extens", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seed({
      extensions: [ext("101"), ext("10]\n[evil]\ntype=endpoint"), ext("1,1,System(id)")],
      queues: [queue({ id: "q-bad", number: "6,1,System(id)\nexten => 1,1,System(id)" }), queue({ id: "q-ok", number: "600" })],
      ringGroups: [
        { id: "rg-bad", name: "G", number: "${SHELL(id)}", strategy: "ringall", ringSeconds: 10 },
        { id: "rg-ok", name: "G", number: "700", strategy: "ringall", ringSeconds: 10 },
      ],
    });
    await writeAsteriskConfig();
    for (const f of ["extensions_monosip.conf", "pjsip_monosip.conf", "queues_monosip.conf"]) expectInert(read(f));
    expect(read("pjsip_monosip.conf").match(/^type=endpoint$/gm)).toHaveLength(2);
    expect(read("pjsip_monosip.conf")).toContain("[101]\ntype=endpoint");
    expect(read("queues_monosip.conf")).toContain("[600]");
    expect(read("extensions_monosip.conf")).toContain("exten => 700,1,NoOp(Ring group 700)");
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("not a dialable number"))).toHaveLength(4);
    warn.mockRestore();
  });
});

describe("queue options", () => {
  it("clamps numbers, falls back on an unknown strategy and voice", async () => {
    seed({
      queues: [
        queue({
          id: "q-n",
          number: "610",
          strategy: "ringall\n[evil]\ntype=endpoint",
          memberTimeout: -5,
          wrapup: -3,
          maxWait: -1,
          maxCallers: -1,
          voice: "nope\n[evil]",
          announcePosition: true,
        }),
      ],
      queueMembers: [{ queueId: "q-n", extensionId: "id-101", penalty: -4, paused: false }],
      extensions: [ext("101")],
    });
    await writeAsteriskConfig();
    const qc = read("queues_monosip.conf");
    expectInert(qc);
    expect(qc).toContain("strategy=rrmemory");
    expect(qc).toContain("timeout=1\n");
    expect(qc).toContain("wrapuptime=0");
    expect(qc).toContain("maxlen=0");
    expect(qc).toContain("member => PJSIP/101,0");
    const conf = read("extensions_monosip.conf");
    expect(conf).toContain("Queue(610,tT,,,0)");
    for (const l of conf.split("\n").filter((x) => x.includes("CHANNEL(language)="))) {
      expect(l).toMatch(/CHANNEL\(language\)=[a-z_]+\)$/);
    }
  });
});

describe("trunk values", () => {
  it("codecs are limited to known names", async () => {
    seed({
      trunks: [
        trunk({ codecs: ["ulaw\ndirect_media=yes\na1inj=1\n\n[evil]\ntype=endpoint\ncontext=from-internal", " G722 ", "nope", 7, "alaw"] }),
        trunk({ id: "bbbbbbbb-1111-4111-8111-111111111111", codecs: ["]\n[evil]", "x,y"] }),
        trunk({ id: "cccccccc-1111-4111-8111-111111111111", codecs: "ulaw\n[evil]" }),
      ],
    });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expectInert(pjsip);
    expect(pjsip).not.toContain("a1inj");
    expect(block(pjsip, "[trunk_aaaaaaaa]\ntype=endpoint")).toContain("allow=g722,alaw\n");
    expect(block(pjsip, "[trunk_bbbbbbbb]\ntype=endpoint")).toContain("allow=ulaw,alaw\n");
    expect(block(pjsip, "[trunk_cccccccc]\ntype=endpoint")).toContain("allow=ulaw,alaw\n");
  });

  it("host, port, domain and proxy are reduced to address characters", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    state.dnsResult = { "sip.exampleevilx.test": [{ address: "198.51.100.7" }] };
    seed({
      trunks: [
        trunk({
          host: "sip.example\n[evil]\nx.test",
          port: 70000,
          fromDomain: "dom.test\n[evil]\ntype=endpoint",
          outboundProxy: "proxy.test\n[evil]",
          username: "acct\n[evil]",
        }),
        trunk({ id: "bbbbbbbb-1111-4111-8111-111111111111", host: " \n;", name: "Broken" }),
        trunk({ id: "cccccccc-1111-4111-8111-111111111111", host: "203.0.113.60", port: 0, fromDomain: "\n;", outboundProxy: "[2001:db8::9]:5080" }),
      ],
    });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expectNoInjectedLine(pjsip);
    expect(pjsip).toContain("from_domain=dom.test[evil]typeendpoint\n");
    expect(pjsip).toContain("contact=sip:proxy.test[evil]:5060\n");
    expect(pjsip).toContain("server_uri=sip:sip.exampleevilx.test:5060");
    expect(pjsip).toContain("username=acct[evil]");
    expect(pjsip).toContain("match=198.51.100.7");
    expect(pjsip).not.toContain("trunk_bbbbbbbb");
    expect(warn.mock.calls.some((c) => String(c[0]).includes("trunk_bbbbbbbb") && String(c[0]).includes("no usable host"))).toBe(true);
    expect(pjsip).toContain("from_domain=203.0.113.60");
    expect(pjsip).toContain("contact=sip:[2001:db8::9]:5080");
    expect(pjsip).toContain("server_uri=sip:203.0.113.60:5060");
    warn.mockRestore();
  });

  it("an IPv6 host is bracketed in URIs and matched as an address", async () => {
    seed({ trunks: [trunk({ host: "2001:db8::1" })] });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).toContain("contact=sip:[2001:db8::1]:5060");
    expect(pjsip).toContain("server_uri=sip:[2001:db8::1]:5060");
    expect(pjsip).toContain("from_domain=2001:db8::1");
    expect(pjsip).toContain("match=2001:db8::1");
  });

  it("a host that does not resolve gets no identify section", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seed({ trunks: [trunk({ host: "nowhere.invalid" })] });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).toContain("[trunk_aaaaaaaa]\ntype=aor");
    expect(pjsip).not.toContain("type=identify");
    expect(pjsip).toContain("type=registration");
    warn.mockRestore();
  });

  it("the dialled number is filtered before Dial()", async () => {
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expect(conf).toContain(" same => n,Set(NUM=${FILTER(0-9A-Za-z*#+,${EXTEN:15})})");
  });

  it("a caller number from outside is reduced to dial characters before it is used", async () => {
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    const filter = " same => n,Set(CALLERID(num)=${FILTER(0-9A-Za-z+*#,${CALLERID(num)})})";
    for (const context of ["from-trunk", "from-widget"]) {
      const body = conf.slice(conf.indexOf(`[${context}]`)).split("\n[")[0]!;
      // Every hand-over to the call router is preceded by the filter.
      const lines = body.split("\n");
      const stasis = lines.flatMap((l, i) => (l.includes("Stasis(monosip-inbound") ? [i] : []));
      expect(stasis.length).toBeGreaterThan(0);
      for (const i of stasis) expect(lines.slice(0, i).reverse().find((l) => l.startsWith("exten") || l === filter)).toBe(filter);
    }
    expect(conf).toContain("exten => s,1,Set(MONOSIP_TO_DID=${FILTER(0-9+*#,");
  });

  it("the outbound call record names the trunk that carried the call", async () => {
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    // Both the normal and the hangup path report it, so a failover is recorded too.
    expect(conf.split('"direction":"outbound","trunk":"${TRUNK}"')).toHaveLength(3);
  });

  it("numeric comparisons stay valid when the variable is empty", async () => {
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    // A bare `${X} > 0` becomes ` > 0` on an unanswered call: a syntax error Asterisk logs every time.
    expect(conf).not.toMatch(/[&|] \$\{[A-Z_]+\} [<>]=? /);
    expect(conf).toContain('$["${ANSWEREDTIME}" != "" & 0${ANSWEREDTIME} > 0]');
  });
});

describe("SIP ACL entries", () => {
  it("only addresses, networks and host names are written", async () => {
    state.sec = {
      sipIpAllowlist: ["198.51.100.0/24", "10.0.0.1\npermit=0.0.0.0/0", "[evil]"],
      sipIpDenylist: ["203.0.113.9", "1.2.3.4\n[evil]\npermit=0.0.0.0/0", "2001:db8::/32"],
    };
    state.bans = [{ ip: "192.0.2.1\npermit=0.0.0.0/0", source: "manual" }, { ip: "192.0.2.2", source: "manual" }];
    seed({ extensions: [ext("101")] });
    await writeAsteriskConfig();
    const acl = read("acl_monosip.conf");
    expectNoInjectedLine(acl);
    expect(acl).toContain("permit=198.51.100.0/24");
    expect(acl).toContain("deny=203.0.113.9");
    expect(acl).toContain("deny=2001:db8::/32");
    expect(acl).toContain("deny=192.0.2.2");
    expect(acl).not.toContain("permit=0.0.0.0/0");
    expect(acl).not.toContain("1.2.3.4");
    expect(acl.split("\n").filter((l) => l.startsWith("["))).toEqual(["[monosip_sip_acl]"]);
  });
});

describe("widget guests", () => {
  it("skips a guest whose SIP user is not an identifier and filters the number", async () => {
    state.widgets = [
      { sipUser: "wg1]\n[evil", password: "pw", widgetNumber: "9001", maxCallSeconds: 60, callerName: null },
      { sipUser: "wg2", password: "pw", widgetNumber: "90\nset_var=X=1", maxCallSeconds: 60, callerName: null },
    ];
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expectNoInjectedLine(pjsip);
    expect(pjsip).not.toContain("wg1");
    expect(pjsip).toContain("[wg2]\ntype=endpoint");
    expect(pjsip).toContain("set_var=MONOSIP_WIDGET_NUM=90setvarX1\n");
  });
});

describe("hold music classes", () => {
  const mohConf = () => read("musiconhold_monosip.conf");

  it("a class name cannot be evaluated or end a section", async () => {
    const names = ["${SHELL(id)}", "a]\n[evil]\ntype=endpoint", "Jazz; lobby", "Bekleme müziği"];
    seed({
      mohClasses: names.map((name, i) => ({ id: `m-${i}`, name })),
      queues: names.map((_, i) => queue({ id: `q-${i}`, number: `62${i}`, mohId: `m-${i}` })),
      settings: [{ data: { holdMusicClass: "${SHELL(id)}" } }],
      extensions: [ext("101")],
    });
    await writeAsteriskConfig();
    for (const f of ["extensions_monosip.conf", "pjsip_monosip.conf", "queues_monosip.conf", "musiconhold_monosip.conf"]) {
      expectInert(read(f));
    }
    const shell = mohDirName("${SHELL(id)}");
    expect(mohConf()).toContain(`[${shell}]\nmode=files\ndirectory=${ROOT}/moh/${shell}\n`);
    expect(mohConf()).toContain(`[${mohDirName("Jazz; lobby")}]`);
    expect(mohConf()).toContain(`[Bekleme müziği]\nmode=files\ndirectory=${ROOT}/moh/${mohDirName("Bekleme müziği")}\n`);
    expect(read("pjsip_monosip.conf")).toContain(`moh_suggest=${shell}\n`);
    expect(read("queues_monosip.conf")).toContain(`musicclass=${shell}\n`);
    expect(read("queues_monosip.conf")).toContain("musicclass=Bekleme müziği\n");
    const conf = read("extensions_monosip.conf");
    expect(conf).toContain(`StartMusicOnHold(${shell})`);
    expect(conf).toContain(`Set(CHANNEL(musicclass)=${shell})`);
    expect(conf).toContain("StartMusicOnHold(Bekleme müziği)");
  });

  it("names that used to share a directory get one each", async () => {
    seed({ mohClasses: [{ id: "m-1", name: "a2 coll" }, { id: "m-2", name: "a2_coll" }] });
    await writeAsteriskConfig();
    const spaced = mohDirName("a2 coll");
    expect(mohConf()).toContain(`[a2 coll]\nmode=files\ndirectory=${ROOT}/moh/${spaced}\n`);
    expect(mohConf()).toContain(`[a2_coll]\nmode=files\ndirectory=${ROOT}/moh/a2_coll\n`);
    expect(existsSync(`${ROOT}/moh/${spaced}`)).toBe(true);
    expect(existsSync(`${ROOT}/moh/a2_coll`)).toBe(true);
  });

  it("moves the files of an installed class to its own directory", async () => {
    mkdirSync(`${ROOT}/moh/Jazz_lobby`, { recursive: true });
    writeFileSync(`${ROOT}/moh/Jazz_lobby/a.wav`, "x");
    mkdirSync(`${ROOT}/moh/shared_dir`, { recursive: true });
    writeFileSync(`${ROOT}/moh/shared_dir/b.wav`, "x");
    seed({
      mohClasses: [
        { id: "m-1", name: "Jazz lobby" },
        // "shared dir" used to write into the directory the plain-named class owns
        { id: "m-2", name: "shared dir" },
        { id: "m-3", name: "shared_dir" },
      ],
    });
    await writeAsteriskConfig();
    expect(existsSync(`${ROOT}/moh/${mohDirName("Jazz lobby")}/a.wav`)).toBe(true);
    expect(existsSync(`${ROOT}/moh/Jazz_lobby`)).toBe(false);
    expect(existsSync(`${ROOT}/moh/shared_dir/b.wav`)).toBe(true);
    expect(existsSync(`${ROOT}/moh/${mohDirName("shared dir")}/b.wav`)).toBe(false);
  });

  it("leaves [default] to the base musiconhold.conf and writes each section once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seed({
      mohClasses: [
        { id: "m-1", name: "default" },
        { id: "m-2", name: " Default " },
        { id: "m-3", name: "lobby" },
        { id: "m-4", name: " lobby" },
        { id: "m-5", name: ".." },
        { id: "m-6", name: "." },
      ],
      queues: [queue({ id: "q-d", number: "630", mohId: "m-2" })],
    });
    await writeAsteriskConfig();
    expect(mohConf()).not.toMatch(/^\[default\]$/im);
    expect(mohConf().match(/^\[lobby\]$/gm)).toHaveLength(1);
    expect(mohConf()).not.toMatch(/^directory=.*\/\.+$/m);
    expect(existsSync(`${ROOT}/moh/default`)).toBe(true);
    expect(read("queues_monosip.conf")).toContain("musicclass=default\n");
    expect(warn.mock.calls.some((c) => String(c[0]).includes("duplicate"))).toBe(true);
    warn.mockRestore();
  });

  it("reloads hold music when a file is added or removed, not otherwise", async () => {
    process.env.MONOSIP_ASTERISK_CLI_RELOAD = "1";
    state.execImpl = () => ({ stdout: "ok\n" });
    seed({ mohClasses: [{ id: "m-1", name: "lobby" }] });
    const run = async () => {
      state.exec = [];
      await writeAsteriskConfig();
      return String(state.exec.at(-1)?.args.at(-1)).includes("module reload res_musiconhold.so");
    };
    await run();
    expect(await run()).toBe(false);
    writeFileSync(`${ROOT}/moh/lobby/hold.wav`, "abc");
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
    rmSync(`${ROOT}/moh/lobby/hold.wav`);
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
    markMohFilesChanged();
    expect(await run()).toBe(true);
    expect(await run()).toBe(false);
  });
});
