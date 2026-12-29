import { z } from "zod";
import { DestinationSchema } from "./destinations.js";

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
  name: z.string().min(1).max(100),
  email: z.string().email().optional().nullable(),
  portalEnabled: z.boolean().default(true),
  portalPassword: ExtensionPasswordSchema.optional(),
  recordingMode: z.enum(["off", "never", "always", "external", "on_demand"]).default("always"),
  recordingListenAllowed: z.boolean().default(true),
  outboundCli: z.string().optional().nullable(),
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
  destId: z.string().nullable(),
});

/**
 * Trunk text is interpolated into pjsip.conf lines; a CR/LF (or any control
 * character) would end the line and let the value inject extra config.
 */
const confLine = (s: z.ZodString) =>
  s.regex(/^[^\x00-\x1f\x7f]*$/, "Control characters and line breaks are not allowed");

export const TrunkCreateSchema = z.object({
  name: z.string().min(1).max(100),
  host: confLine(z.string().min(1)),
  port: z.number().int().default(5060),
  transport: z.enum(["udp", "tcp", "tls"]).default("udp"),
  authType: z.enum(["userpass", "ip"]).default("userpass"),
  username: confLine(z.string()).optional().nullable(),
  secret: confLine(z.string()).optional().nullable(),
  /** Number, display name, or Name <number>. Empty keeps the SIP username in From. */
  callerId: CallerIdSchema.optional().nullable(),
  /** SIP From domain / realm (defaults to host when empty). */
  fromDomain: confLine(z.string().max(255)).optional().nullable(),
  /** Optional outbound proxy host[:port]. */
  outboundProxy: confLine(z.string().max(255)).optional().nullable(),
  /** REGISTER toward the provider (userpass only). */
  register: z.boolean().default(true),
  codecs: z.array(z.string()).default(["ulaw", "alaw"]),
  maxChannels: z.number().int().min(1).max(100).default(10),
  /** Free-text: account #, DID list, support notes. */
  notes: z.string().max(2000).optional().nullable(),
  enabled: z.boolean().default(true),
});

export const InboundRouteSchema = z.object({
  did: z.string().min(1),
  callerPattern: z.string().optional().nullable(),
  priority: z.number().int().default(100),
  destType: DestinationSchema.shape.destType,
  destId: z.string().nullable(),
});

export const OutboundRouteSchema = z.object({
  name: z.string().min(1),
  pattern: z.string().min(1),
  stripPrefix: z.number().int().min(0).default(0),
  prepend: z.string().default(""),
  trunkIds: z.array(z.string()).min(1),
  requiredPermission: z
    .enum(["localFixed", "mobile", "short444", "international"])
    .default("localFixed"),
  enabled: z.boolean().default(true),
});

export const RingGroupSchema = z.object({
  name: z.string().min(1),
  number: z.string().regex(/^\d{2,6}$/),
  strategy: z.enum(["ringall", "linear"]).default("ringall"),
  ringSeconds: z.number().int().min(5).max(120).default(25),
  memberIds: z.array(z.string()).default([]),
  unansweredDestType: DestinationSchema.shape.destType.optional().nullable(),
  unansweredDestId: z.string().optional().nullable(),
});

export const QueueSchema = z.object({
  name: z.string().min(1),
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
  memberTimeout: z.number().int().default(15),
  wrapup: z.number().int().default(5),
  maxWait: z.number().int().default(300),
  maxCallers: z.number().int().default(20),
  announceHoldtime: z.boolean().default(true),
  announcePosition: z.boolean().default(true),
  mohId: z.string().optional().nullable(),
  scheduleId: z.string().optional().nullable(),
  timeoutDestType: DestinationSchema.shape.destType.optional().nullable(),
  timeoutDestId: z.string().optional().nullable(),
  fullDestType: DestinationSchema.shape.destType.optional().nullable(),
  fullDestId: z.string().optional().nullable(),
  joinemptyDestType: DestinationSchema.shape.destType.optional().nullable(),
  joinemptyDestId: z.string().optional().nullable(),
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
        extensionId: z.string(),
        penalty: z.number().int().default(0),
        paused: z.boolean().default(false),
      }),
    )
    .default([]),
});

/** HH:MM on a 24h clock; 24:00 is allowed so a range can run to the end of the day. */
const ClockTime = z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/, "Use HH:MM (00:00-24:00)");

export const ScheduleRangeSchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: ClockTime,
  endTime: ClockTime,
  status: z.enum(["open", "lunch"]),
});

export const ScheduleSchema = z.object({
  name: z.string().min(1),
  timezone: z.string().default("Europe/Istanbul"),
  overrideMode: z.enum(["auto", "open", "closed"]).default("auto"),
  overrideUntil: z.string().datetime().optional().nullable(),
  ranges: z.array(ScheduleRangeSchema).default([]),
  openDestType: DestinationSchema.shape.destType.optional().nullable(),
  openDestId: z.string().optional().nullable(),
  lunchDestType: DestinationSchema.shape.destType.optional().nullable(),
  lunchDestId: z.string().optional().nullable(),
  closedDestType: DestinationSchema.shape.destType.optional().nullable(),
  closedDestId: z.string().optional().nullable(),
  holidayDestType: DestinationSchema.shape.destType.optional().nullable(),
  holidayDestId: z.string().optional().nullable(),
});

