import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Challenge = { type: string; token: string };
type AutoOpts = {
  csr: Buffer;
  email: string;
  challengePriority: string[];
  challengeCreateFn: (authz: unknown, c: Challenge, keyAuth: string) => Promise<void>;
  challengeRemoveFn: (authz: unknown, c: Challenge) => Promise<void>;
};

const h = vi.hoisted(() => ({
  row: null as { id: number; data: unknown } | null,
  failWrites: false,
  updates: 0,
  inserts: 0,
  clientOpts: [] as Array<{ directoryUrl: string; accountKey: Buffer }>,
  createAccount: vi.fn(),
  auto: vi.fn(),
}));

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => (h.row ? [h.row] : []) }) }),
    update: () => ({
      set: (v: { data: unknown }) => ({
        where: async () => {
          if (h.failWrites) throw new Error("db write failed");
          h.updates++;
          h.row = { id: 1, data: v.data };
        },
      }),
    }),
    insert: () => ({
      values: async (v: { id: number; data: unknown }) => {
        if (h.failWrites) throw new Error("db write failed");
        h.inserts++;
        h.row = v;
      },
    }),
  },
}));

vi.mock("acme-client", async (importActual) => {
  const actual = await importActual<typeof import("acme-client")>();
  class Client {
    constructor(opts: { directoryUrl: string; accountKey: Buffer }) {
      h.clientOpts.push(opts);
    }
    createAccount(...a: unknown[]) {
      return h.createAccount(...a);
    }
    auto(...a: unknown[]) {
      return h.auto(...a);
    }
  }
  return { ...actual, Client };
});

import * as acme from "acme-client";
import { config } from "../config.js";
import {
  certsDir,
  checkAndRenewIfNeeded,
  getHttp01Challenge,
  getSslStatus,
  issueOrRenewCertificate,
  readInstalledCertExpiry,
  readInstalledCertExpiryFor,
} from "./ssl-certs.js";

/** Self-signed EC cert for pbx.example.com, valid until 2036-12-25T22:01:45Z. */
const PBX_CERT = `-----BEGIN CERTIFICATE-----
MIIBhDCCASqgAwIBAgIUPzVKxLSnj/6lzdcs0ZLL8tqMDUEwCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPcGJ4LmV4YW1wbGUuY29tMB4XDTI2MTIyODIyMDE0NVoXDTM2
MTIyNTIyMDE0NVowGjEYMBYGA1UEAwwPcGJ4LmV4YW1wbGUuY29tMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEl3R0plqD0/XwHY0vRDzxOH6stA/ErYP0kuz0TyDY
KOUpaWJZys6MaRci/7VXtfaeWnEkBmOj6LVTCbD084vaxqNOMEwwHQYDVR0OBBYE
FKScxQXxRyh6B42JOZxQ1P2EmH2CMA8GA1UdEwEB/wQFMAMBAf8wGgYDVR0RBBMw
EYIPcGJ4LmV4YW1wbGUuY29tMAoGCCqGSM49BAMCA0gAMEUCIHHKlaNFR0UEUyOa
JugXbyJyCYDW2ygz5/6XRFaxH628AiEAjIOm/K7DH21JbBMNt/pJ58CNwMzPfTz2
rmBeMDY5sVI=
-----END CERTIFICATE-----
`;
const PBX_EXPIRY = "2036-12-25T22:01:45.000Z";

/** Self-signed EC cert for localhost (the kind the image ships), same validity. */
const LOCALHOST_CERT = `-----BEGIN CERTIFICATE-----
MIIBcTCCARigAwIBAgIUGnps069/MAVFF2l3+LHQluXBN+QwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyODIyMDE0NVoXDTM2MTIyNTIy
MDE0NVowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE2VyqGLTwwNsNaocahWTEu7LW6eP2fWGvInkn8Mb0cg3/3Bz8GvTSdy+v
n3c1YmjKmf6aD+J3XwQgwWBe+F3taaNIMEYwHQYDVR0OBBYEFKg4vbkJ9DNdGvPz
iyVQqoltGrzVMA8GA1UdEwEB/wQFMAMBAf8wFAYDVR0RBA0wC4IJbG9jYWxob3N0
MAoGCCqGSM49BAMCA0cAMEQCIGDLHoXpevVTyH/DOU3SDoKb8YFkgaKNl4Z0NQqX
Oz6XAiA8Xv98YEYgsCas14cm71CTalUoOYJY86QqizXn8dgf9g==
-----END CERTIFICATE-----
`;

