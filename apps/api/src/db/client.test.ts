import { afterAll, describe, expect, it, vi } from "vitest";
import { db, pool } from "./client.js";

afterAll(async () => {
  await pool.end();
});

describe("db client", () => {
  it("exposes a drizzle handle over the shared pool", () => {
    expect(typeof db.select).toBe("function");
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
  });

  it("turns an idle-client error into a warning instead of an uncaught exception", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // Without a listener, EventEmitter would throw this error synchronously.
    expect(() => pool.emit("error", new Error("terminating connection due to administrator command"))).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      "[db] idle client error:",
      "terminating connection due to administrator command",
    );
    warn.mockRestore();
  });
});
