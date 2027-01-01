import { z } from "zod";
import { DestinationSchema, DestinationIdSchema } from "./destinations.js";
import { lineText, freeText, intRange, IdSchema } from "./fields.js";

export const CallPermissionsSchema = z.object({
  localFixed: z.boolean().default(true),
  mobile: z.boolean().default(true),
  short444: z.boolean().default(true),
  international: z.boolean().default(false),
  recording: z.boolean().default(true),
  outboundBlocked: z.boolean().default(false),
});

/**
 * One password per extension: portal login and SIP registration (softphone, desk
 * phone). It is written into pjsip.conf as `password=…`, where `;` starts a
 * comment — so no `;`, quotes, backslash or whitespace.
 */
export const ExtensionPasswordSchema = z
  .string()
  .min(8, "At least 8 characters")
  .max(64, "At most 64 characters")
  .regex(/^[^\s;"'\\]+$/, "No spaces, quotes, semicolons or backslashes");

export const ExtensionCreateSchema = z.object({
  number: z.string().regex(/^\d{2,6}$/),
  name: lineText(100, 1),
  email: z.string().email().max(255).optional().nullable(),
  portalEnabled: z.boolean().default(true),
  portalPassword: ExtensionPasswordSchema.optional(),
  recordingMode: z.enum(["off", "never", "always", "external", "on_demand"]).default("always"),
  recordingListenAllowed: z.boolean().default(true),
  /** Caller number shown on outbound calls: digits with the usual separators. */
  outboundCli: z
    .string()
    .max(32)
    .regex(/^[0-9+*# ().-]*$/, "Use digits, +, * and #")
    .optional()
    .nullable(),
  callPermissions: CallPermissionsSchema.optional(),
  mobileForwardAllowed: z.boolean().default(false),
  dnd: z.boolean().default(false),
  /** Extension id of the boss this secretary covers */
  bossSecretaryOf: z.guid().optional().nullable(),
});

export const ExtensionUpdateSchema = ExtensionCreateSchema.partial().omit({
  number: true,
});

const CALLER_NUMBER = /^\+?[0-9]{6,20}$/;
/**
 * Display name safe to place inside callerid="…" in pjsip.conf.
 * Letters (including Turkish), digits, spaces, and . ' - & ,
 * Semicolons, quotes, slashes and angle brackets would break the config line.
 */
const CALLER_NAME = /^(?=.*\p{L})[\p{L}\p{N} .'\-&,]{1,40}$/u;

export type ParsedCallerId = { name: string | null; number: string | null };

function cleanCallerName(raw: string): string | null {
  let name = raw.trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).trim();
  }
  name = name.replace(/\s+/g, " ");
  if (!CALLER_NAME.test(name)) return null;
  return name;
}

/** Number, display name, or `Name <number>`. Empty is valid and means “unset”. */
export function parseCallerId(raw: string): ParsedCallerId | null {
  const value = raw.trim();
  if (!value) return { name: null, number: null };
  if (CALLER_NUMBER.test(value)) return { name: null, number: value };
  const wrapped = value.match(/^(.*?)\s*<(\+?[0-9]{6,20})>$/);
  if (wrapped) {
    // Both groups are mandatory in the pattern, so a match always fills them.
    const name = cleanCallerName(wrapped[1]);
    if (!name) return null;
    return { name, number: wrapped[2] };
  }
  const name = cleanCallerName(value);
  if (!name) return null;
  return { name, number: null };
}

export function formatCallerId(parsed: ParsedCallerId): string {
  if (parsed.name && parsed.number) return `${parsed.name} <${parsed.number}>`;
  return parsed.number ?? parsed.name ?? "";
}

const callerIdMessage =
  "Use a number, a name (letters, digits, spaces, and . ' - & ,), or Name <number>";

export const CallerIdSchema = z
  .string()
  .max(80)
  .superRefine((value, ctx) => {
    if (parseCallerId(value) === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: callerIdMessage });
    }
  })
  // Zod skips the transform once superRefine has flagged the value, so it only
  // ever sees input that parses.
  .transform((value) => formatCallerId(parseCallerId(value)!));

/** Matches dialplan conditions in config-writer (always / noanswer / busy / chanunavail). */
export const ForwardingRuleSchema = z.object({
  condition: z.enum(["always", "noanswer", "busy", "chanunavail"]),
  ringSeconds: z.number().int().min(5).max(120).default(20),
  destType: DestinationSchema.shape.destType,
  destId: DestinationIdSchema,
});

/**
 * Trunk text is interpolated into pjsip.conf lines; a CR/LF (or any control
 * character) would end the line and let the value inject extra config.
 */
const confLine = (s: z.ZodString) =>
  s.regex(/^[^\x00-\x1f\x7f]*$/, "Control characters and line breaks are not allowed");

const HOSTNAME = /^(?=.{1,253}\.?$)[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(\.[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*\.?$/;

/** A host name, IPv4 or IPv6 address: what pjsip.conf can put in a SIP URI. */
export function isHostOrIp(value: string): boolean {
  return HOSTNAME.test(value) || z.ipv6().safeParse(value).success;
}

/** TCP/UDP port. */
export const PortSchema = intRange(1, 65535);

/**
 * Codec names a trunk may list in `allow=`. All are built into Asterisk's codec
 * table, so the endpoint always loads; an unknown name made Asterisk reject the
 * whole endpoint.
 */
export const TRUNK_CODECS = ["ulaw", "alaw", "g722", "g729", "gsm", "opus", "g726", "ilbc", "speex"] as const;

export const TrunkCreateSchema = z.object({
  name: lineText(100, 1),
  host: z.string().min(1).max(255).refine(isHostOrIp, "Use a host name or an IP address"),
  port: PortSchema.default(5060),
  transport: z.enum(["udp", "tcp", "tls"]).default("udp"),
  authType: z.enum(["userpass", "ip"]).default("userpass"),
  username: confLine(z.string().max(128)).optional().nullable(),
  secret: confLine(z.string().max(255)).optional().nullable(),
  /** Number, display name, or Name <number>. Empty keeps the SIP username in From. */
  callerId: CallerIdSchema.optional().nullable(),
  /** SIP From domain / realm (defaults to host when empty). */
  fromDomain: confLine(z.string().max(255)).optional().nullable(),
  /** Optional outbound proxy host[:port]. */
  outboundProxy: confLine(z.string().max(255)).optional().nullable(),
  /** REGISTER toward the provider (userpass only). */
  register: z.boolean().default(true),
  codecs: z
    .array(z.string().trim().toLowerCase().pipe(z.enum(TRUNK_CODECS)))
    .max(TRUNK_CODECS.length)
    .default(["ulaw", "alaw"]),
  maxChannels: z.number().int().min(1).max(100).default(10),
  /** Free-text: account #, DID list, support notes. */
  notes: freeText(2000).optional().nullable(),
  enabled: z.boolean().default(true),
});

export const InboundRouteSchema = z.object({
  /** A number (with or without +), `default`, or a dialplan-style pattern such as `_X.`. */
  did: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[0-9A-Za-z+*#_.!-]+$/, "Use digits, +, letters and the pattern characters _ . ! * #"),
  /** Caller number, part of one, or a glob with * and ?. */
  callerPattern: z
    .string()
    .max(64)
    .regex(/^[0-9A-Za-z+*?#.()/ _@-]*$/, "Use digits, +, * and ?")
    .optional()
    .nullable(),
  priority: intRange(0, 1_000_000).default(100),
  destType: DestinationSchema.shape.destType,
  destId: DestinationIdSchema,
});

export const OutboundRouteSchema = z.object({
  name: lineText(100, 1),
  /** A prefix, a glob with * and ?, or a dialplan-style pattern such as `_0XXXXXXXXXX`. */
  pattern: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[0-9A-Za-z_+*?#.!-]+$/, "Use digits, +, and the pattern characters _ X Z N . ! * ?"),
  stripPrefix: intRange(0, 32).default(0),
  /** Dialled in front of the number, so dial characters only. */
  prepend: z
    .string()
    .max(32)
    .regex(/^[0-9+*#]*$/, "Use digits, +, * and #")
    .default(""),
  trunkIds: z.array(IdSchema).min(1).max(32),
  requiredPermission: z
    .enum(["localFixed", "mobile", "short444", "international"])
    .default("localFixed"),
  enabled: z.boolean().default(true),
});

export const RingGroupSchema = z.object({
  name: lineText(100, 1),
  number: z.string().regex(/^\d{2,6}$/),
  strategy: z.enum(["ringall", "linear"]).default("ringall"),
  ringSeconds: z.number().int().min(5).max(120).default(25),
  memberIds: z.array(IdSchema).max(500).default([]),
  unansweredDestType: DestinationSchema.shape.destType.optional().nullable(),
  unansweredDestId: DestinationIdSchema.optional(),
});

export const QueueSchema = z.object({
  name: lineText(100, 1),
  number: z.string().regex(/^\d{2,6}$/),
  strategy: z
    .enum([
      "ringall",
      "leastrecent",
      "fewestcalls",
      "rrmemory",
      "linear",
      "random",
    ])
    .default("rrmemory"),
  /** Seconds one agent rings. */
  memberTimeout: intRange(1, 3600).default(15),
  wrapup: intRange(0, 3600).default(5),
  /** Seconds a caller waits; 0 = no limit. */
  maxWait: intRange(0, 86_400).default(300),
  /** 0 = no limit. */
  maxCallers: intRange(0, 10_000).default(20),
  announceHoldtime: z.boolean().default(true),
  announcePosition: z.boolean().default(true),
  mohId: IdSchema.optional().nullable(),
  scheduleId: IdSchema.optional().nullable(),
  timeoutDestType: DestinationSchema.shape.destType.optional().nullable(),
  timeoutDestId: DestinationIdSchema.optional(),
  fullDestType: DestinationSchema.shape.destType.optional().nullable(),
  fullDestId: DestinationIdSchema.optional(),
  joinemptyDestType: DestinationSchema.shape.destType.optional().nullable(),
  joinemptyDestId: DestinationIdSchema.optional(),
  callbackEnabled: z.boolean().default(false),
  /** Announcement language; null = system default */
  language: z.enum(["tr", "en"]).optional().nullable(),
  /** Announcement voice/model; null = default voice. EMA is TR-only. */
  voice: z.preprocess(
    // "kokoro" (removed English model) may still come from a stored queue
    (v) => (v === "kokoro" ? null : v),
    z.enum(["female", "male", "ema-lightning"]).optional().nullable(),
  ),
  members: z
    .array(
      z.object({
        extensionId: IdSchema,
        penalty: intRange(0, 1000).default(0),
        paused: z.boolean().default(false),
      }),
    )
    .max(500)
    .default([]),
});

/** Hold-music class name: a label, shown in the panel and in flow settings. */
export const MohClassNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\x00-\x1f\x7f]*$/, "Control characters and line breaks are not allowed");

/** HH:MM on a 24h clock; 24:00 is allowed so a range can run to the end of the day. */
const ClockTime = z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/, "Use HH:MM (00:00-24:00)");

/**
 * An end before the start is a range that runs past midnight (22:00-06:00), and
 * 00:00-00:00 is the whole day. Any other range that ends where it starts has
 * no length the form could show, so it is a typing mistake.
 */
export const ScheduleRangeSchema = z
  .object({
    dayOfWeek: z.number().int().min(0).max(6),
    startTime: ClockTime,
    endTime: ClockTime,
    status: z.enum(["open", "lunch"]),
  })
  .refine((r) => r.startTime !== r.endTime || r.startTime === "00:00", {
    path: ["endTime"],
    message: "The end time must differ from the start time",
  });

export const ScheduleSchema = z.object({
  name: lineText(100, 1),
  timezone: lineText(64).default("Europe/Istanbul"),
  overrideMode: z.enum(["auto", "open", "closed"]).default("auto"),
  overrideUntil: z.string().datetime().optional().nullable(),
  ranges: z.array(ScheduleRangeSchema).max(500).default([]),
  openDestType: DestinationSchema.shape.destType.optional().nullable(),
  openDestId: DestinationIdSchema.optional(),
  lunchDestType: DestinationSchema.shape.destType.optional().nullable(),
  lunchDestId: DestinationIdSchema.optional(),
  closedDestType: DestinationSchema.shape.destType.optional().nullable(),
  closedDestId: DestinationIdSchema.optional(),
  holidayDestType: DestinationSchema.shape.destType.optional().nullable(),
  holidayDestId: DestinationIdSchema.optional(),
});

export const BlacklistSchema = z.object({
  /**
   * A number as people write it (digits, +, #, and the separators space - ( ) /),
   * or a glob with * and ?. Matching compares digits, so a pattern without any
   * digit either matches nothing or, as a bare *, every caller.
   */
  pattern: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[0-9+*?#()/ -]+$/, "Use digits, +, #, and * or ? as wildcards")
    .regex(/[0-9]/, "The pattern needs at least one digit"),
  direction: z.enum(["inbound", "outbound", "both"]).default("inbound"),
  note: freeText(1000).optional().nullable(),
});

export const WebhookSchema = z.object({
  url: z.string().url().max(2048),
  // A webhook without an event is never called.
  events: z
    .array(z.enum(["call.ringing", "call.answered", "call.ended", "call.missed"]))
    .min(1, "Choose at least one event"),
  active: z.boolean().default(true),
});

/** True when `tz` is an IANA time zone this runtime knows (e.g. Europe/Istanbul). */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const TimeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(isValidTimeZone, "Unknown time zone");

/** Addresses or networks, one per entry; they end up on permit=/deny= lines. */
const AddressListSchema = z.array(lineText(64)).max(1000);

export const SettingsSchema = z.object({
  companyName: lineText(200).default("MonoSIP"),
  defaultLocale: z.enum(["en", "tr"]).default("en"),
  recordingRetentionMonths: z.number().int().min(1).max(84).default(12),
  kvkkAnnouncementEnabled: z.boolean().default(true),
  kvkkPromptId: z.guid().optional().nullable(),
  /**
   * Default TTS voice/model for live IVR speech: female | male | ema-lightning.
   * Used when a node is left on system default and ttsVoiceApplyAll is on.
   * A voice set on the node itself always wins.
   */
  ttsVoice: lineText(40).default("female"),
  /** When true, system-default greetings use ttsVoice. An explicit node voice still wins. */
  ttsVoiceApplyAll: z.boolean().default(true),
  /**
   * Music-on-hold class played when a phone presses hold.
   * Empty uses the built-in tone. A name must match a class on the Hold music page.
   */
  holdMusicClass: lineText(100).optional().nullable(),
  /** How long dynamic IVR TTS WAV cache entries are kept (days). */
  ttsCacheRetentionDays: z.number().int().min(1).max(90).default(7),
  adminIpAllowlist: AddressListSchema.default([]),
  /** Empty = open (remote softphones). Non-empty = portal login only from these CIDRs. */
  portalIpAllowlist: AddressListSchema.default([]),
  /** Empty = no Asterisk ACL. Non-empty = only these CIDRs may REGISTER/INVITE (plus trunk hosts). */
  sipIpAllowlist: AddressListSchema.default([]),
  /** Permanent SIP denylist (deny= lines). */
  sipIpDenylist: AddressListSchema.default([]),
  securityLoginMaxRetry: z.number().int().min(3).max(50).default(8),
  securityLoginBanMinutes: z.number().int().min(1).max(1440).default(15),
  /** ISO country codes allowed for international outbound (e.g. TR,DE). Use ALL/INTL for unrestricted. */
  allowedCountries: z.array(lineText(16)).max(300).default(["TR"]),
  /** ISO country codes always blocked for international outbound (checked before allowlist). */
  blockedCountries: z.array(lineText(16)).max(300).default([]),
  dailySpendLimitMinutes: intRange(0, 10_000_000).default(1000),
  monthlySpendLimitMinutes: intRange(0, 10_000_000).default(20000),
  blockAnonymousInbound: z.boolean().default(true),
  maxOutboundPerHour: intRange(0, 1_000_000).default(60),
  emailFrom: lineText(255).optional().nullable(),
  smtpHost: lineText(255).optional().nullable(),
  smtpPort: PortSchema.optional().nullable(),
  smtpUser: lineText(255).optional().nullable(),
  smtpPassword: lineText(255).optional().nullable(),
  smtpTo: lineText(1000).optional().nullable(),
  recordingArchivePath: lineText(1024).optional().nullable(),
  /** sftp://user[:pass]@host[:port]/remote/path — optional remote archive */
  recordingArchiveSftp: lineText(1024).optional().nullable(),
  /** Public FQDN for the panel (e.g. pbx.example.com). Used for softphone URLs + Let's Encrypt. */
  hostname: lineText(253).optional().nullable(),
  /**
   * Discover the public WAN IPv4 via STUN for Asterisk external_signaling /
   * external_media when EXTERNAL_IP is unset or private (Docker NAT).
   */
  stunEnabled: z.boolean().default(true),
  /**
   * STUN servers as host:port (or stun:host:port). Empty → Google / Cloudflare defaults.
   */
  stunServers: z.array(lineText(253)).max(12).default([
    "stun.l.google.com:19302",
    "stun1.l.google.com:19302",
    "stun.cloudflare.com:3478",
  ]),
  /**
   * IANA time zone the whole PBX runs in: schedules, holidays, reports, nightly jobs
   * and every time shown in the admin panel and portal.
   */
  timezone: TimeZoneSchema.default("Europe/Istanbul"),
  /** Check the clock against NTP and warn when it drifts. */
  ntpEnabled: z.boolean().default(true),
  /** NTP servers (host or host:port), tried in order. */
  ntpServers: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(253)
        .regex(/^[^\x00-\x1f\x7f]*$/, "Control characters are not allowed"),
    )
    .max(6).default([
    "pool.ntp.org",
    "time.google.com",
    "time.cloudflare.com",
  ]),
  /** When true, obtain/renew Let's Encrypt certs for `hostname` and install them for nginx. */
  autoSsl: z.boolean().default(false),
  /** Contact email for ACME registration (defaults to admin email). */
  sslEmail: lineText(254).optional().nullable(),
  /** Last known SSL status — written by the cert job, not set by the UI directly. */
  sslStatus: z.enum(["none", "pending", "ok", "error"]).optional().nullable(),
  sslExpiresAt: lineText(64).optional().nullable(),
  sslLastCheckAt: lineText(64).optional().nullable(),
  sslLastError: freeText(4000).optional().nullable(),
});

/** A typed password: bounded so hashing stays cheap, and never a NUL. */
const LoginPassword = z.string().min(1).max(1024).regex(/^[^\x00]*$/, "Invalid character");

export const PortalLoginSchema = z.object({
  extension: lineText(32, 2),
  password: LoginPassword,
});

export const AdminLoginSchema = z.object({
  email: z.string().email().max(255),
  password: LoginPassword,
  totpCode: lineText(16).optional(),
});

export type ExtensionCreate = z.infer<typeof ExtensionCreateSchema>;
export type TrunkCreate = z.infer<typeof TrunkCreateSchema>;
export type QueueInput = z.infer<typeof QueueSchema>;
export type ScheduleInput = z.infer<typeof ScheduleSchema>;
export type Settings = z.infer<typeof SettingsSchema>;
