import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Job = {
  id: string;
  apiKeyId: string;
  number: string;
  text: string;
  language: string;
  voice: string;
  resultMode: string;
  callerId: string | null;
  webhookUrl: string | null;
  status: string;
  outcome: string;
  reason: string | null;
  digits: string | null;
  channelId: string | null;
  recordingId: string | null;
  createdAt: Date;
  finishedAt: Date | null;
};

const { cfg, st, ariMock } = vi.hoisted(() => {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  return {
    cfg: { recordingsDir: "" },
    st: {
      job: null as Job | null,
      /** Overrides the next announce_calls row lookups (one entry per select). */
      jobSelects: [] as Array<Job[]>,
      counts: { recent: 0, active: 0 },
      extensions: [] as Array<{ number: string }>,
      trunks: [] as Array<{ id: string; callerId: string | null }>,
      recordingInserts: [] as Array<Record<string, unknown>>,
      jobUpdates: [] as Array<Record<string, unknown>>,
      finishFails: false,
      statThrows: false,
      duration: 5,
      keepable: true,
      deleted: [] as string[],
      route: null as null | { trunkEndpoint: string; dialNumber: string; routeId: string; fallbackEndpoints: string[] },
      speech: { media: "sound:monosip/c-1" } as { media: string } | Error,
    },
    ariMock: {
      handlers,
      on: vi.fn((ev: string, fn: (...a: unknown[]) => void) => {
        handlers[ev] = fn;
      }),
      answer: vi.fn(async () => undefined),
      record: vi.fn(async (): Promise<string | null> => "announce-rec"),
      playAndWait: vi.fn(async (): Promise<boolean> => true),
      takeDtmfBuffer: vi.fn((): string => ""),
      waitDtmfDigits: vi.fn(async (): Promise<string> => ""),
      hangup: vi.fn(async () => undefined),
      originateApp: vi.fn(async (o: { channelId?: string }): Promise<{ id?: string }> => ({ id: o.channelId })),
    },
  };
});

vi.mock("../config.js", () => ({ config: cfg }));
vi.mock("../asterisk/ari.js", () => ({ ari: ariMock }));
vi.mock("./call-policy.js", () => ({ resolveOutboundDial: vi.fn(async () => st.route) }));
vi.mock("./tts.js", () => ({
  ensureSpeechMedia: vi.fn(async () => {
    if (st.speech instanceof Error) throw st.speech;
    return { ...st.speech, cached: true, ms: 1 };
  }),
}));
vi.mock("./recording-files.js", () => ({
  wavDurationSeconds: () => st.duration,
  isKeepableRecording: () => st.keepable,
  deleteRecordingFile: (p: string) => st.deleted.push(p),
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync: (p: string) => {
      if (st.statThrows) throw new Error("EACCES");
      return actual.statSync(p);
    },
  };
});

vi.mock("../db/client.js", async () => {
  const schema = await vi.importActual<typeof import("../db/schema.js")>("../db/schema.js");
  let countToggle = 0;
  const thenable = <T>(fn: () => T) => ({
    then: (res: (v: T) => unknown, rej: (e: unknown) => unknown) => {
      try {
        return Promise.resolve(fn()).then(res, rej);
      } catch (e) {
        return Promise.reject(e).then(res, rej);
      }
    },
  });
  const jobRows = (): Job[] => {
    const o = st.jobSelects.shift();
    if (o) return o;
    return st.job ? [{ ...st.job }] : [];
  };
  return {
    db: {
      select: (proj?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          if (table === schema.trunks) return thenable(() => st.trunks);
          if (table === schema.extensions) {
            return { where: () => ({ limit: async () => st.extensions.slice(0, 1) }) };
          }
          // announce_calls
          if (proj && "n" in proj) {
            return {
              where: () =>
                thenable(() => {
                  countToggle += 1;
                  return [{ n: countToggle % 2 ? st.counts.recent : String(st.counts.active) }];
                }),
            };
          }
          return { where: () => ({ limit: async () => jobRows() }) };
        },
      }),
      insert: (table: unknown) => ({
        values: (v: Record<string, unknown>) => ({
          returning: async () => {
            if (table === schema.recordings) {
              st.recordingInserts.push(v);
              return [{ id: "rec-1", ...v }];
            }
            st.job = {
              id: "job-1",
              status: "ringing",
              outcome: "pending",
              reason: null,
              digits: null,
              channelId: null,
              recordingId: null,
              createdAt: new Date(),
              finishedAt: null,
              ...(v as Partial<Job>),
            } as Job;
            return [{ ...st.job }];
          },
        }),
      }),
      update: () => ({
        set: (v: Record<string, unknown>) => ({
          where: () => {
            const isFinish = "outcome" in v;
            const apply = () => {
              st.jobUpdates.push(v);
              if (!st.job) return [];
              if (isFinish && st.job.outcome !== "pending") return [];
              Object.assign(st.job, v);
              return [{ ...st.job }];
            };
            return {
              returning: async () => {
                if (st.finishFails) throw new Error("update failed");
                return apply();
              },
              ...thenable(() => {
                apply();
                return undefined;
              }),
            };
          },
        }),
      }),
    },
  };
});

