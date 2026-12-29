import { describe, expect, it, vi } from "vitest";

vi.mock("../config.js", () => ({
  DEFAULT_ADMIN_PASSWORD: "Admin123!",
  config: {
    sessionSecret: "a-real-session-secret-that-is-long-enough-xyz",
    encryptionKey: "f".repeat(64),
    internalApiSecret: "custom-internal",
    adminPassword: "Custom-Admin-Pw1",
    asterisk: { ariPassword: "custom-ari", amiPassword: "custom-ami" },
  },
}));

const { assertSecretsConfigured, defaultedSecrets } = await import("./secret-check.js");

describe("secret-check with every secret overridden", () => {
  it("stays silent and boots even in strict mode", () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    expect(defaultedSecrets()).toEqual([]);
    expect(() => assertSecretsConfigured({ MONOSIP_REQUIRE_SECRETS: "1" }, log)).not.toThrow();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });
});