const DAY = 24 * 60 * 60 * 1000;
const NOW_FAR = new Date("2030-01-01T00:00:00Z"); // cert has years left
const NOW_NEAR = new Date(Date.parse(PBX_EXPIRY) - 10 * DAY); // inside the 30-day window

let dir: string;
let accountKey: Buffer;
const savedEnv = { CERTS_DIR: process.env.CERTS_DIR, ACME: process.env.ACME_DIRECTORY_URL };
const savedEmail = config.adminEmail;

function settings(data: Record<string, unknown>) {
  h.row = { id: 1, data };
}
const data = () => (h.row?.data ?? {}) as Record<string, unknown>;

/** Default ACME flow: answer one http-01 challenge, then return `cert`. */
function autoIssues(cert: string) {
  h.auto.mockImplementation(async (o: AutoOpts) => {
    const c = { type: "http-01", token: "tok-1" };
    await o.challengeCreateFn({}, c, "key-auth-1");
    expect(getHttp01Challenge("tok-1")).toBe("key-auth-1");
    await o.challengeRemoveFn({}, c);
    expect(getHttp01Challenge("tok-1")).toBeUndefined();
    return cert;
  });
}

beforeAll(async () => {
  accountKey = await acme.crypto.createPrivateKey();
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ssl-cov-"));
  process.env.CERTS_DIR = `${dir}/`;
  delete process.env.ACME_DIRECTORY_URL;
  await writeFile(join(dir, "acme-account.pem"), accountKey);
  h.row = null;
  h.failWrites = false;
  h.updates = 0;
  h.inserts = 0;
  h.clientOpts = [];
  h.createAccount.mockReset().mockResolvedValue({});
  h.auto.mockReset();
  config.adminEmail = "ops@example.org";
  vi.useFakeTimers({ now: NOW_FAR, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

afterAll(() => {
  if (savedEnv.CERTS_DIR === undefined) delete process.env.CERTS_DIR;
  else process.env.CERTS_DIR = savedEnv.CERTS_DIR;
  if (savedEnv.ACME === undefined) delete process.env.ACME_DIRECTORY_URL;
  else process.env.ACME_DIRECTORY_URL = savedEnv.ACME;
  config.adminEmail = savedEmail;
});

describe("certsDir", () => {
  it("strips a trailing slash from CERTS_DIR", () => {
    expect(certsDir()).toBe(dir);
  });

  it("defaults to docker/nginx/certs relative to the API cwd", () => {
    delete process.env.CERTS_DIR;
    expect(certsDir()).toBe(join(process.cwd(), "../../docker/nginx/certs"));
  });
});

describe("installed cert", () => {
  it("returns null when no cert is on disk", async () => {
    expect(await readInstalledCertExpiry()).toBeNull();
    expect(await readInstalledCertExpiryFor("pbx.example.com")).toBeNull();
  });

  it("reads the expiry, but only for the hostname the cert covers", async () => {
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    expect((await readInstalledCertExpiry())?.toISOString()).toBe(PBX_EXPIRY);
    expect((await readInstalledCertExpiryFor("pbx.example.com"))?.toISOString()).toBe(PBX_EXPIRY);
    expect(await readInstalledCertExpiryFor("other.example.com")).toBeNull();
  });

  it("returns null for a garbage cert file", async () => {
    await writeFile(join(dir, "cert.pem"), "not a cert");
    expect(await readInstalledCertExpiry()).toBeNull();
    expect(await readInstalledCertExpiryFor("pbx.example.com")).toBeNull();
  });
});

describe("getSslStatus", () => {
  it("reports none with no settings row", async () => {
    expect(await getSslStatus()).toEqual({
      hostname: null,
      autoSsl: false,
      status: "none",
      expiresAt: null,
      lastCheckAt: null,
      lastError: null,
      daysRemaining: null,
    });
  });

  it("prefers the settings-tracked expiry", async () => {
    settings({
      hostname: " pbx.example.com ",
      autoSsl: true,
      sslStatus: "ok",
      sslExpiresAt: "2030-01-11T00:00:00.000Z",
      sslLastCheckAt: "2029-12-31T00:00:00.000Z",
      sslLastError: "old",
    });
    expect(await getSslStatus()).toEqual({
      hostname: "pbx.example.com",
      autoSsl: true,
      status: "ok",
      expiresAt: "2030-01-11T00:00:00.000Z",
      lastCheckAt: "2029-12-31T00:00:00.000Z",
      lastError: "old",
      daysRemaining: 10,
    });
  });

  it("falls back to the on-disk cert for the hostname when the stored expiry is bad", async () => {
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    settings({ hostname: "PBX.example.com.", autoSsl: true, sslExpiresAt: "garbage", sslStatus: null });
    const s = await getSslStatus();
    expect(s.expiresAt).toBe(PBX_EXPIRY);
    expect(s.status).toBe("none");
    expect(s.daysRemaining).toBe(Math.floor((Date.parse(PBX_EXPIRY) - NOW_FAR.getTime()) / DAY));
  });

  it("ignores the on-disk cert when auto-SSL is off and hides a bad stored expiry", async () => {
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    settings({ hostname: "pbx.example.com", autoSsl: false, sslExpiresAt: "garbage" });
    const s = await getSslStatus();
    expect(s.expiresAt).toBeNull();
    expect(s.daysRemaining).toBeNull();
  });

  it("ignores the shipped localhost cert for a real hostname (no hostname set either)", async () => {
    await writeFile(join(dir, "cert.pem"), LOCALHOST_CERT);
    settings({ hostname: "pbx.example.com", autoSsl: true });
    expect((await getSslStatus()).expiresAt).toBeNull();
    settings({ autoSsl: true });
    const s = await getSslStatus();
    expect(s.hostname).toBeNull();
    expect(s.expiresAt).toBeNull();
  });
});

describe("issueOrRenewCertificate", () => {
  it("records 'none' and refuses when auto-SSL is off (inserting the settings row)", async () => {
    const r = await issueOrRenewCertificate();
    expect(r).toEqual({ ok: false, error: "Automatic SSL is disabled" });
    expect(h.inserts).toBe(1);
    expect(data()).toMatchObject({ sslStatus: "none", sslLastError: null, sslLastCheckAt: NOW_FAR.toISOString() });
    expect(h.auto).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "localhost", "LOCALHOST."])("refuses hostname %j", async (hostname) => {
    settings({ autoSsl: true, hostname });
    const r = await issueOrRenewCertificate();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/public hostname/);
    expect(h.updates).toBe(1);
    expect(data()).toMatchObject({ sslStatus: "error", sslLastError: r.error });
  });

  it("keeps a valid installed cert without contacting ACME", async () => {
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    settings({ autoSsl: true, hostname: "pbx.example.com", sslLastError: "x" });
    const r = await issueOrRenewCertificate();
    expect(r).toEqual({ ok: true, expiresAt: PBX_EXPIRY });
    expect(data()).toMatchObject({ sslStatus: "ok", sslExpiresAt: PBX_EXPIRY, sslLastError: null });
    expect(h.clientOpts).toHaveLength(0);
  });

  it("issues a certificate: answers http-01, writes cert/key, records ok", async () => {
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    settings({ autoSsl: true, hostname: "Pbx.Example.com", sslEmail: " certs@example.net " });
    process.env.ACME_DIRECTORY_URL = " https://acme.test/dir ";
    autoIssues(PBX_CERT);

    const r = await issueOrRenewCertificate({ force: true });

    expect(r).toEqual({ ok: true, expiresAt: PBX_EXPIRY });
    expect(h.clientOpts[0]?.directoryUrl).toBe("https://acme.test/dir");
    expect(h.clientOpts[0]?.accountKey.equals(accountKey)).toBe(true);
    expect(h.createAccount).toHaveBeenCalledWith({
      termsOfServiceAgreed: true,
      contact: ["mailto:certs@example.net"],
    });
    const autoOpts = h.auto.mock.calls[0]?.[0] as AutoOpts;
    expect(autoOpts.email).toBe("certs@example.net");
    expect(autoOpts.challengePriority).toEqual(["http-01"]);
    const csr = acme.crypto.readCsrDomains(autoOpts.csr);
    expect(csr.commonName).toBe("pbx.example.com");

    expect(await readFile(join(dir, "cert.pem"), "utf8")).toBe(PBX_CERT);
    const key = await readFile(join(dir, "key.pem"), "utf8");
    expect(key).toContain("PRIVATE KEY");
    expect((await stat(join(dir, "key.pem"))).mode & 0o777).toBe(0o600);
    expect(data()).toMatchObject({ sslStatus: "ok", sslExpiresAt: PBX_EXPIRY, sslLastError: null });
  });

  it("renews a cert near expiry, creating the account key and certs dir, using the admin email", async () => {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    vi.setSystemTime(NOW_NEAR);
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    autoIssues(PBX_CERT);

    const r = await issueOrRenewCertificate();

    expect(r.ok).toBe(true);
    expect(h.clientOpts[0]?.directoryUrl).toBe(acme.directory.letsencrypt.production);
    const created = await readFile(join(dir, "acme-account.pem"));
    expect(created.toString()).toContain("PRIVATE KEY");
    expect((await stat(join(dir, "acme-account.pem"))).mode & 0o777).toBe(0o600);
    expect(h.createAccount.mock.calls[0]?.[0]).toMatchObject({ contact: ["mailto:ops@example.org"] });
  });

  it("falls back to admin@example.com and a 90-day expiry when the issued PEM cannot be parsed", async () => {
    config.adminEmail = "";
    settings({ autoSsl: true, hostname: "pbx.example.com", sslEmail: "   " });
    autoIssues("garbage");
    const r = await issueOrRenewCertificate();
    const expected = new Date(NOW_FAR.getTime() + 90 * DAY).toISOString();
    expect(r).toEqual({ ok: true, expiresAt: expected });
    expect((h.auto.mock.calls[0]?.[0] as AutoOpts).email).toBe("admin@example.com");
  });

  it("tolerates an ACME account that already exists", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.createAccount.mockRejectedValue(new Error("Account already exists"));
    autoIssues(PBX_CERT);
    expect((await issueOrRenewCertificate()).ok).toBe(true);
  });

  it("records other account errors as an SSL error", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.createAccount.mockRejectedValue(new Error("rate limited"));
    const r = await issueOrRenewCertificate();
    expect(r).toEqual({ ok: false, error: "rate limited" });
    expect(h.auto).not.toHaveBeenCalled();
    expect(data()).toMatchObject({ sslStatus: "error", sslLastError: "rate limited" });
  });

  it("treats an account error without a message as fatal", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.createAccount.mockRejectedValue({});
    const r = await issueOrRenewCertificate();
    expect(r).toEqual({ ok: false, error: "[object Object]" });
  });

  it("rejects non-http-01 challenges and truncates the stored error", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.auto.mockImplementation(async (o: AutoOpts) => {
      await o.challengeCreateFn({}, { type: "dns-01", token: "t" }, "k");
      return PBX_CERT;
    });
    const r = await issueOrRenewCertificate();
    expect(r).toEqual({ ok: false, error: "Unsupported challenge dns-01" });
    expect(getHttp01Challenge("t")).toBeUndefined();

    h.auto.mockReset().mockRejectedValue(new Error("x".repeat(800)));
    const r2 = await issueOrRenewCertificate();
    expect(r2.error).toHaveLength(800);
    expect(String(data().sslLastError)).toHaveLength(500);
  });

  it("stringifies a non-Error throw", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.auto.mockRejectedValue("boom");
    expect(await issueOrRenewCertificate()).toEqual({ ok: false, error: "boom" });
  });

  it("returns (does not reject) when ACME throws null / undefined, and frees the lock", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.createAccount.mockRejectedValue(null);
    expect(await issueOrRenewCertificate()).toEqual({ ok: false, error: "null" });
    h.createAccount.mockResolvedValue({});
    h.auto.mockRejectedValue(undefined);
    expect(await issueOrRenewCertificate()).toEqual({ ok: false, error: "undefined" });
    expect(data()).toMatchObject({ sslStatus: "error", sslLastError: "undefined" });
  });

  it("returns a generic error for a throw that cannot be stringified", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.auto.mockRejectedValue(Object.create(null));
    expect(await issueOrRenewCertificate()).toEqual({ ok: false, error: "Unknown error" });
  });

  it("frees the lock even when the error path itself throws", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.auto.mockRejectedValue(new Error("acme down"));
    vi.mocked(console.warn).mockImplementationOnce(() => {
      throw new Error("log sink broken");
    });
    await expect(issueOrRenewCertificate()).rejects.toThrow("log sink broken");
    expect((await issueOrRenewCertificate()).error).toBe("acme down");
  });

  it("still returns the error when recording it fails", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    h.failWrites = true;
    const r = await issueOrRenewCertificate();
    expect(r).toEqual({ ok: false, error: "db write failed" });
    expect(console.warn).toHaveBeenCalledWith("[ssl]", "db write failed");
  });

  it("rejects an unparseable account key", async () => {
    await writeFile(join(dir, "acme-account.pem"), "not a key");
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    const r = await issueOrRenewCertificate();
    expect(r.ok).toBe(false);
    expect(h.clientOpts).toHaveLength(0);
    expect(data()).toMatchObject({ sslStatus: "error" });
  });

  it("allows only one run at a time and frees the lock afterwards", async () => {
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    let finish!: (cert: string) => void;
    h.auto.mockReturnValue(new Promise<string>((r) => (finish = r)));
    const first = issueOrRenewCertificate();
    expect(await issueOrRenewCertificate()).toEqual({ ok: false, error: "SSL job already running" });
    await vi.waitFor(() => expect(h.auto).toHaveBeenCalled());
    expect(data()).toMatchObject({ sslStatus: "pending" });
    finish(PBX_CERT);
    expect((await first).ok).toBe(true);
    // lock released: the next call runs (and is refused for a real reason)
    settings({ autoSsl: false });
    expect((await issueOrRenewCertificate()).error).toBe("Automatic SSL is disabled");
  });
});

