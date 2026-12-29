import { describe, expect, it, vi } from "vitest";
import type { FastifyReply } from "fastify";
import { sendApiError } from "./error-handler.js";

describe("sendApiError", () => {
  it("a ZodError-like error without issues still answers 400 with an empty issue list", () => {
    const reply = { code: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
    const log = vi.fn();
    sendApiError({ name: "ZodError" }, reply as unknown as FastifyReply, log);
    expect(reply.code).toHaveBeenCalledWith(400);
    expect(reply.send).toHaveBeenCalledWith({
      error: "Validation failed",
      details: { issues: [], name: "ZodError" },
    });
    expect(log).not.toHaveBeenCalled();
  });
});
