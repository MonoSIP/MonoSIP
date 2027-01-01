import { describe, expect, it } from "vitest";
import {
  AdminLoginSchema,
  BlacklistSchema,
  DestinationSchema,
  ExtensionCreateSchema,
  FlowCreateSchema,
  FlowJsonSchema,
  FlowUpdateSchema,
  ForwardingRuleSchema,
  freeText,
  hasNul,
  IdSchema,
  InboundRouteSchema,
  intRange,
  isHostOrIp,
  lineText,
  isIpOrCidr,
  MohClassNameSchema,
  OutboundRouteSchema,
  PortalLoginSchema,
  PortSchema,
  QueueSchema,
  RingGroupSchema,
  ScheduleSchema,
  SettingsSchema,
  TRUNK_CODECS,
  TrunkCreateSchema,
  WebhookSchema,
} from "./index.js";

const ID = "11111111-1111-4111-8111-111111111111";
const CONTROL = ["a\nb", "a\rb", "a\u0000b", "a\tb", "a\u001bb", "a\u007fb"];
const HUMAN = ["Destek & Satış", "Çağrı Merkezi - İstanbul", "O'Brien / Ops.", "${SHELL(id)} $[1+1]", "a;b,c(d)"];

/** The issue path for the first problem, so a 400 can name the field. */
const field = (r: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }) =>
  r.success ? null : r.error!.issues[0]!.path.join(".");

describe("field helpers", () => {
  it("lineText bounds length and refuses control characters", () => {
    expect(lineText(3).safeParse("abcd").success).toBe(false);
    expect(lineText(3, 1).safeParse("").success).toBe(false);
    expect(lineText(3).parse("")).toBe("");
    // Required text is not satisfied by spaces; optional text may be blank.
    expect(lineText(10, 1).safeParse("   ").success).toBe(false);
    expect(lineText(10, 1).parse(" a ")).toBe(" a ");
    expect(lineText(10).parse("   ")).toBe("   ");
    for (const v of CONTROL) expect(lineText(10).safeParse(v).success, JSON.stringify(v)).toBe(false);
    for (const v of HUMAN) expect(lineText(100).parse(v)).toBe(v);
  });

  it("freeText keeps line breaks and tabs, nothing else below space", () => {
    expect(freeText(20).parse("a\n\tb\r\nc")).toBe("a\n\tb\r\nc");
    expect(freeText(20).safeParse("a\u0000b").success).toBe(false);
    expect(freeText(20).safeParse("a\u001bb").success).toBe(false);
    expect(freeText(2).safeParse("abc").success).toBe(false);
  });

  it("intRange is a bounded whole number", () => {
    expect(intRange(0, 5).parse(5)).toBe(5);
    for (const v of [-1, 6, 1.5, 3_000_000_000]) expect(intRange(0, 5).safeParse(v).success).toBe(false);
  });

  it("IdSchema is a uuid", () => {
    expect(IdSchema.parse(ID)).toBe(ID);
    expect(IdSchema.parse("00000000-0000-4000-8000-000000000000")).toBeTruthy();
    for (const v of ["", "nope", "x", `${ID}x`]) expect(IdSchema.safeParse(v).success).toBe(false);
  });

  it("hasNul looks through nested values and keys", () => {
    expect(hasNul("a\u0000")).toBe(true);
    expect(hasNul(["a", { b: ["c\u0000"] }])).toBe(true);
    expect(hasNul({ "k\u0000": 1 })).toBe(true);
    expect(hasNul({ a: [1, null, true, "ok", { b: "fine" }] })).toBe(false);
    expect(hasNul(null)).toBe(false);
  });

  it("isHostOrIp", () => {
    for (const ok of ["sip.example.com", "sip.example.com.", "h", "10.0.0.1", "2001:db8::1", "::1", "_sip.example.com", "a-b.test"]) {
      expect(isHostOrIp(ok), ok).toBe(true);
    }
    for (const bad of ["", "a1 bad/host", "a b", "sip:host", "host:5060", "-a.test", "a..b", "a.test/x", "[::1]", "x".repeat(64), "a\nb"]) {
      expect(isHostOrIp(bad), bad).toBe(false);
    }
  });

  it("PortSchema", () => {
    expect(PortSchema.parse(1)).toBe(1);
    expect(PortSchema.parse(65535)).toBe(65535);
    for (const v of [0, -1, 70000, 5060.5]) expect(PortSchema.safeParse(v).success).toBe(false);
  });

  it("MohClassNameSchema trims and refuses control characters", () => {
    expect(MohClassNameSchema.parse("  Bekleme müziği ")).toBe("Bekleme müziği");
    for (const v of ["", "   ", "a]\n[evil", "a\u0000", "x".repeat(101)]) {
      expect(MohClassNameSchema.safeParse(v).success).toBe(false);
    }
  });
});

