import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { cdr, trunks } from "../db/schema.js";
import { cdrSetTrunk, trunkEndpointPrefix } from "./cdr-trunk.js";

const callIds: string[] = [];
const trunkIds: string[] = [];

async function call(): Promise<string> {
  const callId = `trk-${Date.now()}-${callIds.length}`;
  callIds.push(callId);
  await db.insert(cdr).values({ callId, startedAt: new Date(), direction: "outbound", caller: "101", callee: "0532" });
  return callId;
}
async function trunk(name: string): Promise<string> {
  const [row] = await db.insert(trunks).values({ name, host: "192.0.2.10" }).returning();
  trunkIds.push(row!.id);
  return row!.id;
}
const trunkOf = async (callId: string) => (await db.select().from(cdr).where(eq(cdr.callId, callId)))[0]?.trunkId;

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  if (callIds.length) await db.delete(cdr).where(inArray(cdr.callId, callIds));
  if (trunkIds.length) await db.delete(trunks).where(inArray(trunks.id, trunkIds));
});

describe("trunkEndpointPrefix", () => {
  it("finds the endpoint in a channel name or on its own", () => {
    expect(trunkEndpointPrefix("PJSIP/trunk_1A2b3c4d-0000002a")).toBe("1a2b3c4d");
    expect(trunkEndpointPrefix("trunk_00ff00ff")).toBe("00ff00ff");
    expect(trunkEndpointPrefix("PJSIP/101w-00000001")).toBeNull();
    expect(trunkEndpointPrefix("")).toBeNull();
    expect(trunkEndpointPrefix(null)).toBeNull();
    expect(trunkEndpointPrefix(undefined)).toBeNull();
  });
});

describe("cdrSetTrunk", () => {
  it("stores the trunk of an inbound channel and follows a failover to the next trunk", async () => {
    const first = await trunk("cdr-trunk-a");
    const second = await trunk("cdr-trunk-b");
    const callId = await call();
    expect(await cdrSetTrunk(callId, `PJSIP/trunk_${first.slice(0, 8)}-00000001`)).toBe(true);
    expect(await trunkOf(callId)).toBe(first);
    expect(await cdrSetTrunk(callId, `trunk_${second.slice(0, 8)}`)).toBe(true);
    expect(await trunkOf(callId)).toBe(second);
  });

  it("leaves the record alone for a non-trunk channel, an unknown trunk or an unknown call", async () => {
    const id = await trunk("cdr-trunk-c");
    const callId = await call();
    expect(await cdrSetTrunk(callId, "PJSIP/102w-00000002")).toBe(false);
    expect(await cdrSetTrunk(callId, "trunk_ffffffff")).toBe(false);
    expect(await trunkOf(callId)).toBeNull();
    expect(await cdrSetTrunk("no-such-call", `trunk_${id.slice(0, 8)}`)).toBe(false);
  });

  it("reports a database failure without throwing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw new Error("db down");
    });
    expect(await cdrSetTrunk("any", "trunk_1a2b3c4d")).toBe(false);
    expect(warn).toHaveBeenCalledWith("[cdr] trunk not recorded", "db down");
  });
});