import {
  announcePublic,
  attachAnnounceRuntime,
  finishAnnounce,
  openRecording,
  placeAnnounceCall,
  runAnnounceOnChannel,
  type AnnounceRequest,
} from "./announce-call.js";

const recDir = mkdtempSync(path.join(tmpdir(), "monosip-announce-"));
cfg.recordingsDir = recDir;
afterAll(() => rmSync(recDir, { recursive: true, force: true }));

const key = {
  id: "key-1",
  prefixes: [] as string[],
  callsPerMinute: 10,
  maxConcurrent: 2,
} as unknown as Parameters<typeof placeAnnounceCall>[0];

function req(over: Partial<AnnounceRequest> = {}): AnnounceRequest {
  return { number: "+90 555 111 2233", text: "Hello", language: "en", voice: "female", mode: "played", ...over };
}

function seedJob(over: Partial<Job> = {}): Job {
  st.job = {
    id: "job-1",
    apiKeyId: "key-1",
    number: "05551112233",
    text: "Hello",
    language: "en",
    voice: "female",
    resultMode: "played",
    callerId: null,
    webhookUrl: null,
    status: "ringing",
    outcome: "pending",
    reason: null,
    digits: null,
    channelId: null,
    recordingId: null,
    createdAt: new Date(),
    finishedAt: null,
    ...over,
  };
  return st.job;
}

let webhookCalls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
let webhookReplies: Array<number | Error> = [];

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}

beforeEach(() => {
  vi.useFakeTimers();
  st.job = null;
  st.jobSelects = [];
  st.counts = { recent: 0, active: 0 };
  st.extensions = [];
  st.trunks = [];
  st.recordingInserts = [];
  st.jobUpdates = [];
  st.finishFails = false;
  st.statThrows = false;
  st.duration = 5;
  st.keepable = true;
  st.deleted = [];
  st.route = { trunkEndpoint: "trunk_abcdef12", dialNumber: "05551112233", routeId: "r1", fallbackEndpoints: [] };
  st.speech = { media: "sound:monosip/c-1" };
  ariMock.record.mockImplementation(async () => "announce-rec");
  ariMock.playAndWait.mockImplementation(async () => true);
  ariMock.takeDtmfBuffer.mockImplementation(() => "");
  ariMock.waitDtmfDigits.mockImplementation(async () => "");
  ariMock.hangup.mockImplementation(async () => undefined);
  ariMock.answer.mockImplementation(async () => undefined);
  ariMock.originateApp.mockImplementation(async (o: { channelId?: string }) => ({ id: o.channelId }));
  webhookCalls = [];
  webhookReplies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body: string; headers: Record<string, string> }) => {
      webhookCalls.push({ url, body: JSON.parse(init.body), headers: init.headers });
      const r = webhookReplies.shift() ?? 200;
      if (r instanceof Error) throw r;
      return new Response("", { status: r });
    }),
  );
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("placeAnnounceCall validation", () => {
  it("rejects a non-https webhook", async () => {
    expect(await placeAnnounceCall(key, req({ webhookUrl: "http://x" }))).toEqual({
      ok: false,
      status: 400,
      error: "Webhook must be https",
    });
  });

  it("rejects EMA for non-Turkish text", async () => {
    expect(await placeAnnounceCall(key, req({ voice: "ema", language: "en" }))).toMatchObject({ status: 400 });
  });

  it("rejects a number outside the key's prefixes", async () => {
    const k = { ...key, prefixes: ["0212"] } as typeof key;
    expect(await placeAnnounceCall(k, req())).toMatchObject({ status: 403, error: "Number prefix not allowed" });
  });

  it("lets an existing extension through even when prefixes are set", async () => {
    st.extensions = [{ number: "1001" }];
    const k = { ...key, prefixes: ["0212"], callsPerMinute: null, maxConcurrent: null } as unknown as typeof key;
    const r = await placeAnnounceCall(k, req({ number: "1001" }));
    expect(r).toMatchObject({ ok: true, body: { status: "ringing" } });
    expect(ariMock.originateApp).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "PJSIP/1001", appArgs: "announce,job-1", callerId: "MonoSIP" }),
    );
  });

  it("rate-limits on calls per minute and on concurrent calls", async () => {
    st.counts = { recent: 10, active: 0 };
    expect(await placeAnnounceCall(key, req())).toMatchObject({ status: 429 });
    st.counts = { recent: 0, active: 2 };
    expect(await placeAnnounceCall(key, req())).toMatchObject({ status: 429 });
  });

  it("treats null prefixes as allow-all", async () => {
    const k = { ...key, prefixes: null } as unknown as typeof key;
    expect(await placeAnnounceCall(k, req())).toMatchObject({ ok: true });
  });
});

