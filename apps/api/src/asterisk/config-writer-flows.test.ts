import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * Generated pjsip / dialplan / queue / MOH config for full call flows:
 * extensions (recording, forwarding, DND, boss–secretary), trunks (auth,
 * registration, identify), ring groups, queues (overflow), widgets, routes.
 * The DB is a table-keyed fake so each test seeds exactly the rows it needs.
 */

const BASE = vi.hoisted(() => {
  const base = `${process.env.TMPDIR ?? "/tmp"}/monosip-cw-flows-test`;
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
import { config } from "../config.js";
import { mohSectionName } from "../lib/moh-class.js";
import {
  dialToken,
  pjsipConfValue,
  reloadAsteriskCli,
  sipFromDomain,
  trunkCallerLines,
  trunkCliNameLines,
  tryReloadAsterisk,
  writeAsteriskConfig,
} from "./config-writer.js";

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

/** Lines of the config files that must never appear: an unescaped ; or a stray newline value. */
function assertNoBareSemicolonIn(line: string) {
  expect(line.replace(/\\;/g, "")).not.toContain(";");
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

describe("pjsipConfValue / dialToken", () => {
  it("escapes ; (the only conf escape) and keeps quotes and backslashes literal", () => {
    expect(pjsipConfValue("ab;cd")).toBe("ab\\;cd");
    expect(pjsipConfValue('p"w\\x')).toBe('p"w\\x');
    expect(pjsipConfValue("plain")).toBe("plain");
    expect(pjsipConfValue(null)).toBe("");
    expect(pjsipConfValue(undefined)).toBe("");
  });

  it("drops line breaks so a value cannot start a new option", () => {
    expect(pjsipConfValue("a\r\nb\nc")).toBe("abc");
  });

  it("keeps only dial characters in dialplan targets", () => {
    expect(dialToken("0532 111-22-33")).toBe("05321112233");
    expect(dialToken("+905321112233")).toBe("+905321112233");
    expect(dialToken("123)\n same => n,System(id)")).toBe("123samenSystemid");
    expect(dialToken(null)).toBe("");
  });

});

describe("trunk identity helpers", () => {
  it("prefers a CLI number for from_user and escapes it", () => {
    expect(trunkCallerLines({ username: " acct;1 ", callerId: null })).toEqual(["from_user=acct\\;1"]);
    expect(trunkCallerLines({ username: "acct", callerId: "Office <02120000000>" })).toEqual([
      "from_user=02120000000",
    ]);
    expect(trunkCallerLines({ username: null, callerId: "Just Name" })).toEqual([]);
  });

  it("sets the provider display name for outbound calls", () => {
    const lines = trunkCliNameLines("trunk_x", "Office HQ <02120000000>");
    expect(lines).toEqual(["exten => trunk_x,1,Set(CALLERID(name)=Office HQ)", " same => n,Return()"]);
    expect(trunkCliNameLines("trunk_x", "02120000000")).toEqual([]);
    expect(trunkCliNameLines("trunk_x", null)).toEqual([]);
  });

  it("falls back to localhost for an invalid From domain", () => {
    expect(sipFromDomain("PBX.Example.com.")).toBe("pbx.example.com");
    expect(sipFromDomain("10.0.0.1")).toBe("10.0.0.1");
    expect(sipFromDomain("20579c14dcc0")).toBe("localhost");
  });
});

describe("pjsip trunks", () => {
  it("escapes ; in every free-text trunk value instead of truncating it", async () => {
    seed({
      trunks: [
        trunk({
          username: "acct;9",
          secretEnc: "enc:pa;ss\"word",
          fromDomain: "sip:voip.example.com",
          callerId: "Office HQ <02120000000>",
        }),
      ],
    });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).toContain('password=pa\\;ss"word');
    expect(pjsip).toContain("username=acct\\;9");
    expect(pjsip).toContain("from_domain=voip.example.com");
    expect(pjsip).toContain("client_uri=sip:acct\\;9@voip.example.com");
    expect(pjsip).toContain("server_uri=sip:203.0.113.50:5060");
    expect(pjsip).toContain("from_user=02120000000");
    // Unsafe SIP user: no contact_user.
    expect(pjsip).not.toContain("contact_user=acct");
    for (const line of pjsip.split("\n").filter((l) => /^(password|username|client_uri)=/.test(l))) {
      assertNoBareSemicolonIn(line);
    }
    const ext = read("extensions_monosip.conf");
    expect(ext).toContain("exten => trunk_aaaaaaaa,1,Set(CALLERID(name)=Office HQ)");
  });

  it("writes registration, identify IPs and transports per trunk", async () => {
    state.dnsResult = {
      "sip.provider.test": [{ address: "198.51.100.7" }, { address: "" }],
      "extra.provider.test": { address: "198.51.100.8" },
    };
    seed({
      trunks: [
        trunk({
          host: "sip.provider.test",
          transport: "tcp",
          outboundProxy: "proxy.provider.test",
          notes: "identify: 192.0.2.1, sip:extra.provider.test:5060 192.0.2.0/24\nother",
        }),
        trunk({
          id: "bbbbbbbb-2222-4222-8222-222222222222",
          host: "203.0.113.60",
          transport: "tls",
          authType: "ip",
          secretEnc: null,
          outboundProxy: "203.0.113.61:5080",
          codecs: [],
          maxChannels: 0,
        }),
      ],
    });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    const a = block(pjsip, "[trunk_aaaaaaaa]\ntype=endpoint");
    expect(a).toContain("transport=transport-tcp");
    expect(a).toContain("outbound_auth=trunk_aaaaaaaa_auth");
    expect(a).toContain("allow=ulaw,alaw");
    expect(pjsip).toContain("contact=sip:proxy.provider.test:5060");
    expect(pjsip).toContain("match=198.51.100.7");
    expect(pjsip).toContain("match=198.51.100.8");
    expect(pjsip).toContain("match=192.0.2.1");
    expect(pjsip).toContain("match=192.0.2.0/24");
    expect(pjsip).toContain("contact_user=acct");
    expect(pjsip).toContain("type=registration");

    const b = block(pjsip, "[trunk_bbbbbbbb]\ntype=endpoint");
    expect(b).toContain("transport=transport-tls");
    expect(b).not.toContain("outbound_auth");
    expect(b).toContain("allow=ulaw,alaw");
    expect(b).toContain("device_state_busy_at=1");
    expect(pjsip).toContain("contact=sip:203.0.113.61:5080");
    expect(pjsip).not.toContain("[trunk_bbbbbbbb_auth]");
  });

  it("adds Verimor's IP pool, warns on missing identify IPs and skips REGISTER without a secret", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seed({
      trunks: [
        trunk({ host: "sip.verimor.com.tr", secretEnc: "bad-cipher" }),
        trunk({ id: "cccccccc-3333-4333-8333-333333333333", host: "nxdomain.test", register: false }),
      ],
    });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).toContain("match=194.49.126.26");
    expect(pjsip).toContain("match=185.159.116.16");
    // Undecryptable secret: no auth object, no REGISTER.
    expect(pjsip).not.toContain("[trunk_aaaaaaaa_auth]");
    expect(warn.mock.calls.some((c) => String(c[0]).includes("outbound REGISTER skipped"))).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("no identify IPs"))).toBe(true);
    expect(pjsip.match(/type=registration/g)).toBeNull();
    warn.mockRestore();
  });
});

