import { describe, expect, it } from "vitest";
import {
  AdminLoginSchema,
  BlacklistSchema,
  CallerIdSchema,
  CallPermissionsSchema,
  DEFAULT_LOCALE,
  DestinationSchema,
  emptyFlow,
  ExtensionCreateSchema,
  ExtensionPasswordSchema,
  ExtensionUpdateSchema,
  FlowCreateSchema,
  FlowJsonSchema,
  FlowUpdateSchema,
  formatCallerId,
  ForwardingRuleSchema,
  InboundRouteSchema,
  isValidTimeZone,
  OutboundRouteSchema,
  parseCallerId,
  PortalLoginSchema,
  QueueSchema,
  RingGroupSchema,
  ScheduleRangeSchema,
  ScheduleSchema,
  SettingsSchema,
  SUPPORTED_LOCALES,
  TimeZoneSchema,
  TrunkCreateSchema,
  WebhookSchema,
} from "./index.js";

describe("parseCallerId / formatCallerId", () => {
  it("treats empty or blank input as unset", () => {
    expect(parseCallerId("")).toEqual({ name: null, number: null });
    expect(parseCallerId("   ")).toEqual({ name: null, number: null });
    expect(formatCallerId({ name: null, number: null })).toBe("");
  });

  it("accepts a bare number with optional +", () => {
    expect(parseCallerId("02121234567")).toEqual({ name: null, number: "02121234567" });
    expect(parseCallerId("+902121234567")).toEqual({ name: null, number: "+902121234567" });
  });

  it("accepts Name <number>, stripping quotes and collapsing spaces", () => {
    expect(parseCallerId('"Acme  Ltd" <+902121234567>')).toEqual({
      name: "Acme Ltd",
      number: "+902121234567",
    });
    expect(parseCallerId("Şirket Çağrı <5551234>")).toEqual({ name: "Şirket Çağrı", number: "5551234" });
  });

  it("rejects a bad name inside Name <number>", () => {
    expect(parseCallerId("Bad;Name <5551234>")).toBeNull();
    expect(parseCallerId("<5551234>")).toBeNull();
  });

  it("accepts a display name alone and rejects unsafe or digit-only names", () => {
    expect(parseCallerId("Reception")).toEqual({ name: "Reception", number: null });
    expect(parseCallerId('a"b')).toBeNull();
    expect(parseCallerId("12345")).toBeNull(); // too short for a number, no letter for a name
    expect(parseCallerId("x".repeat(41))).toBeNull();
  });

  it("formats each shape", () => {
    expect(formatCallerId({ name: "A", number: "123456" })).toBe("A <123456>");
    expect(formatCallerId({ name: null, number: "123456" })).toBe("123456");
    expect(formatCallerId({ name: "A", number: null })).toBe("A");
  });
});

describe("CallerIdSchema", () => {
  it("normalises valid input", () => {
    expect(CallerIdSchema.parse('  "Acme"   <5551234> ')).toBe("Acme <5551234>");
    expect(CallerIdSchema.parse("")).toBe("");
  });
  it("rejects invalid input with the help message", () => {
    const r = CallerIdSchema.safeParse("<script>");
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toMatch(/Name <number>/);
  });
  it("rejects over 80 chars", () => {
    expect(CallerIdSchema.safeParse("1".repeat(81)).success).toBe(false);
  });
});

describe("ExtensionPasswordSchema", () => {
  it.each(["short", "has space1", "semi;colon", 'quo"te12', "back\\slash", "x".repeat(65)])(
    "rejects %s",
    (pw) => expect(ExtensionPasswordSchema.safeParse(pw).success).toBe(false),
  );
  it("accepts a safe password", () => {
    expect(ExtensionPasswordSchema.parse("Str0ng!Pass#")).toBe("Str0ng!Pass#");
  });
});

