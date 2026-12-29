import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { config } from "../config.js";

const ALGO = "aes-256-gcm";

function keyBytes(hex: string = config.encryptionKey): Buffer {
  return Buffer.from(hex.slice(0, 64), "hex");
}

/**
 * The previous ENCRYPTION_KEY during a key rotation. When set, {@link decrypt}
 * falls back to it so the app can still read values that have not yet been
 * re-encrypted under the new key (see db/rotate-encryption-key.ts). New writes
 * always use the primary key, so the old key can be dropped once the rotation
 * migration has run. Empty = no rotation in progress.
 */
function oldKeyHex(): string {
  return (process.env.ENCRYPTION_KEY_OLD ?? "").trim();
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, keyBytes(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptWith(payload: string, key: Buffer): string {
  const parts = payload.split(":");
  const [ivHex, tagHex, dataHex] = parts;
  // An empty plaintext seals to "iv:tag:" (no data hex); that is still valid.
  if (parts.length !== 3 || !ivHex || !tagHex || dataHex === undefined) throw new Error("Invalid ciphertext");
  // Pin the tag to the 16 bytes encrypt() writes. GCM otherwise accepts a tag
  // cut down to 4 bytes, which makes a forged ciphertext a 2^32 guess.
  const decipher = createDecipheriv(ALGO, key, Buffer.from(ivHex, "hex"), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

export function decrypt(payload: string): string {
  try {
    return decryptWith(payload, keyBytes());
  } catch (err) {
    const old = oldKeyHex();
    if (old) {
      try {
        return decryptWith(payload, keyBytes(old));
      } catch {
        /* fall through to the original error */
      }
    }
    throw err;
  }
}

export function randomSecret(length = 32): string {
  return randomBytes(length).toString("base64url").slice(0, length);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Compare a presented secret to a stored sha256 hex digest without a length leak. */
export function verifyTokenHash(presented: string, storedHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(storedHex)) return false;
  const check = createHash("sha256").update(presented).digest();
  const expected = Buffer.from(storedHex, "hex");
  return timingSafeEqual(check, expected);
}

export function deriveSipPassword(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Constant-time comparison of two secrets. Both sides are hashed first so the
 * comparison length never leaks the length of the secret.
 */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function hmacSign(secret: string, body: string): string {
  // Real HMAC: a raw sha256(secret + body) concat is vulnerable to length-extension
  // forgery once the signature for one body is observed.
  return createHmac("sha256", secret).update(body).digest("hex");
}

export function scryptHash(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function scryptVerify(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const check = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  // timingSafeEqual throws on length mismatch, and a plain === leaks a timing
  // signal, so guard the length first and compare in constant time.
  if (expected.length !== check.length) return false;
  return timingSafeEqual(check, expected);
}
