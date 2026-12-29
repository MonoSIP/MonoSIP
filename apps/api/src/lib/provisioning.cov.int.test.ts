import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../db/client.js";
import { devices, extensions } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { decrypt, encrypt } from "./crypto.js";
import { ensureProvisionSecret, verifyProvisionSecret } from "./provisioning.js";

const extIds: string[] = [];

async function device(provisionSecretEnc: string | null = null) {
  const num = `9${Math.floor(Math.random() * 1e7)}`;
  const [ext] = await db
    .insert(extensions)
    .values({ number: num, name: `prov ${num}`, sipSecretEnc: encrypt("x") })
    .returning();
  extIds.push(ext!.id);
  const [dev] = await db.insert(devices).values({ extensionId: ext!.id, provisionSecretEnc }).returning();
  return dev!;
}

async function storedEnc(id: string) {
  const [d] = await db.select().from(devices).where(eq(devices.id, id));
  return d!.provisionSecretEnc;
}

afterAll(async () => {
  for (const id of extIds) await db.delete(extensions).where(eq(extensions.id, id));
  await closeDb();
});

describe("ensureProvisionSecret", () => {
  it("creates and stores an encrypted secret on first use, then keeps it stable", async () => {
    const d = await device();
    const s1 = await ensureProvisionSecret(d.id);
    expect(s1).toHaveLength(24);
    const enc = await storedEnc(d.id);
    expect(enc).not.toContain(s1);
    expect(decrypt(enc!)).toBe(s1);
    expect(verifyProvisionSecret(enc, s1)).toBe(true);
    expect(await ensureProvisionSecret(d.id)).toBe(s1);
  });

  it("regenerates when the stored value is unreadable", async () => {
    const d = await device("not-a-ciphertext");
    const s = await ensureProvisionSecret(d.id);
    expect(s).toHaveLength(24);
    expect(decrypt((await storedEnc(d.id))!)).toBe(s);
  });

  it("regenerates when the stored value decrypts to an empty string", async () => {
    const d = await device(encrypt(""));
    const s = await ensureProvisionSecret(d.id);
    expect(s).toHaveLength(24);
    expect(decrypt((await storedEnc(d.id))!)).toBe(s);
  });
});

describe("verifyProvisionSecret", () => {
  it("rejects a stored secret that decrypts to empty and non-string input", () => {
    expect(verifyProvisionSecret(encrypt(""), "anything")).toBe(false);
    expect(verifyProvisionSecret(encrypt("abc"), ["abc"])).toBe(false);
  });
});