describe("placeAnnounceCall dialing", () => {
  it("finishes as failed when no outbound route matches", async () => {
    st.route = null;
    const r = await placeAnnounceCall(key, req({ webhookUrl: "https://hook" }));
    expect(r).toEqual({ ok: true, status: 201, body: { id: "job-1", status: "done", ok: false, reason: "failed" } });
    await settle(Promise.resolve());
    expect(st.job).toMatchObject({ status: "done", outcome: "failed", reason: "failed" });
    expect(webhookCalls[0]!.body).toMatchObject({ id: "job-1", ok: false, reason: "failed", recordingId: null });
    expect(webhookCalls[0]!.headers["x-monosip-event"]).toBe("announce.done");
  });

  it("dials the trunk with its caller id and stores the channel", async () => {
    st.trunks = [
      { id: "zzzzzzzz-other", callerId: "999" },
      { id: "abcdef12-3456", callerId: "+90 (212) 000-1122" },
    ];
    const r = await placeAnnounceCall(key, req({ webhookUrl: "" }));
    expect(r).toEqual({ ok: true, status: 201, body: { id: "job-1", status: "ringing" } });
    expect(ariMock.originateApp).toHaveBeenCalledWith({
      endpoint: "PJSIP/05551112233@trunk_abcdef12",
      app: "monosip-flow",
      appArgs: "announce,job-1",
      callerId: "MonoSIP <902120001122>",
      timeout: 45,
      channelId: "announce-job-1",
    });
    expect(st.job).toMatchObject({ channelId: "announce-job-1", webhookUrl: null });
  });

  it("prefers the request's caller id and falls back to no CLI for an unknown trunk", async () => {
    await placeAnnounceCall(key, req({ callerId: "+1 555" }));
    expect(ariMock.originateApp).toHaveBeenLastCalledWith(expect.objectContaining({ callerId: "MonoSIP <1555>" }));
    st.trunks = [{ id: "abcdef12-x", callerId: null }];
    await placeAnnounceCall(key, req());
    expect(ariMock.originateApp).toHaveBeenLastCalledWith(expect.objectContaining({ callerId: "MonoSIP" }));
  });

  it("falls through to the next trunk when originate throws", async () => {
    st.route = { trunkEndpoint: "trunk_a", dialNumber: "555", routeId: "r", fallbackEndpoints: ["trunk_b"] };
    ariMock.originateApp.mockRejectedValueOnce(new Error("congested"));
    const r = await placeAnnounceCall(key, req());
    expect(r).toMatchObject({ body: { status: "ringing" } });
    expect(ariMock.originateApp).toHaveBeenCalledTimes(2);
    expect(ariMock.originateApp).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "PJSIP/555@trunk_b" }));
  });

  it("finishes as failed when every originate fails", async () => {
    ariMock.originateApp.mockRejectedValue(new Error("down"));
    const r = await placeAnnounceCall(key, req());
    expect(r).toMatchObject({ body: { status: "done", ok: false, reason: "failed" } });
    expect(st.job!.outcome).toBe("failed");
  });

  it("finishes as failed when originate returns no channel id", async () => {
    ariMock.originateApp.mockResolvedValueOnce({});
    expect(await placeAnnounceCall(key, req())).toMatchObject({ body: { status: "done" } });
  });

  it("tracks the channel id Asterisk actually assigned", async () => {
    attachAnnounceRuntime();
    ariMock.originateApp.mockResolvedValueOnce({ id: "asterisk-77" });
    await placeAnnounceCall(key, req());
    expect(st.job!.channelId).toBe("asterisk-77");
    // a hangup of that channel while ringing now resolves the job by id
    ariMock.handlers.channelDestroyed!("asterisk-77", 17);
    await settle(Promise.resolve());
    expect(st.job).toMatchObject({ outcome: "failed", reason: "busy" });
  });

  it("reports the outcome when the call already ended during originate", async () => {
    st.jobSelects = [];
    ariMock.originateApp.mockImplementationOnce(async (o: { channelId?: string }) => {
      Object.assign(st.job!, { outcome: "success", reason: "answered", status: "done" });
      return { id: o.channelId };
    });
    expect(await placeAnnounceCall(key, req())).toEqual({
      ok: true,
      status: 201,
      body: { id: "job-1", status: "done", ok: true, reason: "answered" },
    });
  });

  it("reports failed when the job row vanished during originate", async () => {
    ariMock.originateApp.mockImplementationOnce(async (o: { channelId?: string }) => {
      st.jobSelects = [[]];
      return { id: o.channelId };
    });
    expect(await placeAnnounceCall(key, req())).toMatchObject({ body: { status: "done", ok: false, reason: "failed" } });
  });

  it("dials the WebRTC sibling when the desk phone originate fails", async () => {
    st.extensions = [{ number: "1001" }];
    ariMock.originateApp.mockRejectedValueOnce(new Error("unavailable"));
    await placeAnnounceCall(key, req({ number: "1001" }));
    expect(ariMock.originateApp).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: "PJSIP/1001w" }));
  });
});