describe("checkAndRenewIfNeeded", () => {
  it("does nothing when auto-SSL is off or the hostname is local", async () => {
    await checkAndRenewIfNeeded();
    settings({ autoSsl: true, hostname: "localhost" });
    await checkAndRenewIfNeeded();
    settings({ autoSsl: true });
    await checkAndRenewIfNeeded();
    expect(h.updates + h.inserts).toBe(0);
    expect(h.auto).not.toHaveBeenCalled();
  });

  it("records ok for a valid cert without renewing", async () => {
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    settings({ autoSsl: true, hostname: "pbx.example.com", sslStatus: "error", sslLastError: "x" });
    await checkAndRenewIfNeeded();
    expect(data()).toMatchObject({ sslStatus: "ok", sslExpiresAt: PBX_EXPIRY, sslLastError: null });
    expect(h.auto).not.toHaveBeenCalled();
  });

  it("renews a cert near expiry", async () => {
    await writeFile(join(dir, "cert.pem"), PBX_CERT);
    vi.setSystemTime(NOW_NEAR);
    settings({ autoSsl: true, hostname: "pbx.example.com" });
    autoIssues(PBX_CERT);
    await checkAndRenewIfNeeded();
    expect(h.auto).toHaveBeenCalledTimes(1);
  });

  it("issues when only another host's cert is on disk, ignoring the stored expiry", async () => {
    await writeFile(join(dir, "cert.pem"), LOCALHOST_CERT);
    settings({ autoSsl: true, hostname: "pbx.example.com", sslExpiresAt: "2035-01-01T00:00:00.000Z" });
    autoIssues(PBX_CERT);
    await checkAndRenewIfNeeded();
    expect(h.auto).toHaveBeenCalledTimes(1);
    expect(data()).toMatchObject({ sslStatus: "ok", sslExpiresAt: PBX_EXPIRY });
  });
});