describe("extension schemas", () => {
  it("applies defaults", () => {
    const e = ExtensionCreateSchema.parse({ number: "101", name: "Alice" });
    expect(e).toMatchObject({ portalEnabled: true, recordingMode: "always", dnd: false });
    expect(CallPermissionsSchema.parse({})).toEqual({
      localFixed: true,
      mobile: true,
      short444: true,
      international: false,
      recording: true,
      outboundBlocked: false,
    });
  });
  it("validates number, email and boss id", () => {
    expect(ExtensionCreateSchema.safeParse({ number: "1", name: "x" }).success).toBe(false);
    expect(ExtensionCreateSchema.safeParse({ number: "101", name: "x", email: "nope" }).success).toBe(false);
    expect(ExtensionCreateSchema.safeParse({ number: "101", name: "x", bossSecretaryOf: "nope" }).success).toBe(
      false,
    );
  });
  it("update cannot change the number and is partial", () => {
    expect(ExtensionUpdateSchema.parse({ number: "999" })).not.toHaveProperty("number");
    expect(ExtensionUpdateSchema.parse({})).toBeTypeOf("object");
  });
});

describe("routing schemas", () => {
  it("destination and forwarding", () => {
    expect(DestinationSchema.safeParse({ destType: "nowhere", destId: null }).success).toBe(false);
    expect(ForwardingRuleSchema.parse({ condition: "busy", destType: "voicemail", destId: null }).ringSeconds).toBe(
      20,
    );
    expect(ForwardingRuleSchema.safeParse({ condition: "busy", ringSeconds: 2, destType: "hangup", destId: null }).success).toBe(false);
  });
  it("trunk defaults and caller id normalisation", () => {
    const t = TrunkCreateSchema.parse({ name: "T", host: "sip.example.com", callerId: '"Acme" <5551234>' });
    expect(t).toMatchObject({ port: 5060, transport: "udp", authType: "userpass", register: true, maxChannels: 10 });
    expect(t.callerId).toBe("Acme <5551234>");
    expect(TrunkCreateSchema.safeParse({ name: "T", host: "h", maxChannels: 0 }).success).toBe(false);
  });
  it("trunk text written into pjsip.conf cannot carry a line break", () => {
    for (const field of ["host", "username", "secret", "fromDomain", "outboundProxy"]) {
      const r = TrunkCreateSchema.safeParse({ name: "T", host: "h", [field]: "a\n[evil]\ntype=endpoint" });
      expect(r.success, field).toBe(false);
    }
  });
  it("inbound/outbound routes", () => {
    expect(InboundRouteSchema.parse({ did: "1", destType: "hangup", destId: null }).priority).toBe(100);
    expect(OutboundRouteSchema.safeParse({ name: "a", pattern: "0X.", trunkIds: [] }).success).toBe(false);
    expect(OutboundRouteSchema.parse({ name: "a", pattern: "0X.", trunkIds: ["11111111-1111-4111-8111-111111111111"] })).toMatchObject({
      stripPrefix: 0,
      prepend: "",
      requiredPermission: "localFixed",
      enabled: true,
    });
  });
  it("ring groups and queues", () => {
    expect(RingGroupSchema.parse({ name: "g", number: "600" })).toMatchObject({ strategy: "ringall", memberIds: [] });
    const q = QueueSchema.parse({ name: "q", number: "700", voice: "kokoro", members: [{ extensionId: "11111111-1111-4111-8111-111111111111" }] });
    expect(q.voice).toBeNull();
    expect(q.members[0]).toEqual({ extensionId: "11111111-1111-4111-8111-111111111111", penalty: 0, paused: false });
    expect(QueueSchema.parse({ name: "q", number: "700", voice: "male" }).voice).toBe("male");
    expect(QueueSchema.safeParse({ name: "q", number: "700", voice: "robot" }).success).toBe(false);
  });
});

