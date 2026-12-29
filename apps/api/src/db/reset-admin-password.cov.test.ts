import { describe, expect, it, vi } from "vitest";

/** resetAdminPassword when the admin insert hands back no row (no admins existed). */

vi.mock("./client.js", () => {
  const chain = (rows: unknown[]) => {
    const c: Record<string, unknown> = {
      from: () => c,
      values: () => c,
      returning: () => c,
      then: (res: (v: unknown[]) => void) => Promise.resolve(rows).then(res),
    };
    return c;
  };
  return {
    db: { select: () => chain([]), insert: () => chain([]) },
    pool: { end: vi.fn(async () => undefined) },
  };
});

const audit = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../lib/audit.js", () => ({ writeAudit: audit }));

import { resetAdminPassword } from "./reset-admin-password.js";

describe("resetAdminPassword", () => {
  it("fails loudly when the recovery admin insert returns no row", async () => {
    await expect(resetAdminPassword()).rejects.toThrow("Admin insert returned no row");
    expect(audit).not.toHaveBeenCalled();
  });
});