describe("pjsip extensions and widget guests", () => {
  it("escapes ; in the display name and keeps the secret intact", async () => {
    seed({ extensions: [ext("101", { name: 'Ali "Boss"; Sales', sipSecretEnc: "enc:a;b" })] });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).toContain('callerid="Ali Boss\\; Sales" <101>');
    expect(pjsip).toContain("password=a\\;b");
  });

  it("re-keys a stale SIP secret, and never falls back to a guessable password", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seed({ extensions: [ext("102", { sipSecretEnc: "bad" })] });
    await writeAsteriskConfig();
    expect(state.updates).toEqual([expect.objectContaining({ sipSecretEnc: "enc:derivedRandomSecret" })]);
    expect(read("pjsip_monosip.conf")).toContain("password=derivedRandomSecret");

    state.updateFails = true;
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).not.toContain("password=changeme");
    expect(pjsip).toContain("password=derivedRandomSecret");
    expect(warn.mock.calls.some((c) => String(c[0]).includes("re-key failed"))).toBe(true);
    warn.mockRestore();
  });

  it("writes widget guest endpoints and skips ones without a password", async () => {
    state.widgets = [
      { sipUser: "wg1", password: "p;w", widgetNumber: "9001", maxCallSeconds: 120, callerName: 'Ay"se; K' },
      { sipUser: "wg2", password: "pw2", widgetNumber: "9001", maxCallSeconds: 60, callerName: null },
      { sipUser: "wg3", password: "", widgetNumber: "9001", maxCallSeconds: 60, callerName: null },
    ];
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).toContain('callerid="Ayse\\; K" <wg1>');
    expect(pjsip).toContain("password=p\\;w");
    expect(pjsip).toContain("callerid=Web <wg2>");
    expect(pjsip).toContain("set_var=MONOSIP_WIDGET_NUM=9001");
    expect(pjsip).not.toContain("[wg3]");
  });

  it("survives widget session and security lookups failing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    state.widgets = new Error("no table");
    state.sec = new Error("sec down");
    await writeAsteriskConfig();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("widget guests skipped"))).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("SIP ACL skipped"))).toBe(true);
    warn.mockRestore();
  });

  it("builds the SIP ACL from the allowlist, denylist and panel bans", async () => {
    state.sec = { sipIpAllowlist: [" 198.51.100.0/24 ", ""], sipIpDenylist: ["192.0.2.9", "127.0.0.1"] };
    state.bans = [
      { ip: "192.0.2.10", source: "login" },
      { ip: "192.0.2.11", source: "sip-guard" },
      { ip: "", source: "login" },
    ];
    seed({ extensions: [ext("103")] });
    await writeAsteriskConfig();
    const acl = read("acl_monosip.conf");
    expect(acl).toContain("[monosip_sip_acl]\ndeny=0.0.0.0/0");
    expect(acl).toContain("permit=198.51.100.0/24");
    expect(acl).toContain("deny=192.0.2.9");
    expect(acl).toContain("deny=192.0.2.10");
    expect(acl).not.toContain("192.0.2.11");
    expect(acl).not.toContain("deny=127.0.0.1");
    expect(read("pjsip_monosip.conf")).toContain("acl=monosip_sip_acl");
  });

  it("writes a deny-only ACL when bans exist without an allowlist, and ignores a ban lookup failure", async () => {
    state.bans = [{ ip: "192.0.2.20", source: "fail2ban" }];
    await writeAsteriskConfig();
    const acl = read("acl_monosip.conf");
    expect(acl).not.toContain("deny=0.0.0.0/0");
    expect(acl).toContain("deny=192.0.2.20");

    state.bans = new Error("bans down");
    await writeAsteriskConfig();
    expect(read("acl_monosip.conf")).not.toContain("[monosip_sip_acl]");
  });

  it("warns which address phones and providers get when they differ, or when EXTERNAL_IP is unset", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    state.externalIp = "203.0.113.10";
    await writeAsteriskConfig();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("phones use EXTERNAL_IP 10.6.6.9"))).toBe(true);
    const pjsip = read("pjsip_monosip.conf");
    expect(block(pjsip, "[transport-trunk]")).toContain("external_signaling_address=203.0.113.10");
    expect(block(pjsip, "[transport-udp]")).toContain("external_signaling_address=10.6.6.9");

    const saved = config.externalIp;
    (config as { externalIp: string }).externalIp = "";
    try {
      await writeAsteriskConfig();
      expect(warn.mock.calls.some((c) => String(c[0]).includes("EXTERNAL_IP unset"))).toBe(true);
      expect(block(read("pjsip_monosip.conf"), "[transport-udp]")).toContain(
        "external_signaling_address=203.0.113.10",
      );
      // No public address at all: phones keep their own Contact.
      state.externalIp = null;
      seed({ extensions: [ext("104")] });
      await writeAsteriskConfig();
      const p2 = read("pjsip_monosip.conf");
      expect(block(p2, "[transport-trunk]")).not.toContain("external_signaling_address");
      expect(p2).toContain("rewrite_contact=no");
    } finally {
      (config as { externalIp: string }).externalIp = saved as string;
    }
    warn.mockRestore();
  });
});