describe("schedule schemas", () => {
  it("accepts valid ranges", () => {
    expect(ScheduleRangeSchema.parse({ dayOfWeek: 1, startTime: "09:00", endTime: "18:00", status: "open" })).toBeTruthy();
    expect(ScheduleRangeSchema.parse({ dayOfWeek: 1, startTime: "00:00", endTime: "23:59", status: "lunch" })).toBeTruthy();
    // 24:00 lets a range cover the last minute of the day (ranges end exclusively).
    // An end before the start runs past midnight; 00:00-00:00 is the whole day.
    for (const [startTime, endTime] of [["22:00", "06:00"], ["18:00", "00:00"], ["00:00", "00:00"]]) {
      expect(ScheduleRangeSchema.safeParse({ dayOfWeek: 1, startTime, endTime, status: "open" }).success, startTime).toBe(true);
    }
    const flat = ScheduleRangeSchema.safeParse({ dayOfWeek: 1, startTime: "09:00", endTime: "09:00", status: "open" });
    expect(flat.success).toBe(false);
    expect(flat.error?.issues[0]).toMatchObject({ path: ["endTime"], message: "The end time must differ from the start time" });
    expect(ScheduleRangeSchema.parse({ dayOfWeek: 1, startTime: "00:00", endTime: "24:00", status: "open" })).toBeTruthy();
  });
  it("rejects impossible clock times", () => {
    for (const t of ["24:01", "25:99", "09:60", "9:00", "ab:cd"]) {
      expect(ScheduleRangeSchema.safeParse({ dayOfWeek: 1, startTime: t, endTime: "23:00", status: "open" }).success, t).toBe(false);
    }
    expect(ScheduleRangeSchema.safeParse({ dayOfWeek: 7, startTime: "09:00", endTime: "10:00", status: "open" }).success).toBe(false);
  });
  it("defaults the schedule", () => {
    expect(ScheduleSchema.parse({ name: "s" })).toMatchObject({ timezone: "Europe/Istanbul", overrideMode: "auto", ranges: [] });
    expect(ScheduleSchema.safeParse({ name: "s", overrideUntil: "tomorrow" }).success).toBe(false);
  });
});

describe("misc schemas", () => {
  it("blacklist, webhook, logins", () => {
    expect(BlacklistSchema.parse({ pattern: "0850" }).direction).toBe("inbound");
    expect(WebhookSchema.safeParse({ url: "not a url", events: [] }).success).toBe(false);
    expect(WebhookSchema.parse({ url: "https://x.test/h", events: ["call.ended"] }).active).toBe(true);
    // No event means the webhook is never called.
    expect(WebhookSchema.safeParse({ url: "https://x.test/h", events: [] }).success).toBe(false);
    expect(PortalLoginSchema.safeParse({ extension: "1", password: "x" }).success).toBe(false);
    expect(AdminLoginSchema.safeParse({ email: "a@b.co", password: "x" }).success).toBe(true);
  });
  it("time zones", () => {
    expect(isValidTimeZone("Europe/Istanbul")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(TimeZoneSchema.parse("  UTC ")).toBe("UTC");
    expect(TimeZoneSchema.safeParse("Nope/Zone").success).toBe(false);
  });
  it("settings defaults", () => {
    const s = SettingsSchema.parse({});
    expect(s).toMatchObject({ companyName: "MonoSIP", defaultLocale: "en", timezone: "Europe/Istanbul", autoSsl: false });
    expect(s.stunServers).toHaveLength(3);
    expect(s.ntpServers).toHaveLength(3);
    expect(SettingsSchema.safeParse({ recordingRetentionMonths: 0 }).success).toBe(false);
  });
  it("locales", () => {
    expect(SUPPORTED_LOCALES).toContain(DEFAULT_LOCALE);
  });
});

describe("flow schemas", () => {
  it("emptyFlow is a valid flow with a start node", () => {
    const f = FlowJsonSchema.parse(emptyFlow());
    expect(f.nodes[0]?.type).toBe("start");
    expect(f.variables).toEqual(["caller", "did", "time"]);
  });
  it("defaults node data and variables", () => {
    const f = FlowJsonSchema.parse({ nodes: [{ id: "n", type: "hangup", position: { x: 0, y: 0 } }], edges: [] });
    expect(f.nodes[0]?.data).toEqual({});
    expect(f.variables).toEqual([]);
    expect(FlowJsonSchema.safeParse({ nodes: [{ id: "n", type: "bogus", position: { x: 0, y: 0 } }], edges: [] }).success).toBe(false);
  });
  it("create/update", () => {
    expect(FlowCreateSchema.safeParse({ name: "" }).success).toBe(false);
    expect(FlowCreateSchema.safeParse({ name: "f", extensionNumber: "1" }).success).toBe(false);
    expect(FlowUpdateSchema.parse({ extensionNumber: null })).toEqual({ extensionNumber: null });
  });
});
