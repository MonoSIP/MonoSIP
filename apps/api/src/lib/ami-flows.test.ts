import net from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  asterisk: { amiHost: "127.0.0.1", amiPort: 0, amiUser: "api", amiPassword: "pw" },
}));
vi.mock("../config.js", () => ({ config }));

const { amiAction, fetchQueueAvailableAgents, fetchQueueWaiting, fetchTrunkEndpointStatus, mapTrunkMonitorStatus, normalizeTrunkStatus } =
  await import("./ami.js");

type Fields = Record<string, string>;
/** Reply to one parsed client block: blocks to send back (raw strings), or null to stay silent. */
type Script = (block: Fields, raw: string) => string[] | null;

const blk = (f: Fields) =>
  Object.entries(f)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\r\n") + "\r\n\r\n";

let script: Script = () => null;
const received: string[] = [];
let server: net.Server;

beforeAll(async () => {
  server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    sock.on("error", () => undefined);
    sock.write("Asterisk Call Manager/9.0.0\r\n");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\r\n\r\n")) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 4);
        received.push(raw);
        const fields: Fields = {};
        for (const line of raw.split("\r\n")) {
          const i = line.indexOf(":");
          if (i > 0) fields[line.slice(0, i)] = line.slice(i + 1).trim();
        }
        const out = script(fields, raw);
        if (out) for (const b of out) sock.write(b);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  config.asterisk.amiPort = (server.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  received.length = 0;
  script = () => null;
});

const loginOk = (b: Fields) =>
  b.Action === "Login" ? [blk({ Response: "Success", Message: "Authentication accepted" })] : null;

describe("amiAction", () => {
  it("logs in with the configured account, then sends the action", async () => {
    script = (b) => loginOk(b) ?? (b.Action === "QueueStatus" ? [blk({ Response: "Success", EventList: "start" }), blk({ Event: "QueueStatusComplete", EventList: "Complete" })] : null);
    const events = await amiAction({ Action: "QueueStatus", Queue: "500" });
    expect(received[0]).toBe("Action: Login\r\nUsername: api\r\nSecret: pw\r\nEvents: off");
    expect(received[1]).toBe("Action: QueueStatus\r\nQueue: 500");
    expect(events.map((e) => e.Event ?? e.Response)).toEqual(["Success", "Success", "QueueStatusComplete"]);
  });

  it("strips CR/LF from values so a value cannot inject a second AMI action", async () => {
    script = (b) => loginOk(b) ?? (b.Action === "DBPut" ? [blk({ Response: "Success", Message: "Updated database successfully" })] : null);
    await amiAction({ Action: "DBPut", Family: "DND", Key: "100\r\n\r\nAction: Originate\r\nChannel: Local/9@x", Val: "1" }, 4000);
    expect(received).toHaveLength(2);
    expect(received[1]).toBe("Action: DBPut\r\nFamily: DND\r\nKey: 100 Action: Originate Channel: Local/9@x\r\nVal: 1");
    expect(received.some((r) => r.startsWith("Action: Originate"))).toBe(false);
  }, 8000);

  it("rejects with the AMI message on an error response (bad login)", async () => {
    script = (b) => (b.Action === "Login" ? [blk({ Response: "Error", Message: "Authentication failed" })] : null);
    await expect(amiAction({ Action: "Ping" })).rejects.toThrow("Authentication failed");
    script = (b) => (b.Action === "Login" ? [blk({ Response: "Error" })] : null);
    await expect(amiAction({ Action: "Ping" })).rejects.toThrow("AMI error");
  });

  it("Login/Ping resolve on the first success", async () => {
    script = loginOk;
    const events = await amiAction({ Action: "Ping" });
    expect(events[0]?.Message).toBe("Authentication accepted");
  });

  it("PJSIPShowEndpoints waits for the end of the event list, across split packets", async () => {
    script = (b) => {
      if (b.Action === "Login") return [blk({ Response: "Success", Message: "Authentication accepted" })];
      if (b.Action !== "PJSIPShowEndpoints") return null;
      const all =
        blk({ Response: "Success", EventList: "start" }) +
        blk({ Event: "EndpointList", ObjectName: "100" }) +
        blk({ Event: "EndpointListComplete", EventList: "Complete" });
      return [all.slice(0, 30), all.slice(30)];
    };
    const events = await amiAction({ Action: "PJSIPShowEndpoints" });
    expect(events.filter((e) => e.Event === "EndpointList")).toHaveLength(1);
    expect(events.at(-1)?.EventList).toBe("Complete");
  });

  it("a single-reply action ends with its reply, not after a fixed wait", async () => {
    script = (b) => loginOk(b) ?? [blk({ Response: "Success", Message: "ok" })];
    const t = Date.now();
    const events = await amiAction({ Action: "Command", Command: "core show uptime" });
    // Every database write to Asterisk used to take 1.7 s here.
    expect(Date.now() - t).toBeLessThan(150);
    expect(events).toHaveLength(2);
  });

  it("a list action waits for the end of its list", async () => {
    script = (b) =>
      loginOk(b) ?? [
        blk({ Response: "Success", EventList: "start" }),
        blk({ Event: "QueueParams", Queue: "300" }),
        blk({ Event: "QueueStatusComplete", EventList: "Complete" }),
      ];
    const events = await amiAction({ Action: "QueueStatus", Queue: "300" });
    expect(events.map((e) => e.Event ?? e.Response)).toEqual(["Success", "Success", "QueueParams", "QueueStatusComplete"]);
  });

  it("sends the action anyway when the login is never acknowledged, once", async () => {
    // The late login reply must not be taken for the action's reply.
    script = (b) => (b.Action === "Login" ? null : [blk({ Response: "Success", Message: "login, late" }), blk({ Response: "Success", Message: "done" })]);
    const events = await amiAction({ Action: "DBPut", Family: "f", Key: "k", Val: "1" });
    expect(received.filter((r) => r.includes("Action: DBPut"))).toHaveLength(1);
    expect(events.map((e) => e.Message)).toEqual(["login, late", "done"]);
  });

  it("hands back what arrived when a reply is never closed", async () => {
    script = (b) => loginOk(b) ?? [blk({ Response: "Success", EventList: "start" }), blk({ Event: "QueueParams" })];
    const t = Date.now();
    const events = await amiAction({ Action: "QueueStatus", Queue: "300" });
    expect(Date.now() - t).toBeGreaterThanOrEqual(1400);
    expect(events).toHaveLength(3);
  }, 8000);

  it("times out when AMI never completes the list", async () => {
    script = loginOk;
    await expect(amiAction({ Action: "PJSIPShowEndpoints" }, 400)).rejects.toThrow("AMI timeout");
  });

  it("rejects on a connection error", async () => {
    const port = config.asterisk.amiPort;
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    config.asterisk.amiPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    try {
      await expect(amiAction({ Action: "Ping" })).rejects.toThrow(/ECONNREFUSED/);
    } finally {
      config.asterisk.amiPort = port;
    }
  });
});

describe("fetchTrunkEndpointStatus", () => {
  it("prefers the outbound registration state", async () => {
    script = (b) => {
      if (b.Action === "Login") return [blk({ Response: "Success" })];
      if (b.Action === "PJSIPShowRegistrationsOutbound")
        return [
          blk({ Event: "OutboundRegistrationDetail", ObjectName: "other", Status: "Rejected" }),
          blk({ Event: "OutboundRegistrationDetail", ObjectName: "trunk1", Status: "Registered" }),
          blk({ Event: "OutboundRegistrationDetailComplete", EventList: "Complete" }),
        ];
      return null;
    };
    expect(await fetchTrunkEndpointStatus("trunk1")).toEqual({ status: "registered", latencyMs: null });
  });

  it("matches a registration by its auth section and RegistrationStatus", async () => {
    script = (b) =>
      b.Action === "Login"
        ? [blk({ Response: "Success" })]
        : [blk({ ObjectType: "registration", OutboundAuth: "t2_auth", RegistrationStatus: "Unregistered" }), blk({ EventList: "Complete" })];
    expect((await fetchTrunkEndpointStatus("t2")).status).toBe("unregistered");
  });

  it("falls back to the contact status with its round-trip time", async () => {
    script = (b) => {
      if (b.Action === "Login") return [blk({ Response: "Success" })];
      if (b.Action === "PJSIPShowRegistrationsOutbound") return [blk({ EventList: "Complete" })];
      return [
        blk({ Event: "EndpointDetail", ObjectType: "endpoint", DeviceState: "Not in use" }),
        blk({ Event: "ContactStatusDetail", Status: "Reachable", RoundtripUsec: "23456" }),
        blk({ Event: "EndpointDetailComplete", EventList: "Complete" }),
      ];
    };
    expect(await fetchTrunkEndpointStatus("t3")).toEqual({ status: "registered", latencyMs: 23 });
  });

  it("reports no round-trip time for an unreachable contact instead of NaN", async () => {
    script = (b) => {
      if (b.Action === "Login") return [blk({ Response: "Success" })];
      if (b.Action === "PJSIPShowRegistrationsOutbound") return [blk({ EventList: "Complete" })];
      return [
        blk({ Event: "ContactStatusDetail", Status: "Unreachable", RoundtripUsec: "N/A" }),
        blk({ Event: "EndpointDetailComplete", EventList: "Complete" }),
      ];
    };
    expect(await fetchTrunkEndpointStatus("t3")).toEqual({ status: "unreachable", latencyMs: null });
  });

  it("uses the device state, then any DeviceState, then the response message", async () => {
    const run = async (events: Fields[]) => {
      script = (b) => {
        if (b.Action === "Login") return [blk({ Response: "Success" })];
        if (b.Action === "PJSIPShowRegistrationsOutbound") return [blk({ Response: "Error", Message: "nope" })];
        return [...events.map(blk), blk({ EventList: "Complete" })];
      };
      return fetchTrunkEndpointStatus("t4");
    };
    expect((await run([{ ObjectType: "endpoint", DeviceState: "Unavailable" }])).status).toBe("unreachable");
    expect((await run([{ Event: "AorDetail", DeviceState: "In use" }])).status).toBe("in-use");
    // Only the bare login "Success" (no Message) left: unknown.
    expect((await run([])).status).toBe("unknown");
    expect((await run([{ Event: "ContactStatusDetail", Status: "Unknown" }])).latencyMs).toBeNull();
  });

  it("reports an AMI failure as unreachable", async () => {
    script = (b) => (b.Action === "Login" ? [blk({ Response: "Error", Message: "Authentication failed" })] : null);
    expect(await fetchTrunkEndpointStatus("t5")).toEqual({ status: "unreachable", latencyMs: null });
  });
});

describe("queue status", () => {
  const queueEvents = (events: Fields[]) => {
    script = (b) => (b.Action === "Login" ? [blk({ Response: "Success" })] : [...events.map(blk), blk({ EventList: "Complete" })]);
  };

  it("fetchQueueWaiting reads Calls from QueueParams, else counts entries", async () => {
    queueEvents([{ Event: "QueueParams", Queue: "500", Calls: "3" }]);
    expect(await fetchQueueWaiting("500")).toBe(3);
    queueEvents([{ Event: "QueueParams", Queue: "500", Calls: "x" }]);
    expect(await fetchQueueWaiting("500")).toBe(0);
    queueEvents([{ Event: "QueueEntry", Queue: "500" }, { Event: "QueueEntry", Queue: "500" }]);
    expect(await fetchQueueWaiting("500")).toBe(2);
  });

  it("fetchQueueAvailableAgents counts unpaused idle members of this queue", async () => {
    queueEvents([
      { Event: "QueueMember", Queue: "500", Paused: "0", Status: "1" },
      { Event: "QueueMember", Queue: "500", Paused: "1", Status: "1" },
      { Event: "QueueMember", Queue: "500", Paused: "0", Status: "2" },
      { Event: "QueueMember", Queue: "501", Paused: "0", Status: "1" },
      { Event: "QueueMemberStatus", Queue: "500" },
      { Event: "QueueMember", MembershipStatus: "0" },
      { Event: "QueueEntry", Queue: "500" },
    ]);
    expect(await fetchQueueAvailableAgents("500")).toBe(3);
  });

  it("both return 0 when AMI fails", async () => {
    script = (b) => (b.Action === "Login" ? [blk({ Response: "Error", Message: "no" })] : null);
    expect(await fetchQueueWaiting("500")).toBe(0);
    expect(await fetchQueueAvailableAgents("500")).toBe(0);
  });
});

describe("status mapping", () => {
  it("normalizes raw states and collapses them to up/down/unknown", () => {
    expect(normalizeTrunkStatus("")).toBe("unknown");
    expect(normalizeTrunkStatus("Rejected")).toBe("rejected");
    expect(normalizeTrunkStatus("x".repeat(40))).toHaveLength(32);
    expect(normalizeTrunkStatus("Request Timeout")).toBe("unreachable");
    expect(mapTrunkMonitorStatus("")).toBe("unknown");
    expect(mapTrunkMonitorStatus("rejected")).toBe("down");
    expect(mapTrunkMonitorStatus("ami-error:x")).toBe("down");
    expect(mapTrunkMonitorStatus("success")).toBe("up");
  });
});