describe("extension dialplan flows", () => {
  it("secretary dialling the boss reaches the boss; everybody else rings the secretary", async () => {
    const boss = ext("201");
    seed({ extensions: [boss, ext("202", { bossSecretaryOf: boss.id })] });
    await writeAsteriskConfig();
    const b = block(read("extensions_monosip.conf"), "exten => 201,1,NoOp(Dial 201)");
    expect(b).toContain("Set(MONOSIP_DIALTGT=PJSIP/202&PJSIP/202w)");
    expect(b).toContain(
      'ExecIf($["${CALLERID(num)}" = "202"]?Set(MONOSIP_DIALTGT=PJSIP/201&PJSIP/201w))',
    );
    expect(b).toContain("Dial(${MONOSIP_DIALTGT},20,tT)");
  });

  it("always-forward to an extension uuid dials that extension with its ring time", async () => {
    const a = ext("211");
    const target = ext("212");
    seed({
      extensions: [a, target],
      extensionForwarding: [
        { extensionId: a.id, condition: "always", ringSeconds: 33, destType: "extension", destId: target.id },
      ],
      settings: [{ data: { kvkkAnnouncementEnabled: false } }],
    });
    await writeAsteriskConfig();
    const b = block(read("extensions_monosip.conf"), "exten => 211,1,NoOp(Dial 211)");
    expect(b).toContain("n(dodial),Dial(PJSIP/212&PJSIP/212w,33,tT)");
  });

  it("always-forward to mobile goes out via Stasis only when allowed, sanitised", async () => {
    const allowed = ext("221", { mobileForwardAllowed: true, recordingMode: "always" });
    const denied = ext("222");
    seed({
      extensions: [allowed, denied],
      extensionForwarding: [
        {
          extensionId: allowed.id,
          condition: "always",
          ringSeconds: 20,
          destType: "external",
          destId: "0532 111 22 33",
        },
        { extensionId: denied.id, condition: "always", ringSeconds: 20, destType: "external", destId: "0532" },
      ],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    const a = block(conf, "exten => 221,1,NoOp(Dial 221)");
    expect(a).toContain("Stasis(monosip-outbound,05321112233)");
    expect(a).toContain("MixMonitor(");
    expect(a).not.toContain("Dial(");
    const d = block(conf, "exten => 222,1,NoOp(Dial 222)");
    expect(d).toContain("Dial(PJSIP/222&PJSIP/222w,20,tT)");
    expect(d).not.toContain("Stasis(monosip-outbound");
  });

  it("portal-supplied forwarding targets cannot inject dialplan", async () => {
    const e = ext("231", { mobileForwardAllowed: true });
    const evil = "123)\nexten => 999,1,System(touch /tmp/pwn)";
    seed({
      extensions: [e],
      extensionForwarding: [
        { extensionId: e.id, condition: "always", ringSeconds: 20, destType: "extension", destId: evil },
        { extensionId: e.id, condition: "busy", ringSeconds: 20, destType: "external", destId: evil },
        { extensionId: e.id, condition: "noanswer", ringSeconds: 20, destType: "extension", destId: evil },
        { extensionId: e.id, condition: "chanunavail", ringSeconds: 20, destType: "queue", destId: evil },
      ],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expect(conf).not.toContain("System(touch");
    expect(conf).not.toMatch(/^exten => 999,/m);
    expect(conf).toContain("Stasis(monosip-outbound,123exten9991Systemtouchtmppwn)");
    // An unknown queue no longer becomes Goto(<free text>); it hangs up as missed.
    const ch = block(conf, "exten => s-CHANUNAVAIL-231,1");
    expect(ch).toContain("Hangup()");
    expect(ch).not.toContain("Goto(");
  });

  it("an always-forward that sanitises to nothing rings the extension itself", async () => {
    const e = ext("232", { mobileForwardAllowed: true });
    seed({
      extensions: [e],
      extensionForwarding: [
        { extensionId: e.id, condition: "always", ringSeconds: 20, destType: "external", destId: "---" },
      ],
    });
    await writeAsteriskConfig();
    expect(block(read("extensions_monosip.conf"), "exten => 232,1,NoOp(Dial 232)")).toContain(
      "Dial(PJSIP/232&PJSIP/232w,20,tT)",
    );
  });

  it("per-status forwarding: extension, voicemail, mobile, queue and hangup", async () => {
    const e = ext("241", { mobileForwardAllowed: true });
    const target = ext("242");
    seed({
      extensions: [e, target],
      queues: [queue({ id: "q-41", number: "641" })],
      extensionForwarding: [
        { extensionId: e.id, condition: "noanswer", ringSeconds: 30, destType: "extension", destId: "242" },
        { extensionId: e.id, condition: "busy", ringSeconds: 20, destType: "external", destId: "05320000000" },
        { extensionId: e.id, condition: "chanunavail", ringSeconds: 20, destType: "queue", destId: "q-41" },
        { extensionId: target.id, condition: "busy", ringSeconds: 20, destType: "hangup", destId: null },
        { extensionId: target.id, condition: "noanswer", ringSeconds: 20, destType: "hangup", destId: null },
      ],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expect(block(conf, "exten => 241,1,NoOp(Dial 241)")).toContain(",30,tT)");
    expect(block(conf, "exten => s-NOANSWER-241,1")).toContain("Goto(242,1)");
    expect(block(conf, "exten => s-BUSY-241,1")).toContain("Stasis(monosip-outbound,05320000000)");
    expect(conf).toContain("exten => s-CHANUNAVAIL-241,1,Goto(641,1)");
    // No row → voicemail; no-answer files a missed call first.
    const vm = block(conf, "exten => s-CHANUNAVAIL-242,1");
    expect(vm).toContain("Goto(*242,1)");
    expect(vm).not.toContain("missed");
    expect(block(conf, "exten => s-NOANSWER-242,1")).toContain("/api/v1/internal/missed");
    expect(block(conf, "exten => s-BUSY-242,1")).toContain("Hangup()");
  });

  it("CONGESTION from the phone follows the unavailable forwarding instead of a missing exten", async () => {
    seed({ extensions: [ext("251")] });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expect(conf).toContain("Goto(s-${DIALSTATUS}-251,1)");
    expect(conf).toContain("exten => s-CONGESTION-251,1,Goto(s-CHANUNAVAIL-251,1)");
  });

  it("records internal calls when either side records", async () => {
    seed({
      extensions: [ext("261", { recordingMode: "always" }), ext("262"), ext("26x", { recordingMode: "external" })],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expect(block(conf, "exten => 261,1,NoOp(Dial 261)")).toContain("MixMonitor(");
    const callee = block(conf, "exten => 262,1,NoOp(Dial 262)");
    expect(callee).toContain('GotoIf($["${CALLERID(num)}" = "261"]?rec)');
    expect(callee).not.toContain('"26x"');
  });

  it("dials flow extension numbers into Stasis, escaping the flow name", async () => {
    seed({
      flows: [
        { id: "f-1", name: "Main; IVR", extensionNumber: "500" },
        { id: "f-2", name: "No number", extensionNumber: null },
        { id: "f-3", name: "Bad", extensionNumber: "5x" },
      ],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expect(conf).toContain("; flow 500: Main; IVR\nexten => 500,1,NoOp(Flow 500)");
    expect(conf).toContain("Stasis(monosip-flow,f-1)");
    expect(conf).not.toContain("monosip-flow,f-2");
    expect(conf).not.toContain("monosip-flow,f-3");
  });

  it("plays the configured KVKK prompt or a beep", async () => {
    seed({ extensions: [ext("271")], settings: [{ data: { kvkkPromptId: "0b6f3a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b" } }] });
    await writeAsteriskConfig();
    expect(read("extensions_monosip.conf")).toContain(
      "Playback(monosip/0b6f3a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b)",
    );
    seed({ extensions: [ext("271")], settings: [{ data: { kvkkPromptId: null } }] });
    await writeAsteriskConfig();
    expect(block(read("extensions_monosip.conf"), "exten => 271,1,NoOp(Dial 271)")).toContain(
      "Playback(beep)",
    );
  });

  it("uses defaults when the settings row does not parse", async () => {
    seed({ extensions: [ext("272")], settings: [{ data: { kvkkAnnouncementEnabled: "nope" } }] });
    await writeAsteriskConfig();
    expect(block(read("extensions_monosip.conf"), "exten => 272,1,NoOp(Dial 272)")).toContain(
      "Set(__KVKK_DONE=1)",
    );
  });

  it("plays a recorded voicemail greeting before the beep", async () => {
    seed({ extensions: [ext("281", { voicemailGreeting: "hello" })] });
    await writeAsteriskConfig();
    expect(block(read("extensions_monosip.conf"), "exten => *281,1")).toContain("Playback(monosip/");
  });
});

describe("ring groups", () => {
  const m = (rg: string, e: string, sortOrder: number) => ({ ringGroupId: rg, extensionId: e, sortOrder });

  it("rings linear members in order, skips DND members, then the unanswered destination", async () => {
    seed({
      extensions: [ext("301"), ext("302", { dnd: true }), ext("303")],
      ringGroups: [
        {
          id: "rg-1",
          name: "Sales; floor",
          number: "720",
          strategy: "linear",
          ringSeconds: 10,
          unansweredDestType: "voicemail",
          unansweredDestId: "id-301",
        },
      ],
      ringGroupMembers: [m("rg-1", "id-303", 2), m("rg-1", "id-301", 0), m("rg-1", "id-302", 1)],
    });
    await writeAsteriskConfig();
    const b = block(read("extensions_monosip.conf"), "exten => 720,1");
    expect(b).toContain("NoOp(Ring group 720 linear)");
    expect(read("extensions_monosip.conf")).toContain("; ring group 720: Sales; floor\nexten => 720,1");
    expect(b.indexOf("PJSIP/301&")).toBeLessThan(b.indexOf("PJSIP/303&"));
    expect(b).not.toContain("PJSIP/302");
    expect(b).toContain("Goto(from-internal,*301,1)");
  });

  it("linear group without KVKK goes straight to the first member", async () => {
    seed({
      extensions: [ext("321")],
      ringGroups: [{ id: "rg-4", name: "L", number: "730", strategy: "sequence", ringSeconds: 9 }],
      ringGroupMembers: [m("rg-4", "id-321", 0)],
      settings: [{ data: { kvkkAnnouncementEnabled: false } }],
    });
    await writeAsteriskConfig();
    const b = block(read("extensions_monosip.conf"), "exten => 730,1");
    expect(b).not.toContain("KVKK");
    expect(b).toContain("Dial(PJSIP/321&PJSIP/321w,9,tT)");
    expect(b).toContain(" same => n,Hangup()\n same => n(rgdone),Hangup()");
  });

  it("rings all members together, then fails over to an external number", async () => {
    seed({
      extensions: [ext("311"), ext("312")],
      ringGroups: [
        {
          id: "rg-2",
          name: "All",
          number: "710",
          strategy: "ringall",
          ringSeconds: 15,
          unansweredDestType: "external",
          unansweredDestId: "0532 000 00 00",
        },
        { id: "rg-3", name: "Empty", number: "711", strategy: "ringall", ringSeconds: 15 },
      ],
      ringGroupMembers: [m("rg-2", "id-311", 0), m("rg-2", "id-312", 1)],
      settings: [{ data: { kvkkAnnouncementEnabled: false } }],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    const b = block(conf, "exten => 710,1");
    expect(b).toContain("Dial(PJSIP/311&PJSIP/311w&PJSIP/312&PJSIP/312w,15,tT)");
    expect(b).toContain('GotoIf($["${DIALSTATUS}" = "ANSWER"]?rgdone)');
    expect(b).toContain("Stasis(monosip-outbound,05320000000)");
    // A group with no members does not emit an empty Dial().
    const empty = block(conf, "exten => 711,1");
    expect(empty).not.toContain("Dial(");
    expect(empty).toContain("Hangup()");
  });
});

describe("queues", () => {
  it("routes timeout/full/empty overflow to extension, queue, ring group, flow and external", async () => {
    seed({
      extensions: [ext("401"), ext("402", { dnd: true })],
      ringGroups: [{ id: "rg-9", name: "RG", number: "790", strategy: "ringall", ringSeconds: 10 }],
      queues: [
        queue({
          id: "q-a",
          number: "601",
          timeoutDestType: "extension",
          timeoutDestId: "id-401",
          fullDestType: "queue",
          fullDestId: "q-b",
          joinemptyDestType: "external",
          joinemptyDestId: "+90 532 000 0000",
        }),
        queue({
          id: "q-b",
          number: "602",
          timeoutDestType: "ringgroup",
          timeoutDestId: "rg-9",
          fullDestType: "flow",
          fullDestId: "1111-2222;x",
          joinemptyDestType: "voicemail",
          joinemptyDestId: "401",
        }),
        queue({
          id: "q-c",
          number: "603",
          timeoutDestType: "queue",
          timeoutDestId: "missing",
          fullDestType: "ring_group",
          fullDestId: "missing",
          joinemptyDestType: "schedule",
          joinemptyDestId: "s-1",
        }),
        queue({
          id: "q-d",
          number: "604",
          timeoutDestType: "extension",
          timeoutDestId: "999",
          fullDestType: "flow",
          fullDestId: ";;;",
          joinemptyDestType: "voicemail",
          joinemptyDestId: "---",
        }),
        queue({ id: "q-e", number: "605", timeoutDestType: "extension", timeoutDestId: "???" }),
      ],
      queueMembers: [
        { queueId: "q-a", extensionId: "id-401", penalty: 0, paused: false },
        { queueId: "q-a", extensionId: "id-402", penalty: 0, paused: false },
        { queueId: "q-a", extensionId: "id-gone", penalty: 0, paused: false },
        { queueId: "q-a", extensionId: "id-401", penalty: 3, paused: true },
      ],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    const a = block(conf, "exten => 601,1");
    expect(a).toContain("n(qto),Goto(from-internal,401,1)");
    expect(a).toContain("n(qfull),Goto(from-internal,602,1)");
    // External overflow used to be Hangup().
    expect(a).toContain("n(qje),Stasis(monosip-outbound,+905320000000)");
    const b = block(conf, "exten => 602,1");
    expect(b).toContain("n(qto),Goto(from-internal,790,1)");
    expect(b).toContain("n(qfull),Stasis(monosip-flow,1111-2222x)");
    expect(b).toContain("n(qje),Goto(from-internal,*401,1)");
    const c = block(conf, "exten => 603,1");
    expect(c).toContain("n(qto),Hangup()");
    expect(c).toContain("n(qfull),Hangup()");
    expect(c).toContain("n(qje),Hangup()");
    const d = block(conf, "exten => 604,1");
    expect(d).toContain("n(qto),Goto(from-internal,999,1)");
    expect(d).toContain("n(qfull),Hangup()");
    expect(d).toContain("n(qje),Hangup()");
    expect(block(conf, "exten => 605,1")).toContain("n(qto),Hangup()");

    const qconf = read("queues_monosip.conf");
    const qa = qconf.slice(qconf.indexOf("[601]"), qconf.indexOf("[602]"));
    expect(qa).toContain("member => PJSIP/401,0");
    expect(qa).toContain("member => PJSIP/401w,0");
    expect(qa).not.toContain("PJSIP/402");
    expect(qa).not.toContain(",3");
  });

  it("writes position/holdtime announcements, callback offer and the hold class", async () => {
    seed({
      mohClasses: [
        { id: "m-1", name: "lobby" },
        { id: "m-2", name: "Jazz; bar" },
      ],
      queues: [
        queue({ id: "q-p", number: "611", announcePosition: true, announceHoldtime: true, mohId: "m-1", callbackEnabled: true }),
        queue({ id: "q-h", number: "612", announceHoldtime: true, mohId: "m-2", language: "tr" }),
        queue({ id: "q-n", number: "613", announcePosition: true, announceHoldtime: false }),
      ],
      settings: [{ data: { defaultLocale: "tr", holdMusicClass: "lobby" } }],
      extensions: [ext("619")],
    });
    state.ttsFails = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await writeAsteriskConfig();
    const qconf = read("queues_monosip.conf");
    expect(block(qconf, "[611]")).toContain("announce-position=more");
    expect(block(qconf, "[611]")).toContain("musicclass=lobby");
    expect(block(qconf, "[612]")).toContain("announce-holdtime=yes");
    // A name the config would misread is written under a derived section name.
    const jazz = mohSectionName("Jazz; bar");
    expect(jazz).toMatch(/^Jazz__bar~[0-9a-f]{16}$/);
    expect(block(qconf, "[612]")).toContain(`musicclass=${jazz}`);
    expect(block(qconf, "[613]")).toContain("announce-holdtime=no");
    const conf = read("extensions_monosip.conf");
    const p = block(conf, "exten => 611,1");
    expect(p).toContain("Playback(qpos/${MYQPOS})");
    expect(p).toContain("Playback(qhold/${MYQHOLD})");
    expect(p).toContain("Playback(queue-callback-offer)");
    expect(p).toContain("StartMusicOnHold(lobby)");
    expect(block(conf, "exten => 612,1")).toContain(`StartMusicOnHold(${jazz})`);
    expect(block(conf, "exten => 613,1")).toContain("n(qannhold),NoOp(No hold announce)");
    const moh = read("musiconhold_monosip.conf");
    expect(moh).toContain("[lobby]");
    expect(moh).toContain(`[${jazz}]`);
    expect(moh).not.toContain("Jazz;");
    // [default] belongs to the base musiconhold.conf
    expect(moh).not.toContain("[default]");
    expect(read("pjsip_monosip.conf")).toContain("moh_suggest=lobby");
    await vi.waitFor(() =>
      expect(warn.mock.calls.some((c) => String(c[0]).includes("queue TTS pack"))).toBe(true),
    );
    warn.mockRestore();
  });

  it("uses the env locale when settings cannot be read and leaves the 'default' class to the base config", async () => {
    seed({
      mohClasses: [{ id: "m-d", name: "default" }],
      queues: [queue({ id: "q-x", number: "621" })],
      settings: [{ data: { defaultLocale: 42 } }],
    });
    await writeAsteriskConfig();
    const moh = read("musiconhold_monosip.conf");
    expect(moh).not.toContain("[default]");
  });
});

describe("trunk inbound, routes and widgets", () => {
  it("accepts E.164 (+) Request-URIs in from-trunk", async () => {
    await writeAsteriskConfig();
    const b = block(read("extensions_monosip.conf"), "exten => _+X.,1");
    expect(b).toContain("Stasis(monosip-inbound,${EXTEN},${CALLERID(num)})");
  });

  it("documents routes and widgets in comments without letting text break the line", async () => {
    seed({
      inboundRoutes: [
        { did: "212\n[evil]", priority: 2, destType: "extension", destId: "101;x", callerPattern: null },
        { did: "default", priority: 1, destType: "flow", destId: null, callerPattern: "0532*" },
      ],
      outboundRoutes: [{ name: "Mobile\nexten => 1,1,System(x)", pattern: "_05XX.", trunkIds: ["t"] }],
      webWidgets: [{ publicKey: "pk", number: "9001", destType: "queue", destId: "600\n[x]", enabled: true }],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    expect(conf).toContain("; inbound default -> flow: caller=0532*");
    expect(conf).toContain("; inbound 212 [evil] -> extension:101;x caller=*");
    expect(conf).toContain("; outbound Mobile exten => 1,1,System(x) pattern=_05XX.");
    expect(conf).not.toMatch(/^exten => 1,1,System/m);
    expect(conf).toContain("; widget pk DID 9001 -> queue:600 [x]");
    expect(conf).not.toMatch(/^\[evil\]/m);
    expect(conf).not.toMatch(/^\[x\]/m);
  });

  it("keeps writing when the widget table cannot be read", async () => {
    seed({});
    state.tables.set(webWidgets, new Error("relation does not exist") as unknown as unknown[]);
    await writeAsteriskConfig();
    expect(read("extensions_monosip.conf")).toContain("[from-widget]");
  });

  it("skips emergency shortcuts an extension already uses", async () => {
    seed({ extensions: [ext("112")] });
    await writeAsteriskConfig();
    expect(read("extensions_monosip.conf")).not.toContain("NoOp(Emergency 112)");
  });
});

describe("reload and DND seed", () => {
  it("logs a failed DND seed and still writes reload.flag", async () => {
    state.dndFails = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await writeAsteriskConfig();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("DND AstDB seed skipped"))).toBe(true);
    expect(read("reload.flag")).toMatch(/^\d+\n$/);
    warn.mockRestore();
  });

  it("reloads over the CLI under flock when enabled, without writing reload.flag", async () => {
    process.env.MONOSIP_ASTERISK_CLI_RELOAD = "1";
    state.execImpl = () => ({ stdout: "ok\n" });
    await writeAsteriskConfig();
    expect(state.exec[0].file).toBe("flock");
    expect(() => read("reload.flag")).toThrow();
  });

  it("returns false when flock fails for another reason", async () => {
    state.execImpl = () => Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    expect(
      await reloadAsteriskCli({ pjsip: true, acl: false, queues: false, extensions: false, moh: false }),
    ).toBe(false);
  });

  it("falls back to plain asterisk -rx without flock, reachable or not", async () => {
    const enoent = Object.assign(new Error("no flock"), { code: "ENOENT" });
    state.execImpl = (file) => (file === "flock" ? enoent : { stdout: "" });
    expect(
      await reloadAsteriskCli({ pjsip: true, acl: false, queues: true, extensions: true, moh: true }),
    ).toBe(true);
    expect(state.exec.filter((e) => e.file === "asterisk").length).toBeGreaterThan(0);

    state.exec = [];
    state.execImpl = () => enoent;
    expect(
      await reloadAsteriskCli({ pjsip: true, acl: false, queues: false, extensions: false, moh: false }),
    ).toBe(false);
  });

  it("flock output without ok reports not reloaded", async () => {
    state.execImpl = () => ({ stdout: "" });
    expect(
      await reloadAsteriskCli({ pjsip: false, acl: true, queues: false, extensions: false, moh: false }),
    ).toBe(false);
  });

  it("tryReloadAsterisk reports ARI reachability and swallows failures", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect(await tryReloadAsterisk()).toBe(true);
    fetchSpy.mockRejectedValueOnce(new Error("down"));
    expect(await tryReloadAsterisk()).toBe(false);
    fetchSpy.mockRestore();
  });

  it("overwrites an unchanged file without flagging the change", async () => {
    await writeAsteriskConfig();
    writeFileSync(`${BASE}/marker`, "x");
    await writeAsteriskConfig();
    expect(read("pjsip_monosip.conf")).toContain("[transport-udp]");
  });
});
