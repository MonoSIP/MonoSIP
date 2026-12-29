import { describe, expect, it, vi } from "vitest";

/** The default secret loader: a stored secret is decrypted into the auth header. */

const rows = vi.hoisted(() => ({ secrets: [] as unknown[] }));

vi.mock("../db/client.js", () => {
  const chain: Record<string, unknown> = {
    from: () => chain,
    where: () => chain,
    limit: () => chain,
    then: (res: (v: unknown[]) => void) => Promise.resolve(rows.secrets).then(res),
  };
  return { db: { select: () => chain }, pool: {} };
});

vi.mock("../lib/crypto.js", () => ({ decrypt: (s: string) => s.replace(/^enc:/, "") }));

import { buildFlowApiRequest } from "./flow-http.js";

describe("buildFlowApiRequest with the stored secret loader", () => {
  it("decrypts a found secret into a bearer header", async () => {
    rows.secrets = [{ id: "s-1", valueEnc: "enc:tok-9" }];
    const req = await buildFlowApiRequest({ url: "https://a", authType: "bearer", secretId: "s-1" }, {});
    expect(req.headers).toEqual({ Authorization: "Bearer tok-9" });
  });

  it("sends no auth when the secret row is gone", async () => {
    rows.secrets = [];
    const req = await buildFlowApiRequest({ url: "https://a", authType: "bearer", secretId: "s-2" }, {});
    expect(req.headers).toEqual({});
  });
});