describe("channelDestroyed while ringing", () => {
  it("attaches once and ignores destroyed channels with no pending ringing job", async () => {
    attachAnnounceRuntime();
    attachAnnounceRuntime();
    expect(ariMock.on).toHaveBeenCalledTimes(0); // already attached in an earlier test
    seedJob({ status: "answered" });
    ariMock.handlers.channelDestroyed!("chan-x", 16);
    await settle(Promise.resolve());
    expect(st.job!.outcome).toBe("pending");
    st.job = null;
    ariMock.handlers.channelDestroyed!("chan-y", 16);
    await settle(Promise.resolve());
    expect(st.jobUpdates).toHaveLength(0);
  });

  it("marks an unanswered ringing job no-answer by channel lookup", async () => {
    seedJob({ channelId: "chan-z" });
    ariMock.handlers.channelDestroyed!("chan-z", 19);
    await settle(Promise.resolve());
    expect(st.job).toMatchObject({ outcome: "failed", reason: "no-answer", status: "done" });
  });

  it("aborts a live announcement instead of finishing it", async () => {
    seedJob();
    let resolvePlay!: (v: boolean) => void;
    ariMock.playAndWait.mockImplementationOnce(() => new Promise<boolean>((r) => (resolvePlay = r)));
    const run = runAnnounceOnChannel("live-1", "job-1");
    await vi.advanceTimersByTimeAsync(0);
    ariMock.handlers.channelDestroyed!("live-1", 16);
    await settle(run);
    resolvePlay(true);
    expect(st.job).toMatchObject({ outcome: "failed", reason: "playback" });
  });
});

