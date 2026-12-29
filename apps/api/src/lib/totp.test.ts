import { describe, expect, it } from "vitest";
import { authenticator } from "otplib";
import { generateTotpSecret, totpQrDataUrl, totpUri, verifyTotp } from "./totp.js";

describe("totp", () => {
  it("generates a base32 secret that verifies its own current code", () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]+=*$/);
    const code = authenticator.generate(secret);
    expect(verifyTotp(code, secret)).toBe(true);
  });

  it("rejects a wrong code, a code for another secret and garbage", () => {
    const secret = generateTotpSecret();
    const other = generateTotpSecret();
    const good = authenticator.generate(secret);
    const wrong = String((Number(good) + 1) % 1_000_000).padStart(6, "0");
    expect(verifyTotp(wrong, secret)).toBe(false);
    expect(verifyTotp(authenticator.generate(other), secret)).toBe(other === secret);
    expect(verifyTotp("", secret)).toBe(false);
    expect(verifyTotp("abcdef", secret)).toBe(false);
  });

  it("builds an otpauth URI with the MonoSIP issuer and the account email", () => {
    const uri = totpUri("ops@example.com", "JBSWY3DPEHPK3PXP");
    expect(uri.startsWith("otpauth://totp/")).toBe(true);
    expect(uri).toContain("secret=JBSWY3DPEHPK3PXP");
    expect(uri).toContain("issuer=MonoSIP");
    expect(decodeURIComponent(uri)).toContain("ops@example.com");
  });

  it("renders the URI as a PNG data URL for the enrolment QR code", async () => {
    const url = await totpQrDataUrl("ops@example.com", "JBSWY3DPEHPK3PXP");
    expect(url.startsWith("data:image/png;base64,")).toBe(true);
    expect(url.length).toBeGreaterThan(200);
  });
});
