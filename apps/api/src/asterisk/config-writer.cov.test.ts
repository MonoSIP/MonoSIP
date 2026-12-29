import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, rmSync } from "node:fs";

/**
 * Fallback branches of writeAsteriskConfig: missing security lists, nameless
 * extensions, null trunk codecs/channels, dangling queue destinations, env locale.
 */

const BASE = vi.hoisted(() => {
  const base = `${process.env.TMPDIR ?? "/tmp"}/monosip-cw-cov-test`;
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
import { writeAsteriskConfig } from "./config-writer.js";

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

describe("security settings without lists", () => {
  it("writes no SIP ACL when allow/deny lists are absent", async () => {
    state.sec = {};
    seed({ extensions: [ext("101")] });
    await writeAsteriskConfig();
    expect(read("acl_monosip.conf")).not.toContain("[monosip_sip_acl]");
    expect(read("pjsip_monosip.conf")).not.toContain("acl=monosip_sip_acl");
  });

  it("an absent allowlist with a deny entry writes a deny-only ACL", async () => {
    state.sec = { sipIpDenylist: [" 198.51.100.9 "] };
    seed({ extensions: [ext("102")] });
    await writeAsteriskConfig();
    const acl = read("acl_monosip.conf");
    expect(acl).toContain("[monosip_sip_acl]");
    expect(acl).toContain("deny=198.51.100.9");
    expect(acl).not.toContain("deny=0.0.0.0/0");
  });
});

describe("extension without a name, no external IP", () => {
  it("uses the number as display name and leaves media_address out", async () => {
    state.externalIp = null;
    const saved = config.externalIp;
    (config as { externalIp: string }).externalIp = "";
    try {
      state.widgets = [{ sipUser: "wg9", password: "pw", widgetNumber: "9001", maxCallSeconds: 60, callerName: null }];
      seed({ extensions: [ext("103", { name: "" })], trunks: [trunk()] });
      await writeAsteriskConfig();
    } finally {
      (config as { externalIp: string }).externalIp = saved;
    }
    const pjsip = read("pjsip_monosip.conf");
    expect(pjsip).toContain('callerid="103" <103>');
    // neither phones, the widget guest nor the trunk advertise a media address
    expect(pjsip).not.toContain("media_address=");
    expect(pjsip).toContain("[wg9]\ntype=endpoint");
    expect(pjsip).toContain("[trunk_aaaaaaaa]\ntype=endpoint");
  });
});

describe("trunk defaults", () => {
  it("null codecs → ulaw,alaw; null maxChannels → 10; empty identify host skipped", async () => {
    seed({ trunks: [trunk({ codecs: null, maxChannels: null, notes: "identify: sip:" })] });
    await writeAsteriskConfig();
    const pjsip = read("pjsip_monosip.conf");
    const a = block(pjsip, "[trunk_aaaaaaaa]\ntype=endpoint");
    expect(a).toContain("allow=ulaw,alaw");
    expect(a).toContain("device_state_busy_at=10");
    expect(pjsip).toContain("match=203.0.113.50");
    expect(pjsip).not.toMatch(/^match=$/m);
  });
});

describe("dangling / number-addressed queue destinations", () => {
  it("per-status forwarding to a queue by number", async () => {
    const e = ext("104");
    seed({
      extensions: [e],
      queues: [queue({ id: "q-other", number: "650" }), queue({ id: "q-2", number: "651" })],
      extensionForwarding: [
        { extensionId: e.id, condition: "busy", ringSeconds: 20, destType: "queue", destId: "651" },
      ],
    });
    await writeAsteriskConfig();
    expect(read("extensions_monosip.conf")).toContain("exten => s-BUSY-104,1,Goto(651,1)");
  });

  it("ring group / queue pointing at a deleted queue hang up", async () => {
    seed({
      extensions: [ext("105")],
      ringGroups: [
        {
          id: "rg-9",
          name: "G",
          number: "790",
          strategy: "ringall",
          ringSeconds: 10,
          unansweredDestType: "queue",
          unansweredDestId: "gone",
        },
      ],
      ringGroupMembers: [{ ringGroupId: "rg-9", extensionId: "id-105", sortOrder: 0 }],
      queues: [queue({ id: "q-3", number: "652", joinemptyDestType: "queue", joinemptyDestId: "gone" })],
    });
    await writeAsteriskConfig();
    const conf = read("extensions_monosip.conf");
    const rg = block(conf, "exten => 790,1");
    expect(rg).not.toContain("Goto(from-internal,gone");
    expect(rg).toContain("Hangup()");
    expect(conf).not.toContain("Goto(from-internal,gone");
  });
});

describe("queue language from env", () => {
  it("keeps DEFAULT_LOCALE=tr when the settings row does not parse", async () => {
    const saved = config.defaultLocale;
    (config as { defaultLocale: string }).defaultLocale = "tr";
    try {
      seed({
        queues: [queue({ id: "q-4", number: "653", announcePosition: true })],
        settings: [{ data: { defaultLocale: "xx" } }],
      });
      await writeAsteriskConfig();
    } finally {
      (config as { defaultLocale: string }).defaultLocale = saved;
    }
    expect(read("extensions_monosip.conf")).toContain("Set(CHANNEL(language)=tr)");
  });
});

describe("queue with KVKK off", () => {
  it("writes a NoOp instead of the notice", async () => {
    seed({ queues: [queue({ id: "q-5", number: "654" })], settings: [{ data: { kvkkAnnouncementEnabled: false } }] });
    await writeAsteriskConfig();
    const q = block(read("extensions_monosip.conf"), "exten => 654,1");
    expect(q).toContain("NoOp(KVKK off)");
  });
});