describe("names", () => {
  const cases = [
    ["extension", (name: string) => ExtensionCreateSchema.safeParse({ number: "101", name })],
    ["trunk", (name: string) => TrunkCreateSchema.safeParse({ name, host: "h" })],
    ["outbound route", (name: string) => OutboundRouteSchema.safeParse({ name, pattern: "0", trunkIds: [ID] })],
    ["ring group", (name: string) => RingGroupSchema.safeParse({ name, number: "600" })],
    ["queue", (name: string) => QueueSchema.safeParse({ name, number: "700" })],
    ["schedule", (name: string) => ScheduleSchema.safeParse({ name })],
    ["flow", (name: string) => FlowCreateSchema.safeParse({ name })],
    ["flow update", (name: string) => FlowUpdateSchema.safeParse({ name })],
  ] as const;

  it.each(cases)("%s name stays free text on one line, at most 100 characters", (_k, parse) => {
    for (const v of HUMAN) expect(parse(v).success, v).toBe(true);
    for (const v of CONTROL) {
      const r = parse(v);
      expect(r.success, JSON.stringify(v)).toBe(false);
      expect(field(r)).toBe("name");
    }
    expect(parse("x".repeat(100)).success).toBe(true);
    expect(field(parse("x".repeat(101)))).toBe("name");
    expect(parse("").success).toBe(false);
  });
});

describe("extension", () => {
  const base = { number: "101", name: "A" };
  it("bounds email and caller number", () => {
    expect(field(ExtensionCreateSchema.safeParse({ ...base, email: `${"a".repeat(250)}@x.test` }))).toBe("email");
    expect(ExtensionCreateSchema.parse({ ...base, outboundCli: "+90 (212) 555-00.00" }).outboundCli).toBe("+90 (212) 555-00.00");
    expect(ExtensionCreateSchema.parse({ ...base, outboundCli: null }).outboundCli).toBeNull();
    for (const v of ["1".repeat(33), "0212;x", "${X}", "1\n2"]) {
      expect(field(ExtensionCreateSchema.safeParse({ ...base, outboundCli: v })), v).toBe("outboundCli");
    }
  });
});

describe("destinations", () => {
  it("a destination id is one bounded line", () => {
    expect(DestinationSchema.parse({ destType: "external", destId: "+90 532 111 22 33" }).destId).toBe("+90 532 111 22 33");
    expect(DestinationSchema.parse({ destType: "hangup", destId: null }).destId).toBeNull();
    expect(field(DestinationSchema.safeParse({ destType: "extension", destId: "1\n2" }))).toBe("destId");
    expect(field(DestinationSchema.safeParse({ destType: "extension", destId: "1".repeat(129) }))).toBe("destId");
    expect(field(ForwardingRuleSchema.safeParse({ condition: "busy", destType: "external", destId: "0\u0000" }))).toBe("destId");
    expect(field(QueueSchema.safeParse({ name: "q", number: "700", timeoutDestId: "x".repeat(129) }))).toBe("timeoutDestId");
    expect(field(RingGroupSchema.safeParse({ name: "g", number: "600", unansweredDestId: "a\nb" }))).toBe("unansweredDestId");
    expect(field(ScheduleSchema.safeParse({ name: "s", closedDestId: "a\nb" }))).toBe("closedDestId");
    expect(field(InboundRouteSchema.safeParse({ did: "1", destType: "queue", destId: "a\nb" }))).toBe("destId");
  });
});

