import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CDR bookkeeping must never throw into the call path: database and webhook
 * failures are counted and logged, and the call carries on.
 */

const state = vi.hoisted(() => ({
  selectRows: [] as unknown[][],
  selectFails: false,
  txFails: false,
  webhookFails: false,
}));

vi.mock("../db/client.js", () => {
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {
      from: () => c,
      where: () => c,
      limit: () => c,
      then: (res: (v: unknown) => void, rej?: (e: unknown) => void) =>
        (state.selectFails
          ? Promise.reject(new Error("select failed"))
          : Promise.resolve(state.selectRows.shift() ?? [])
        ).then(res, rej),
    };
    return c;
  };
  return {
    db: {
      select: () => chain(),
      transaction: async (fn: (tx: unknown) => Promise<void>) => {
        if (state.txFails) throw new Error("tx failed");
        const upd: Record<string, unknown> = {
          set: () => upd,
          where: () => upd,
          then: (res: (v: unknown) => void) => Promise.resolve([]).then(res),
        };
        return fn({ execute: async () => undefined, select: () => chain(), update: () => upd });
      },
    },
    pool: {},
  };
});

vi.mock("./webhooks.js", () => ({
  // Throwing on access stands in for the module failing to load.
  get dispatchWebhooks() {
    if (state.webhookFails) throw new Error("webhook module down");
    return async () => undefined;
  },
}));

vi.mock("./recording-files.js", () => {
  throw new Error("recording module unavailable");
});

import { cdrAnswered, cdrEnd, cdrHealFromRecording, cdrIsOpen, cdrMetrics, cdrStart } from "./cdr.js";

beforeEach(() => {
  state.selectRows = [];
  state.selectFails = false;
  state.txFails = false;
  state.webhookFails = false;
});

describe("cdr failure paths", () => {
  it("start: a failing DND lookup and transaction are absorbed, an open row is recovered", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    state.txFails = true;
    // 1st select: callee DND lookup; 2nd: recovery read after the failed transaction.
    state.selectRows = [
      [{ dnd: false }],
      [
        {
          startedAt: new Date(),
          answeredAt: null,
          endedAt: null,
          direction: "inbound",
          caller: null,
          callee: null,
          did: null,
          extensionNumber: null,
          queueNumber: null,
        },
      ],
    ];
    const recovered = cdrMetrics.startRaceRecovered;
    const kept = await cdrStart({ callId: "e-1", direction: "inbound", caller: "1", callee: "101" });
    expect(kept).toBe(true);
    expect(cdrMetrics.startRaceRecovered).toBe(recovered + 1);
    expect(cdrIsOpen("e-1")).toBe(true);

    state.selectFails = true;
    const errs = cdrMetrics.startErrors;
    const lost = await cdrStart({ callId: "e-2", direction: "inbound", caller: "1", callee: "101" });
    expect(lost).toBe(false);
    expect(cdrMetrics.startErrors).toBe(errs + 1);
    expect(cdrIsOpen("e-2")).toBe(false);
    warn.mockRestore();
  });

  it("answered: a failing transaction and webhook do not throw", async () => {
    state.txFails = true;
    state.webhookFails = true;
    await expect(cdrAnswered("e-3")).resolves.toBeUndefined();
  });

  it("end: a failing transaction is counted; empty recordings cleanup failing is ignored", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    state.txFails = true;
    const errs = cdrMetrics.endErrors;
    await expect(cdrEnd("e-1")).resolves.toBeUndefined();
    expect(cdrMetrics.endErrors).toBe(errs + 1);
    warn.mockRestore();
  });

  it("end: a failing call.ended webhook is swallowed after the row is finalized", async () => {
    state.webhookFails = true;
    state.selectRows = [[{ id: "r", startedAt: new Date(), endedAt: null, answeredAt: null, billsec: 0, duration: 0 }]];
    const before = cdrMetrics.endFinalized;
    const emitted = cdrMetrics.endedWebhookEmitted;
    await cdrEnd("e-5", "NOANSWER");
    expect(cdrMetrics.endFinalized).toBe(before + 1);
    expect(cdrMetrics.endedWebhookEmitted).toBe(emitted);
  });

  it("heal: a failing transaction reports nothing healed", async () => {
    state.txFails = true;
    expect(await cdrHealFromRecording("e-4", 30)).toBe(false);
  });
});
