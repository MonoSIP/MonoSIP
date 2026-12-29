import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { sessions } from "../db/schema.js";
import { closeDb } from "../test/helpers.js";
import { resolveActor } from "./auth.js";

const token = `tok-orphan-${randomUUID()}`;

afterAll(async () => {
  await db.delete(sessions).where(eq(sessions.token, token));
  await closeDb();
});

describe("resolveActor", () => {
  it("a live admin session whose admin was deleted resolves to nobody", async () => {
    await db.insert(sessions).values({
      token,
      actorType: "admin",
      actorId: randomUUID(),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect(await resolveActor(token)).toBeNull();
  });
});