describe("trunk", () => {
  const base = { name: "T", host: "sip.example.com" };
  it("host is a host name or address within the column", () => {
    for (const host of ["10.1.2.3", "2001:db8::1", "sip.provider.example"]) {
      expect(TrunkCreateSchema.parse({ ...base, host }).host).toBe(host);
    }
    for (const host of ["a1 bad/host", "sip:host", "h:5060", "a\nb", `${"a".repeat(63)}.`.repeat(5)]) {
      expect(field(TrunkCreateSchema.safeParse({ ...base, host })), host).toBe("host");
    }
  });

  it("port is a real port", () => {
    for (const port of [0, -1, 70000]) expect(field(TrunkCreateSchema.safeParse({ ...base, port }))).toBe("port");
    expect(TrunkCreateSchema.parse({ ...base, port: 5061 }).port).toBe(5061);
  });

  it("codecs come from the supported list", () => {
    expect(TrunkCreateSchema.parse({ ...base, codecs: [...TRUNK_CODECS] }).codecs).toEqual([...TRUNK_CODECS]);
    expect(TrunkCreateSchema.parse({ ...base, codecs: [" ULAW ", "G722"] }).codecs).toEqual(["ulaw", "g722"]);
    expect(TrunkCreateSchema.parse({ ...base, codecs: [] }).codecs).toEqual([]);
    for (const codecs of [
      ["a1-not-a-codec"],
      ["ulaw\ndirect_media=yes\n\n[evil]\ntype=endpoint"],
      ["ulaw,alaw"],
      [7],
      Array(TRUNK_CODECS.length + 1).fill("ulaw"),
    ]) {
      expect(field(TrunkCreateSchema.safeParse({ ...base, codecs }))?.split(".")[0], String(codecs)).toBe("codecs");
    }
  });

  it("bounds the text fields", () => {
    expect(field(TrunkCreateSchema.safeParse({ ...base, username: "u".repeat(129) }))).toBe("username");
    expect(field(TrunkCreateSchema.safeParse({ ...base, secret: "s".repeat(256) }))).toBe("secret");
    expect(field(TrunkCreateSchema.safeParse({ ...base, fromDomain: "d".repeat(256) }))).toBe("fromDomain");
    expect(field(TrunkCreateSchema.safeParse({ ...base, notes: "n\u0000" }))).toBe("notes");
    expect(TrunkCreateSchema.parse({ ...base, notes: "acct 12\nidentify: 1.2.3.4,5.6.7.8" }).notes).toContain("\n");
  });
});

