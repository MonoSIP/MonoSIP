import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const PRIMARY = "33333333333333333333333333333333333333333333333333333333333333cc";
const OLD = "44444444444444444444444444444444444444444444444444444444444444dd";
const OTHER = "55555555555555555555555555555555555555555555555555555555555555ee";

const config = vi.hoisted(() => ({ encryptionKey: "" }));
vi.mock("../config.js", () => ({ config }));
config.encryptionKey = PRIMARY;

const crypto = await import("./crypto.js");

afterEach(() => {
  delete process.env.ENCRYPTION_KEY_OLD;
  config.encryptionKey = PRIMARY;
});

describe("encrypt / decrypt", () => {
  it("each encryption uses a fresh IV, and an empty string round-trips", () => {
    const a = crypto.encrypt("same");
    const b = crypto.encrypt("same");
    expect(a).not.toBe(b);
    expect(a.split(":")).toHaveLength(3);
    expect(crypto.decrypt(a)).toBe("same");
    expect(crypto.decrypt(crypto.encrypt(""))).toBe("");
  });

  it("rejects a malformed payload", () => {
    expect(() => crypto.decrypt("nope")).toThrow("Invalid ciphertext");
    expect(() => crypto.decrypt("aa:bb")).toThrow("Invalid ciphertext");
    expect(() => crypto.decrypt(":bb:cc")).toThrow("Invalid ciphertext");
    expect(() => crypto.decrypt(`${crypto.encrypt("x")}:extra`)).toThrow("Invalid ciphertext");
  });

  it("detects tampering of the ciphertext or the tag", () => {
    const [iv, tag, data] = crypto.encrypt("secret value").split(":") as [string, string, string];
    const flip = (hex: string) => (hex[0] === "0" ? "1" : "0") + hex.slice(1);
    expect(() => crypto.decrypt(`${iv}:${tag}:${flip(data)}`)).toThrow();
    expect(() => crypto.decrypt(`${iv}:${flip(tag)}:${data}`)).toThrow();
  });

  it("does not accept a truncated authentication tag", () => {
    const [iv, tag, data] = crypto.encrypt("secret value").split(":") as [string, string, string];
    expect(() => crypto.decrypt(`${iv}:${tag.slice(0, 8)}:${data}`)).toThrow();
  });

  it("a value sealed under neither key throws the original error, even with an old key set", () => {
    config.encryptionKey = OTHER;
    const foreign = crypto.encrypt("x");
    config.encryptionKey = PRIMARY;
    process.env.ENCRYPTION_KEY_OLD = OLD;
    expect(() => crypto.decrypt(foreign)).toThrow();
    process.env.ENCRYPTION_KEY_OLD = "   ";
    expect(() => crypto.decrypt(foreign)).toThrow();
  });

  it("falls back to the old key during a rotation", () => {
    config.encryptionKey = OLD;
    const legacy = crypto.encrypt("legacy");
    config.encryptionKey = PRIMARY;
    process.env.ENCRYPTION_KEY_OLD = ` ${OLD} `;
    expect(crypto.decrypt(legacy)).toBe("legacy");
  });
});

describe("random secrets", () => {
  it("randomSecret is URL-safe and exactly the requested length", () => {
    for (const n of [1, 8, 24, 32, 64]) {
      const s = crypto.randomSecret(n);
      expect(s).toHaveLength(n);
      expect(s).toMatch(/^[A-Za-z0-9_-]+$/);
    }
    expect(crypto.randomSecret()).toHaveLength(32);
    expect(crypto.randomSecret()).not.toBe(crypto.randomSecret());
  });

  it("deriveSipPassword is 24 random bytes in base64url", () => {
    const p = crypto.deriveSipPassword();
    expect(p).toHaveLength(32);
    expect(p).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(crypto.deriveSipPassword()).not.toBe(p);
  });
});

describe("token hashing", () => {
  it("hashToken is sha256 hex and verifyTokenHash checks it", () => {
    const token = randomBytes(16).toString("hex");
    const h = crypto.hashToken(token);
    expect(h).toBe(createHash("sha256").update(token).digest("hex"));
    expect(crypto.verifyTokenHash(token, h)).toBe(true);
    expect(crypto.verifyTokenHash(token, h.toUpperCase())).toBe(true);
    expect(crypto.verifyTokenHash(`${token}x`, h)).toBe(false);
  });

  it("verifyTokenHash refuses a stored value that is not a sha256 digest", () => {
    expect(crypto.verifyTokenHash("t", "")).toBe(false);
    expect(crypto.verifyTokenHash("t", "abc")).toBe(false);
    expect(crypto.verifyTokenHash("t", "z".repeat(64))).toBe(false);
  });

  it("safeEqual compares secrets of any length", () => {
    expect(crypto.safeEqual("a", "a")).toBe(true);
    expect(crypto.safeEqual("a", "ab")).toBe(false);
    expect(crypto.safeEqual("", "")).toBe(true);
  });
});

describe("scryptVerify", () => {
  it("rejects a stored hash of the wrong length without throwing", () => {
    const [salt] = crypto.scryptHash("pw").split(":");
    expect(crypto.scryptVerify("pw", `${salt}:abcd`)).toBe(false);
    expect(crypto.scryptVerify("pw", "no-colon")).toBe(false);
  });
});
