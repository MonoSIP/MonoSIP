import { describe, expect, it, vi } from "vitest";

vi.mock("../config.js", () => ({
  config: {
    internalApiSecret: "s3cret-value",
    encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    asterisk: { ariUrl: "http://127.0.0.1:8088" },
  },
}));

const { requireInternalSecret } = await import("./internal-auth.js");

describe("requireInternalSecret with no socket peer", () => {
  it("a request whose socket has no remote address (already closed) is not loopback", () => {
    const reply = { code: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
    const req = { headers: { "x-monosip-internal": "s3cret-value" }, socket: { remoteAddress: undefined } };
    expect(requireInternalSecret(req as never, reply as never)).toBe(false);
    expect(reply.code).toHaveBeenCalledWith(403);
  });
});