describe("routes and blacklist", () => {
  const inb = { destType: "hangup", destId: null };
  it("inbound DID and caller pattern take number and pattern characters", () => {
    for (const did of ["02125550000", "+902125550000", "default", "_X.", "_+X!", "*100#", "sales-line"]) {
      expect(InboundRouteSchema.parse({ ...inb, did }).did).toBe(did);
    }
    for (const did of ["", "1".repeat(33), "9);System(x", "1 2", "${EXTEN}", "1\n2", "1,2"]) {
      expect(field(InboundRouteSchema.safeParse({ ...inb, did })), did).toBe("did");
    }
    for (const callerPattern of ["0532*", "+90 (532) 111-22-33", "?5*", "anonymous", null, ""]) {
      expect(InboundRouteSchema.safeParse({ ...inb, did: "1", callerPattern }).success, String(callerPattern)).toBe(true);
    }
    for (const callerPattern of ["1".repeat(65), "0532);x", "${X}", "a\nb", "a;b"]) {
      expect(field(InboundRouteSchema.safeParse({ ...inb, did: "1", callerPattern })), callerPattern).toBe("callerPattern");
    }
    for (const priority of [-1, 3_000_000_000, 1.5]) {
      expect(field(InboundRouteSchema.safeParse({ ...inb, did: "1", priority }))).toBe("priority");
    }
  });

  it("outbound pattern, strip and prepend take dial characters only", () => {
    const out = { name: "o", trunkIds: [ID] };
    for (const pattern of ["0", "_0XXXXXXXXXX", "_NXX.", "_00!", "00*", "+90?", "*1#"]) {
      expect(OutboundRouteSchema.parse({ ...out, pattern }).pattern).toBe(pattern);
    }
    for (const pattern of ["", "1".repeat(65), "0);System(x", "0 1", "${X}", "0\n1", "0,1", "[0-9]"]) {
      expect(field(OutboundRouteSchema.safeParse({ ...out, pattern })), pattern).toBe("pattern");
    }
    expect(OutboundRouteSchema.parse({ ...out, pattern: "0", prepend: "+90*#" }).prepend).toBe("+90*#");
    for (const prepend of ["9);System(x", "9,1", "9&PJSIP/x", "${X}", "1".repeat(33), "9\n"]) {
      expect(field(OutboundRouteSchema.safeParse({ ...out, pattern: "0", prepend })), prepend).toBe("prepend");
    }
    for (const stripPrefix of [-1, 33, 3_000_000_000]) {
      expect(field(OutboundRouteSchema.safeParse({ ...out, pattern: "0", stripPrefix }))).toBe("stripPrefix");
    }
    expect(field(OutboundRouteSchema.safeParse({ ...out, pattern: "0", trunkIds: ["nope"] }))).toBe("trunkIds.0");
    expect(field(OutboundRouteSchema.safeParse({ ...out, pattern: "0", trunkIds: Array(33).fill(ID) }))).toBe("trunkIds");
  });

  it("blacklist pattern and note", () => {
    for (const pattern of ["0850*", "+90 (532) 111-22-33", "?5*", "*123*", "0212/555 44 33", "#31#0532"]) {
      expect(BlacklistSchema.parse({ pattern }).pattern).toBe(pattern);
    }
    expect(BlacklistSchema.parse({ pattern: "  0850*  " }).pattern).toBe("0850*");
    // No digit: the matcher compares digits, so these match nothing or everyone.
    for (const pattern of ["", "   ", "1".repeat(65), "${X}", "a\nb", "a;b", "a,b", "anonymous", "hello world", "12!!", "*", "+", "?#"]) {
      expect(field(BlacklistSchema.safeParse({ pattern })), pattern).toBe("pattern");
    }
    expect(BlacklistSchema.parse({ pattern: "1", note: "spam\nsecond line" }).note).toContain("\n");
    expect(field(BlacklistSchema.safeParse({ pattern: "1", note: "x".repeat(1001) }))).toBe("note");
    expect(field(BlacklistSchema.safeParse({ pattern: "1", note: "a\u0000" }))).toBe("note");
  });
});

describe("ring groups and queues", () => {
  it("member ids are uuids", () => {
    expect(RingGroupSchema.parse({ name: "g", number: "600", memberIds: [ID] }).memberIds).toEqual([ID]);
    expect(field(RingGroupSchema.safeParse({ name: "g", number: "600", memberIds: [ID, "nope"] }))).toBe("memberIds.1");
    expect(field(RingGroupSchema.safeParse({ name: "g", number: "600", memberIds: Array(501).fill(ID) }))).toBe("memberIds");
    expect(field(QueueSchema.safeParse({ name: "q", number: "700", members: [{ extensionId: "nope" }] }))).toBe(
      "members.0.extensionId",
    );
    expect(field(QueueSchema.safeParse({ name: "q", number: "700", members: Array(501).fill({ extensionId: ID }) }))).toBe("members");
    for (const penalty of [-1, 1001]) {
      expect(field(QueueSchema.safeParse({ name: "q", number: "700", members: [{ extensionId: ID, penalty }] }))).toBe(
        "members.0.penalty",
      );
    }
  });

  it("queue ids are uuids or null", () => {
    const q = { name: "q", number: "700" };
    expect(QueueSchema.parse({ ...q, mohId: ID, scheduleId: null })).toMatchObject({ mohId: ID, scheduleId: null });
    expect(field(QueueSchema.safeParse({ ...q, mohId: "nope" }))).toBe("mohId");
    expect(field(QueueSchema.safeParse({ ...q, scheduleId: "nope" }))).toBe("scheduleId");
  });

  it("queue numbers have a range", () => {
    const q = { name: "q", number: "700" };
    const bad: Array<[string, number[]]> = [
      ["memberTimeout", [-5, 0, 3601, 3_000_000_000]],
      ["wrapup", [-3, 3601]],
      ["maxWait", [-1, 86_401, 3_000_000_000]],
      ["maxCallers", [-1, 10_001]],
    ];
    for (const [k, values] of bad) {
      for (const v of values) expect(field(QueueSchema.safeParse({ ...q, [k]: v })), `${k}=${v}`).toBe(k);
    }
    expect(QueueSchema.parse({ ...q, memberTimeout: 1, wrapup: 0, maxWait: 0, maxCallers: 0 })).toMatchObject({
      memberTimeout: 1,
      wrapup: 0,
      maxWait: 0,
      maxCallers: 0,
    });
  });
});

