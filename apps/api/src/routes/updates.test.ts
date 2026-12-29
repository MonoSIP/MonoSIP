import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

// Session lookup and the GitHub release check are the boundaries here.
vi.mock("../lib/auth.js", () => ({ requireAdmin: vi.fn() }));
vi.mock("../lib/update-check.js", () => ({ getUpdateStatus: vi.fn() }));

const { requireAdmin } = await import("../lib/auth.js");
const { getUpdateStatus } = await import("../lib/update-check.js");
const { updateRoutes } = await import("./updates.js");

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await updateRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.mocked(getUpdateStatus).mockReset();
  vi.mocked(requireAdmin).mockReset();
});

describe("GET /api/v1/admin/updates", () => {
  it("returns the update status to an admin", async () => {
    vi.mocked(requireAdmin).mockResolvedValue({ type: "admin", id: "a1", email: "a@x" } as never);
    vi.mocked(getUpdateStatus).mockResolvedValue({ current: "1.0.0", latest: "1.1.0" } as never);
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/updates" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ current: "1.0.0", latest: "1.1.0" });
  });

  it("401 for a non-admin and never runs the update check", async () => {
    // Like the real helper: send 401 and return null.
    vi.mocked(requireAdmin).mockImplementation(async (_req, reply) => {
      void reply.code(401).send({ error: "Unauthorized" });
      return null;
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/updates" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "Unauthorized" });
    // Regression: a guard that let the handler continue past the sent 401
    // called out to the release check for unauthenticated callers.
    expect(getUpdateStatus).not.toHaveBeenCalled();
  });

  it("stops when the auth helper returns nothing", async () => {
    vi.mocked(requireAdmin).mockImplementation(async (_req, reply) => {
      void reply.code(401).send({ error: "Unauthorized" });
      return undefined as never;
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/updates" });
    expect(res.statusCode).toBe(401);
    expect(getUpdateStatus).not.toHaveBeenCalled();
  });
});
