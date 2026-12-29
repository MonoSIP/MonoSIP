import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * config.ts is evaluated once at import, from the environment. Each case
 * stubs the env, re-imports a fresh copy and checks the derived values.
 */

async function load(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string);
  vi.resetModules();
  return import("./config.js");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const CLEAR = {
  API_PORT: undefined,
  ASTERISK_ARI_URL: undefined,
  MONOSIP_INTERNAL_API_URL: undefined,
  MONOSIP_TURNS_ON_443: undefined,
  TURN_SECRET: undefined,
  TURN_REALM: undefined,
  EXTERNAL_IP: undefined,
  MONOSIP_TRUSTED_PROXY_CIDRS: undefined,
};

describe("config", () => {
  it("fills MONOSIP_* from a legacy DSIP_* variable but never overrides an explicit one", async () => {
    await load({
      ...CLEAR,
      DSIP_TEST_ALIAS_ONLY: "legacy",
      DSIP_TEST_ALIAS_BOTH: "legacy",
      MONOSIP_TEST_ALIAS_BOTH: "explicit",
      MONOSIP_TEST_ALIAS_ONLY: undefined,
    });
    expect(process.env.MONOSIP_TEST_ALIAS_ONLY).toBe("legacy");
    expect(process.env.MONOSIP_TEST_ALIAS_BOTH).toBe("explicit");
    delete process.env.MONOSIP_TEST_ALIAS_ONLY;
  });

  it("uses safe defaults when nothing is set", async () => {
    const { config, DEFAULT_ADMIN_PASSWORD } = await load({
      ...CLEAR,
      ADMIN_PASSWORD: undefined,
      ADMIN_EMAIL: undefined,
    });
    expect(config.port).toBe(3000);
    expect(config.adminPassword).toBe(DEFAULT_ADMIN_PASSWORD);
    expect(config.adminEmail).toBe("admin@example.com");
    expect(config.trustedProxyCidrs).toEqual(["172.16.0.0/12", "127.0.0.1/32", "::1/128"]);
    expect(config.internalApiUrl).toBe("http://127.0.0.1:3000");
    expect(config.turnSecret).toBe("");
    expect(config.turnsOn443).toBe(false);
    expect(config.externalIp).toBe("");
  });

  it("warns loudly about a loopback EXTERNAL_IP but keeps the operator's value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { config } = await load({ ...CLEAR, EXTERNAL_IP: " 127.0.0.1 " });
    expect(config.externalIp).toBe("127.0.0.1");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EXTERNAL_IP=127.0.0.1 is loopback"));
  });

  it("stays quiet for a routable EXTERNAL_IP", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { config } = await load({ ...CLEAR, EXTERNAL_IP: "203.0.113.10" });
    expect(config.externalIp).toBe("203.0.113.10");
    expect(warn).not.toHaveBeenCalled();
  });

  it("points Asterisk hooks at the api service when Asterisk runs in its own container", async () => {
    const { config } = await load({ ...CLEAR, ASTERISK_ARI_URL: "http://asterisk:8088" });
    expect(config.internalApiUrl).toBe("http://api:3000");
  });

  it("keeps loopback hooks on the configured API port, and honours an explicit URL", async () => {
    expect((await load({ ...CLEAR, ASTERISK_ARI_URL: "http://localhost:8088", API_PORT: "4100" })).config.internalApiUrl).toBe(
      "http://127.0.0.1:4100",
    );
    expect((await load({ ...CLEAR, MONOSIP_INTERNAL_API_URL: "http://hooks:9" })).config.internalApiUrl).toBe(
      "http://hooks:9",
    );
  });

  it.each([
    [{ MONOSIP_TURNS_ON_443: "1" }, true],
    [{ MONOSIP_TURNS_ON_443: "true" }, true],
    [{ MONOSIP_TURNS_ON_443: "0", TURN_SECRET: "s" }, false],
    [{ MONOSIP_TURNS_ON_443: "false", TURN_SECRET: "s" }, false],
    [{ TURN_SECRET: " s3cret " }, true],
  ])("turnsOn443 for %j is %s", async (env, expected) => {
    const { config } = await load({ ...CLEAR, ...env });
    expect(config.turnsOn443).toBe(expected);
  });

  it("derives the TURN realm from PUBLIC_HOST and trims overrides", async () => {
    expect((await load({ ...CLEAR, PUBLIC_HOST: "pbx.example.com" })).config.turnRealm).toBe("pbx.example.com");
    expect((await load({ ...CLEAR, TURN_REALM: " realm.example " })).config.turnRealm).toBe("realm.example");
  });

  it("parses the trusted proxy list, dropping blanks", async () => {
    const { config } = await load({ ...CLEAR, MONOSIP_TRUSTED_PROXY_CIDRS: " 10.0.0.0/8 , ,192.0.2.1/32" });
    expect(config.trustedProxyCidrs).toEqual(["10.0.0.0/8", "192.0.2.1/32"]);
  });

  it("strips a trailing slash from TTS_URL", async () => {
    expect((await load({ ...CLEAR, TTS_URL: "http://tts:5500/" })).config.ttsUrl).toBe("http://tts:5500");
  });

  it("refuses to start with an empty required secret", async () => {
    await expect(load({ ...CLEAR, SESSION_SECRET: "" })).rejects.toThrow("Missing env SESSION_SECRET");
  });
});