describe("schedule", () => {
  it("bounds the time zone and the number of ranges", () => {
    expect(field(ScheduleSchema.safeParse({ name: "s", timezone: "x".repeat(65) }))).toBe("timezone");
    const range = { dayOfWeek: 1, startTime: "09:00", endTime: "10:00", status: "open" };
    expect(field(ScheduleSchema.safeParse({ name: "s", ranges: Array(501).fill(range) }))).toBe("ranges");
  });
});

describe("webhook and logins", () => {
  it("bounds the webhook URL", () => {
    expect(field(WebhookSchema.safeParse({ url: `https://x.test/${"a".repeat(2048)}`, events: [] }))).toBe("url");
  });

  it("bounds login fields and refuses NUL", () => {
    expect(field(PortalLoginSchema.safeParse({ extension: "1".repeat(33), password: "x" }))).toBe("extension");
    expect(field(PortalLoginSchema.safeParse({ extension: "10\u0000", password: "x" }))).toBe("extension");
    expect(field(PortalLoginSchema.safeParse({ extension: "101", password: "x\u0000" }))).toBe("password");
    expect(field(PortalLoginSchema.safeParse({ extension: "101", password: "x".repeat(1025) }))).toBe("password");
    expect(PortalLoginSchema.parse({ extension: "101", password: "pass word\twith anything!" }).password).toContain("\t");
    expect(field(AdminLoginSchema.safeParse({ email: `${"a".repeat(250)}@x.test`, password: "x" }))).toBe("email");
    expect(field(AdminLoginSchema.safeParse({ email: "a@b.co", password: "" }))).toBe("password");
    expect(field(AdminLoginSchema.safeParse({ email: "a@b.co", password: "x", totpCode: "1".repeat(17) }))).toBe("totpCode");
    expect(AdminLoginSchema.parse({ email: "a@b.co", password: "x", totpCode: "123456" }).totpCode).toBe("123456");
  });
});