export const BlacklistSchema = z.object({
  pattern: z.string().min(1),
  direction: z.enum(["inbound", "outbound", "both"]).default("inbound"),
  note: z.string().optional().nullable(),
});

export const WebhookSchema = z.object({
  url: z.string().url(),
  events: z.array(
    z.enum(["call.ringing", "call.answered", "call.ended", "call.missed"]),
  ),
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

export const SettingsSchema = z.object({
  companyName: z.string().default("MonoSIP"),
  defaultLocale: z.enum(["en", "tr"]).default("en"),
  recordingRetentionMonths: z.number().int().min(1).max(84).default(12),
  kvkkAnnouncementEnabled: z.boolean().default(true),
  kvkkPromptId: z.guid().optional().nullable(),
  /**
   * Default TTS voice/model for live IVR speech: female | male | ema-lightning.
   * Used when a node is left on system default and ttsVoiceApplyAll is on.
   * A voice set on the node itself always wins.
   */
  ttsVoice: z.string().max(40).default("female"),
  /** When true, system-default greetings use ttsVoice. An explicit node voice still wins. */
  ttsVoiceApplyAll: z.boolean().default(true),
  /**
   * Music-on-hold class played when a phone presses hold.
   * Empty uses the built-in tone. A name must match a class on the Hold music page.
   */
  holdMusicClass: z.string().max(64).optional().nullable(),
  /** How long dynamic IVR TTS WAV cache entries are kept (days). */
  ttsCacheRetentionDays: z.number().int().min(1).max(90).default(7),
  adminIpAllowlist: z.array(z.string()).default([]),
  /** Empty = open (remote softphones). Non-empty = portal login only from these CIDRs. */
  portalIpAllowlist: z.array(z.string()).default([]),
  /** Empty = no Asterisk ACL. Non-empty = only these CIDRs may REGISTER/INVITE (plus trunk hosts). */
  sipIpAllowlist: z.array(z.string()).default([]),
  /** Permanent SIP denylist (deny= lines). */
  sipIpDenylist: z.array(z.string()).default([]),
  securityLoginMaxRetry: z.number().int().min(3).max(50).default(8),
  securityLoginBanMinutes: z.number().int().min(1).max(1440).default(15),
  /** ISO country codes allowed for international outbound (e.g. TR,DE). Use ALL/INTL for unrestricted. */
  allowedCountries: z.array(z.string()).default(["TR"]),
  /** ISO country codes always blocked for international outbound (checked before allowlist). */
  blockedCountries: z.array(z.string()).default([]),
  dailySpendLimitMinutes: z.number().int().default(1000),
  monthlySpendLimitMinutes: z.number().int().default(20000),
  blockAnonymousInbound: z.boolean().default(true),
  maxOutboundPerHour: z.number().int().default(60),
  emailFrom: z.string().optional().nullable(),
  smtpHost: z.string().optional().nullable(),
  smtpPort: z.number().int().optional().nullable(),
  smtpUser: z.string().optional().nullable(),
  smtpPassword: z.string().optional().nullable(),
  smtpTo: z.string().optional().nullable(),
  recordingArchivePath: z.string().optional().nullable(),
  /** sftp://user[:pass]@host[:port]/remote/path — optional remote archive */
  recordingArchiveSftp: z.string().optional().nullable(),
  /** Public FQDN for the panel (e.g. pbx.example.com). Used for softphone URLs + Let's Encrypt. */
  hostname: z.string().max(253).optional().nullable(),
  /**
   * Discover the public WAN IPv4 via STUN for Asterisk external_signaling /
   * external_media when EXTERNAL_IP is unset or private (Docker NAT).
   */
  stunEnabled: z.boolean().default(true),
  /**
   * STUN servers as host:port (or stun:host:port). Empty → Google / Cloudflare defaults.
   */
  stunServers: z.array(z.string().max(253)).max(12).default([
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
  ntpServers: z.array(z.string().trim().min(1).max(253)).max(6).default([
    "pool.ntp.org",
    "time.google.com",
    "time.cloudflare.com",
  ]),
  /** When true, obtain/renew Let's Encrypt certs for `hostname` and install them for nginx. */
  autoSsl: z.boolean().default(false),
  /** Contact email for ACME registration (defaults to admin email). */
  sslEmail: z.string().max(254).optional().nullable(),
  /** Last known SSL status — written by the cert job, not set by the UI directly. */
  sslStatus: z.enum(["none", "pending", "ok", "error"]).optional().nullable(),
  sslExpiresAt: z.string().optional().nullable(),
  sslLastCheckAt: z.string().optional().nullable(),
  sslLastError: z.string().optional().nullable(),
});

export const PortalLoginSchema = z.object({
  extension: z.string().min(2),
  password: z.string().min(1),
});

export const AdminLoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  totpCode: z.string().optional(),
});

export type ExtensionCreate = z.infer<typeof ExtensionCreateSchema>;
export type TrunkCreate = z.infer<typeof TrunkCreateSchema>;
export type QueueInput = z.infer<typeof QueueSchema>;
export type ScheduleInput = z.infer<typeof ScheduleSchema>;
export type Settings = z.infer<typeof SettingsSchema>;