describe("runAnnounceOnChannel", () => {
  it("does nothing for an unknown or finished job", async () => {
    await settle(runAnnounceOnChannel("c1", "job-1"));
    seedJob({ outcome: "success" });
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(ariMock.answer).not.toHaveBeenCalled();
  });

  it("plays the announcement, stores the recording and posts the webhook", async () => {
    seedJob({ webhookUrl: "https://hook", language: "tr", voice: "ema" });
    writeFileSync(path.join(recDir, "announce-rec.wav"), Buffer.alloc(2000));
    ariMock.record.mockResolvedValueOnce("recording/announce-rec");
    webhookReplies = [500, new Error("timeout"), 200];
    await settle(runAnnounceOnChannel("c1", "job-1"));
    const { ensureSpeechMedia } = await import("./tts.js");
    expect(ensureSpeechMedia).toHaveBeenCalledWith("Hello", "tr", 1.05, "ema");
    expect(ariMock.answer).toHaveBeenCalledWith("c1");
    expect(ariMock.playAndWait).toHaveBeenCalledWith("c1", "sound:monosip/c-1", 120_000, { interruptible: false });
    expect(ariMock.hangup).toHaveBeenCalledWith("c1");
    expect(st.recordingInserts[0]).toMatchObject({ callId: "c1", duration: 5, sizeBytes: 2000 });
    expect(st.job).toMatchObject({ outcome: "success", reason: "played", recordingId: "rec-1", channelId: "c1" });
    expect(webhookCalls).toHaveLength(3);
    expect(webhookCalls[2]!.body).toMatchObject({ ok: true, reason: "played", recordingId: "rec-1", mode: "played" });
  });

  it("gives up on the webhook after three failed attempts", async () => {
    seedJob({ webhookUrl: "https://hook", resultMode: "answered" });
    webhookReplies = [500, 500, 500];
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(webhookCalls).toHaveLength(3);
    expect(console.warn).toHaveBeenCalledWith("[announce] webhook failed → https://hook");
  });

  it("drops a too-short recording and records nothing when no file was written", async () => {
    seedJob();
    writeFileSync(path.join(recDir, "announce-rec.wav"), Buffer.alloc(10));
    st.keepable = false;
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.deleted).toEqual([path.join(recDir, "announce-rec.wav")]);
    expect(st.job!.recordingId).toBeNull();
    ariMock.record.mockResolvedValueOnce("never-written");
    seedJob();
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.recordingInserts).toHaveLength(0);
  });

  it("skips the recording when stat fails or recording could not start", async () => {
    seedJob();
    writeFileSync(path.join(recDir, "announce-rec.wav"), Buffer.alloc(10));
    st.statThrows = true;
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.recordingInserts).toHaveLength(0);
    st.statThrows = false;
    seedJob();
    ariMock.record.mockRejectedValueOnce(new Error("snoop failed"));
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.job!.outcome).toBe("success");
  });

  it("reports playback failure when play returns false", async () => {
    seedJob();
    ariMock.playAndWait.mockResolvedValueOnce(false);
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.job).toMatchObject({ outcome: "failed", reason: "playback" });
  });

  it("fails on a TTS error unless the mode only needs an answer", async () => {
    seedJob();
    st.speech = new Error("TTS down");
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.job).toMatchObject({ outcome: "failed", reason: "failed", digits: null });
    seedJob({ resultMode: "answered" });
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.job).toMatchObject({ outcome: "success", reason: "answered" });
  });

  it("still finishes when hangup throws", async () => {
    seedJob();
    ariMock.hangup.mockRejectedValueOnce(new Error("gone"));
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.job!.outcome).toBe("success");
  });

  it("collects DTMF after an interruptible playback", async () => {
    seedJob({ resultMode: "dtmf" });
    ariMock.waitDtmfDigits.mockResolvedValueOnce("42");
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(ariMock.playAndWait).toHaveBeenCalledWith("c1", expect.any(String), 120_000, { interruptible: true });
    expect(ariMock.waitDtmfDigits).toHaveBeenCalledWith("c1", { maxDigits: 16, firstTimeoutMs: 8000, interDigitMs: 3000 });
    expect(st.job).toMatchObject({ outcome: "success", reason: "dtmf", digits: "42" });
  });

  it("joins digits pressed during playback with later ones", async () => {
    seedJob({ resultMode: "dtmf" });
    ariMock.takeDtmfBuffer.mockReturnValueOnce("12");
    ariMock.waitDtmfDigits.mockResolvedValueOnce("3");
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(ariMock.waitDtmfDigits).toHaveBeenCalledWith("c1", { maxDigits: 14, firstTimeoutMs: 3000, interDigitMs: 3000 });
    expect(st.job!.digits).toBe("123");
  });

  it("reports no-digit when the caller pressed nothing", async () => {
    seedJob({ resultMode: "dtmf" });
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(st.job).toMatchObject({ outcome: "failed", reason: "no-digit" });
  });

  it("caps a full DTMF buffer at 16 digits without waiting for more", async () => {
    seedJob({ resultMode: "dtmf" });
    ariMock.takeDtmfBuffer.mockReturnValueOnce("12345678901234567890");
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(ariMock.waitDtmfDigits).not.toHaveBeenCalled();
    expect(st.job!.digits).toBe("1234567890123456");
  });

  it("keeps buffered digits but stops waiting when the caller hung up", async () => {
    seedJob({ resultMode: "dtmf" });
    ariMock.takeDtmfBuffer.mockReturnValueOnce("7");
    ariMock.playAndWait.mockImplementationOnce(async () => {
      ariMock.handlers.channelDestroyed!("c1", 16);
      return true;
    });
    await settle(runAnnounceOnChannel("c1", "job-1"));
    expect(ariMock.waitDtmfDigits).not.toHaveBeenCalled();
    expect(st.job).toMatchObject({ outcome: "success", digits: "7" });
  });

  it("does not leave the job pending when the run fails unexpectedly", async () => {
    seedJob({ webhookUrl: "https://hook" });
    ariMock.answer.mockRejectedValueOnce(new Error("ARI unreachable"));
    const failed = expect(runAnnounceOnChannel("c1", "job-1")).rejects.toThrow("ARI unreachable");
    await vi.runAllTimersAsync();
    await failed;
    expect(st.job).toMatchObject({ status: "done", outcome: "failed", reason: "failed" });
    expect(webhookCalls[0]!.body).toMatchObject({ ok: false, reason: "failed" });
  });

  it("rethrows the original error even if marking the job failed also fails", async () => {
    seedJob();
    st.finishFails = true;
    ariMock.answer.mockRejectedValueOnce(new Error("ARI unreachable"));
    const failed = expect(runAnnounceOnChannel("c1", "job-1")).rejects.toThrow("ARI unreachable");
    await vi.runAllTimersAsync();
    await failed;
    expect(st.job!.outcome).toBe("pending");
  });
});