describe("settings", () => {
  it("keeps stored values that were always valid", () => {
    const s = SettingsSchema.parse({
      companyName: "Şirket & Ortakları",
      adminIpAllowlist: [" 10.0.0.0/8 ", "2001:db8::/32"],
      allowedCountries: ["TR", "ALL"],
      dailySpendLimitMinutes: 0,
      smtpPort: null,
      smtpHost: null,
      holdMusicClass: "Bekleme müziği",
      sslLastError: "line one\nline two",
      ntpServers: [" pool.ntp.org "],
    });
    expect(s.adminIpAllowlist).toEqual([" 10.0.0.0/8 ", "2001:db8::/32"]);
    expect(s.ntpServers).toEqual(["pool.ntp.org"]);
  });

  it("names the field for values that cannot be stored or used", () => {
    const bad: Record<string, unknown> = {
      companyName: "a\nb",
      ttsVoice: "a\u0000",
      holdMusicClass: "x".repeat(101),
      adminIpAllowlist: ["10.0.0.1\npermit=0.0.0.0/0"],
      portalIpAllowlist: ["x".repeat(65)],
      sipIpAllowlist: Array(1001).fill("10.0.0.1"),
      sipIpDenylist: ["1.2.3.4\n[evil]"],
      allowedCountries: ["T\nR"],
      blockedCountries: Array(301).fill("TR"),
      dailySpendLimitMinutes: -1,
      monthlySpendLimitMinutes: 3_000_000_000,
      maxOutboundPerHour: -1,
      emailFrom: "a\nb",
      smtpHost: "h\n",
      smtpPort: 70000,
      smtpUser: "u\u0000",
      smtpPassword: "p\n",
      smtpTo: "x".repeat(1001),
      recordingArchivePath: "/a\n/b",
      recordingArchiveSftp: "sftp://h/\u0000",
      hostname: "a\nb",
      stunServers: ["a\nb"],
      ntpServers: ["a\nb"],
      sslEmail: "a\nb",
      sslExpiresAt: "x".repeat(65),
      sslLastCheckAt: "a\nb",
      sslLastError: "a\u0000",
    };
    for (const [k, v] of Object.entries(bad)) {
      expect(field(SettingsSchema.safeParse({ [k]: v }))?.split(".")[0], k).toBe(k);
    }
  });
});

describe("flow", () => {
  const node = (extra: Record<string, unknown> = {}) => ({ id: "n1", type: "tts", position: { x: 0, y: 0 }, ...extra });
  it("accepts long text in node settings", () => {
    const f = FlowJsonSchema.parse({
      nodes: [node({ data: { text: "Hoş geldiniz.\n".repeat(200), nested: { list: ["a", 1, null] } } })],
      edges: [{ id: "e1", source: "n1", target: "n2", sourceHandle: null, label: "1" }],
      variables: ["caller"],
    });
    expect(f.nodes).toHaveLength(1);
  });

  it("refuses what jsonb cannot store and unbounded graphs", () => {
    const edge = { id: "e", source: "a", target: "b" };
    expect(field(FlowJsonSchema.safeParse({ nodes: [node({ data: { text: "a\u0000" } })], edges: [] }))).toBe("nodes.0.data");
    expect(field(FlowJsonSchema.safeParse({ nodes: [node({ id: "n\u0000" })], edges: [] }))).toBe("nodes.0.id");
    expect(field(FlowJsonSchema.safeParse({ nodes: [node({ id: "n".repeat(201) })], edges: [] }))).toBe("nodes.0.id");
    expect(field(FlowJsonSchema.safeParse({ nodes: [], edges: [{ ...edge, target: "b\n" }] }))).toBe("edges.0.target");
    expect(field(FlowJsonSchema.safeParse({ nodes: [], edges: [{ ...edge, sourceHandle: "h\u0000" }] }))).toBe("edges.0.sourceHandle");
    expect(field(FlowJsonSchema.safeParse({ nodes: [], edges: [{ ...edge, label: "l\u0000" }] }))).toBe("edges.0.label");
    expect(field(FlowJsonSchema.safeParse({ nodes: [], edges: [], variables: ["v\u0000"] }))).toBe("variables.0");
    expect(field(FlowJsonSchema.safeParse({ nodes: Array(2001).fill(node()), edges: [] }))).toBe("nodes");
    expect(field(FlowJsonSchema.safeParse({ nodes: [], edges: Array(10_001).fill(edge) }))).toBe("edges");
    expect(field(FlowJsonSchema.safeParse({ nodes: [], edges: [], variables: Array(1001).fill("v") }))).toBe("variables");
  });
});

describe("address allowlist entries", () => {
  it("accepts IPv4/IPv6 addresses and CIDRs only", () => {
    for (const v of ["203.0.113.7", "10.0.0.0/8", "2001:db8::1", "2001:db8::/32", "::1"]) {
      expect(isIpOrCidr(v), v).toBe(true);
    }
    for (const v of ["999.999.1.1", "not-an-ip", "10.0.0.0/99", "10.0.0.1/", "1.2.3", "example.com", "", "2001:db8::/200"]) {
      expect(isIpOrCidr(v), v).toBe(false);
    }
  });
});
