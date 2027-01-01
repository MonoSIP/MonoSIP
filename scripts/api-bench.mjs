/**
 * API latency benchmark against a running MonoSIP.
 *
 *   BASE_URL=http://localhost:3000 ADMIN_PASSWORD=… node scripts/api-bench.mjs
 *
 * Each endpoint is called REQUESTS times one after another (latency without
 * queueing) and then with CONCURRENCY in flight (latency under load). Prints a
 * table and exits 1 when an endpoint's p95 is over its budget:
 *   - BUDGET_MS (300) for reads a page waits on before it can show anything,
 *   - HEAVY_BUDGET_MS (1500) for exports and reports a user asked for explicitly.
 * Env: REQUESTS (60), CONCURRENCY (8), PORTAL_EXT/PORTAL_PASS, JSON=path for the raw numbers.
 */
import { writeFileSync } from "node:fs";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@example.com";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "Admin123!";
const PORTAL_EXT = process.env.PORTAL_EXT ?? "101";
const PORTAL_PASS = process.env.PORTAL_PASS ?? `portal${PORTAL_EXT}`;
const REQUESTS = Number(process.env.REQUESTS ?? 60);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 8);
const BUDGET_MS = Number(process.env.BUDGET_MS ?? 300);
const HEAVY_BUDGET_MS = Number(process.env.HEAVY_BUDGET_MS ?? 1500);

async function login(path, body) {
  const r = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} → ${r.status} ${await r.text()}`);
  return (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
}

const admin = await login("/api/v1/admin/auth/login", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
const portal = await login("/api/v1/auth/login", { extension: PORTAL_EXT, password: PORTAL_PASS }).catch(() => null);

const day = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const range = `from=${iso(Date.now() - 30 * day)}&to=${iso(Date.now())}`;

/** [label, path, cookie, heavy?] */
const targets = [
  ["health", "/api/v1/health", ""],
  ["auth/me", "/api/v1/auth/me", admin],
  ["extensions", "/api/v1/admin/extensions", admin],
  ["ring-groups", "/api/v1/admin/ring-groups", admin],
  ["queues", "/api/v1/admin/queues", admin],
  ["schedules", "/api/v1/admin/schedules", admin],
  ["flows", "/api/v1/admin/flows", admin],
  ["trunks", "/api/v1/admin/trunks", admin],
  ["routes inbound", "/api/v1/admin/routes/inbound", admin],
  ["blacklist", "/api/v1/admin/blacklist", admin],
  ["devices", "/api/v1/admin/devices", admin],
  ["settings", "/api/v1/admin/settings", admin],
  ["live calls", "/api/v1/admin/live/calls", admin],
  ["cdr first page", "/api/v1/admin/cdr?page=1&pageSize=50", admin],
  ["cdr deep page", "/api/v1/admin/cdr?page=400&pageSize=50", admin],
  ["cdr by number", "/api/v1/admin/cdr?number=5321&page=1&pageSize=50", admin],
  ["cdr by caller", "/api/v1/admin/cdr?caller=101&page=1&pageSize=50", admin],
  ["cdr by disposition", "/api/v1/admin/cdr?disposition=NOANSWER&page=1&pageSize=50", admin],
  ["cdr last 30 days", `/api/v1/admin/cdr?${range}&page=1&pageSize=50`, admin],
  ["cdr default (no paging)", "/api/v1/admin/cdr", admin],
  ["missed calls", "/api/v1/admin/missed-calls", admin],
  ["recordings", "/api/v1/admin/recordings", admin],
  ["audit log", "/api/v1/admin/audit-log", admin],
  ["security status", "/api/v1/admin/security/status", admin],
  ["report summary", `/api/v1/admin/reports/summary?${range}`, admin, true],
  ["report extensions", `/api/v1/admin/reports/extensions?${range}`, admin, true],
  ["report queues", `/api/v1/admin/reports/queues?${range}`, admin, true],
  ["report ivr", `/api/v1/admin/reports/ivr?${range}`, admin, true],
  ["report quality", `/api/v1/admin/reports/quality?${range}`, admin, true],
  ["cdr export", `/api/v1/admin/cdr/export?${range}`, admin, true],
  ["extensions export", "/api/v1/admin/extensions/export", admin, true],
  ...(portal
    ? [
        ["portal me", "/api/v1/me", portal],
        ["portal calls", "/api/v1/me/calls", portal],
        ["portal directory", "/api/v1/me/directory", portal],
        ["portal recordings", "/api/v1/me/recordings", portal],
        ["portal missed", "/api/v1/me/missed-calls", portal],
        ["portal voicemails", "/api/v1/me/voicemails", portal],
      ]
    : []),
];

async function once(path, cookie) {
  const t0 = performance.now();
  const r = await fetch(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });
  const body = await r.arrayBuffer();
  return { ms: performance.now() - t0, status: r.status, bytes: body.byteLength };
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

async function measure(path, cookie, total, parallel) {
  const times = [];
  let status = 0;
  let bytes = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next++ < total) {
        const r = await once(path, cookie);
        times.push(r.ms);
        status = r.status;
        bytes = r.bytes;
      }
    }),
  );
  times.sort((a, b) => a - b);
  return { p50: Math.round(pct(times, 50)), p95: Math.round(pct(times, 95)), p99: Math.round(pct(times, 99)), max: Math.round(times.at(-1)), status, kb: Math.round(bytes / 1024) };
}

const rows = [];
for (const [label, path, cookie, heavy] of targets) {
  await once(path, cookie); // warm-up, not counted
  const n = heavy ? Math.max(10, Math.round(REQUESTS / 4)) : REQUESTS;
  const serial = await measure(path, cookie, n, 1);
  const loaded = await measure(path, cookie, n, CONCURRENCY);
  const budget = heavy ? HEAVY_BUDGET_MS : BUDGET_MS;
  rows.push({
    endpoint: label,
    status: serial.status,
    kb: serial.kb,
    p50: serial.p50,
    p95: serial.p95,
    p99: serial.p99,
    [`p50@${CONCURRENCY}`]: loaded.p50,
    [`p95@${CONCURRENCY}`]: loaded.p95,
    [`p99@${CONCURRENCY}`]: loaded.p99,
    budget,
    ok: serial.status < 400 && serial.p95 <= budget && loaded.p95 <= budget * 2,
  });
}

console.table(rows);
if (process.env.JSON) writeFileSync(process.env.JSON, JSON.stringify({ base: BASE, at: new Date().toISOString(), requests: REQUESTS, concurrency: CONCURRENCY, rows }, null, 2));
const slow = rows.filter((r) => !r.ok);
console.log(slow.length ? `OVER BUDGET: ${slow.map((r) => r.endpoint).join(", ")}` : `all ${rows.length} endpoints within budget`);
process.exitCode = slow.length ? 1 : 0;