describe("finishAnnounce", () => {
  it("is a no-op once the job left pending", async () => {
    seedJob({ outcome: "success", webhookUrl: "https://hook" });
    await finishAnnounce("job-1", { ok: false, reason: "failed", digits: null });
    expect(webhookCalls).toHaveLength(0);
    expect(st.job!.outcome).toBe("success");
  });

  it("keeps an existing recording id in the webhook when none is passed", async () => {
    seedJob({ webhookUrl: "https://hook", recordingId: "rec-old" });
    await finishAnnounce("job-1", { ok: true, reason: "answered", digits: null });
    expect(webhookCalls[0]!.body.recordingId).toBe("rec-old");
  });
});

describe("announcePublic / openRecording", () => {
  it("maps outcome to ok (null while pending)", () => {
    const j = seedJob();
    expect(announcePublic(j)).toMatchObject({ id: "job-1", mode: "played", ok: null });
    expect(announcePublic({ ...j, outcome: "success" }).ok).toBe(true);
    expect(announcePublic({ ...j, outcome: "failed" }).ok).toBe(false);
  });

  it("streams a recording with a type from its extension", async () => {
    vi.useRealTimers();
    expect(openRecording(path.join(recDir, "missing.wav"))).toBeNull();
    for (const [name, type] of [
      ["a.wav", "audio/wav"],
      ["a.ogg", "audio/ogg"],
      ["a.OPUS", "audio/ogg"],
      ["a.mp3", "application/octet-stream"],
    ] as const) {
      const p = path.join(recDir, name);
      writeFileSync(p, "x");
      const r = openRecording(p)!;
      expect(r.type).toBe(type);
      expect(r.stream).toBeInstanceOf(Readable);
      let body = "";
      for await (const c of r.stream) body += String(c);
      expect(body).toBe("x");
    }
  });
});
