import { describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { requireAdmin, requireExtension } from "./auth.js";

/** A reply that is thenable like Fastify's, so `await` cannot hide a truthy return. */
function fakeReply() {
  const reply = {
    statusCode: 200,
    body: undefined as unknown,
    code: vi.fn((n: number) => {
      reply.statusCode = n;
      return reply;
    }),
    send: vi.fn((b: unknown) => {
      reply.body = b;
      return reply;
    }),
    then: (resolve: (v: unknown) => void) => resolve(undefined),
  };
  return reply;
}

const noSession = { cookies: {}, headers: {} } as unknown as FastifyRequest;

describe.each([
  ["requireAdmin", requireAdmin],
  ["requireExtension", requireExtension],
] as const)("%s without a session", (_name, guard) => {
  it("sends 401 and returns null (not the reply)", async () => {
    const reply = fakeReply();
    const actor = await guard(noSession, reply as unknown as FastifyReply);
    expect(actor).toBeNull();
    expect(reply.code).toHaveBeenCalledWith(401);
    expect(reply.body).toEqual({ error: "Unauthorized" });
  });
});
