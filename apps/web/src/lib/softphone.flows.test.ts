import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";

/**
 * Call flows against a scripted sip.js double: registration, reconnect, outgoing and
 * incoming calls, hold, mute, transfer, consult, DTMF and hangup.
 */
const sip = vi.hoisted(() => {
  class Emitter<T> {
    listeners: Array<(v: T) => void> = [];
    addListener(fn: (v: T) => void) {
      this.listeners.push(fn);
    }
    emit(v: T) {
      for (const fn of [...this.listeners]) fn(v);
    }
  }
  const SessionState = {
    Initial: "Initial",
    Establishing: "Establishing",
    Established: "Established",
    Terminating: "Terminating",
    Terminated: "Terminated",
  } as const;
  const RegistererState = {
    Initial: "Initial",
    Registered: "Registered",
    Unregistered: "Unregistered",
    Terminated: "Terminated",
  } as const;
  const TransportState = {
    Connecting: "Connecting",
    Connected: "Connected",
    Disconnecting: "Disconnecting",
    Disconnected: "Disconnected",
  } as const;

  type Uri = { raw: string; user: string; toString(): string };
  const makeURI = (s: string): Uri | undefined => {
    if (s.includes("invalid")) return undefined;
    const user = s.replace(/^sip:/, "").split("@")[0] ?? "";
    return { raw: s, user, toString: () => s };
  };

  /** Knobs a test turns before the code under test reaches sip.js. */
  /** The first INVITE just resolves; a re-INVITE on a live call (hold/resume) is accepted. */
  const acceptInvite = async (s: { state: string }, opts?: unknown): Promise<void> => {
    if (s.state === SessionState.Established) {
      (opts as { requestDelegate?: { onAccept?: () => void } } | undefined)?.requestDelegate?.onAccept?.();
    }
  };

  const script = {
    start: async (): Promise<void> => {},
    register: async (_reg: Registerer, _opts?: unknown): Promise<void> => {
      _reg.setState(RegistererState.Registered);
    },
    invite: async (_s: { state: string }, _opts?: unknown): Promise<void> => {},
  };

  class UserAgent {
    static instances: UserAgent[] = [];
    static makeURI = makeURI;
    options: Record<string, unknown>;
    delegate?: { onInvite?: (inv: unknown) => void };
    transport = { stateChange: new Emitter<string>() };
    start = vi.fn(() => script.start());
    stop = vi.fn(async () => {});
    constructor(options: Record<string, unknown>) {
      this.options = options;
      UserAgent.instances.push(this);
    }
  }

  class Registerer {
    static instances: Registerer[] = [];
    state: string = RegistererState.Initial;
    stateChange = new Emitter<string>();
    register = vi.fn((opts?: unknown) => script.register(this, opts));
    unregister = vi.fn(async () => {});
    constructor(
      public ua: UserAgent,
      public opts: unknown,
    ) {
      Registerer.instances.push(this);
    }
    setState(s: string) {
      this.state = s;
      this.stateChange.emit(s);
    }
  }

  class BaseSession {
    state: string = SessionState.Initial;
    stateChange = new Emitter<string>();
    sessionDescriptionHandler: unknown = undefined;
    sessionDescriptionHandlerOptionsReInvite: Record<string, unknown> = {};
    invite = vi.fn((opts?: unknown) => script.invite(this, opts));
    bye = vi.fn(async () => {});
    refer = vi.fn(async (_target: unknown, opts?: { requestDelegate?: { onAccept?: () => void } }) => {
      opts?.requestDelegate?.onAccept?.();
    });
    info = vi.fn(async (_opts: unknown) => {});
    setState(s: string) {
      this.state = s;
      this.stateChange.emit(s);
    }
  }

  class Inviter extends BaseSession {
    static instances: Inviter[] = [];
    remoteIdentity: { uri: Uri };
    dialog?: { id?: { callId?: string; localTag?: string; remoteTag?: string } };
    cancel = vi.fn(async () => {});
    constructor(
      public ua: UserAgent,
      public target: Uri,
    ) {
      super();
      this.remoteIdentity = { uri: target };
      Inviter.instances.push(this);
    }
  }

  class Invitation extends BaseSession {
    remoteIdentity: { uri?: { user?: string }; displayName?: string };
    accept = vi.fn(async (_opts?: unknown) => {});
    reject = vi.fn(async (_opts?: unknown) => {});
    constructor(remoteIdentity: { uri?: { user?: string }; displayName?: string } = { uri: { user: "2001" } }) {
      super();
      this.remoteIdentity = remoteIdentity;
    }
  }

  /** Stand-in for SIP.js's web SDH: only what early-ice touches. */
  const Web = {
    defaultSessionDescriptionHandlerFactory: () => (session: unknown, options: unknown) => ({
      session,
      options,
      peerConnectionDelegate: undefined as unknown,
      iceGatheringComplete: () => undefined,
      waitForIceGatheringComplete: async () => undefined,
    }),
  };

  return {
    Emitter,
    SessionState,
    RegistererState,
    TransportState,
    UserAgent,
    Registerer,
    Inviter,
    Invitation,
    Web,
    script,
    acceptInvite,
  };
});

vi.mock("sip.js", () => ({
  UserAgent: sip.UserAgent,
  Registerer: sip.Registerer,
  RegistererState: sip.RegistererState,
  Invitation: sip.Invitation,
  Inviter: sip.Inviter,
  SessionState: sip.SessionState,
  TransportState: sip.TransportState,
  Web: sip.Web,
}));

import { Softphone } from "./softphone";

const { SessionState, RegistererState, TransportState, UserAgent, Registerer, Inviter, Invitation } = sip;

// ---------- browser doubles ----------

class FakeMediaStream {
  tracks: unknown[] = [];
  addTrack(t: unknown) {
    this.tracks.push(t);
  }
  getTracks() {
    return this.tracks;
  }
}

type Osc = { type: string; frequency: { value: number }; connect: () => void; start: () => void; stop: () => void };

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static failCreate = false;
  static noStreamDest = false;
  static streamDestThrows = false;
  currentTime = 0;
  state: AudioContextState = "running";
  destination = { kind: "speakers" };
  oscillators: Osc[] = [];
  gains: Array<{ connect: ReturnType<typeof vi.fn> }> = [];
  resume = vi.fn(async () => {
    this.state = "running";
  });
  constructor() {
    if (FakeAudioContext.failCreate) throw new Error("no audio");
    FakeAudioContext.instances.push(this);
  }
  createGain() {
    const g = {
      gain: { value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
    };
    this.gains.push(g);
    return g;
  }
  createOscillator() {
    const o: Osc = { type: "sine", frequency: { value: 0 }, connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
    this.oscillators.push(o);
    return o;
  }
  get createMediaStreamDestination() {
    if (FakeAudioContext.noStreamDest) return undefined;
    return () => {
      if (FakeAudioContext.streamDestThrows) throw new Error("unsupported");
      return { kind: "ring-dest", stream: new FakeMediaStream() };
    };
  }
}

type Track = { kind: string; enabled: boolean; stop: ReturnType<typeof vi.fn> };
const track = (kind = "audio"): Track => ({ kind, enabled: true, stop: vi.fn() });

/** A peer connection double with one audio sender and one audio receiver. */
function fakePc(opts: { inbound?: number; statsThrows?: boolean; dtmf?: unknown } = {}) {
  const senderTrack = track();
  const receiverTrack = track();
  const listeners = new Map<string, (ev: unknown) => void>();
  const sender = { track: senderTrack, replaceTrack: vi.fn(async () => {}), dtmf: opts.dtmf };
  const transceiver = {
    sender: { track: senderTrack },
    receiver: { track: receiverTrack },
    setCodecPreferences: vi.fn(),
  };
  const pc = {
    senderTrack,
    receiverTrack,
    sender,
    transceiver,
    listeners,
    getSenders: () => [sender],
    getReceivers: () => [{ track: receiverTrack }, { track: null }],
    getTransceivers: () => [transceiver, { sender: { track: null }, receiver: { track: track("video") } }],
    addEventListener: vi.fn((name: string, fn: (ev: unknown) => void) => listeners.set(name, fn)),
    removeEventListener: vi.fn((name: string) => listeners.delete(name)),
    getStats: vi.fn(async () => {
      if (opts.statsThrows) throw new Error("closed");
      return new Map<string, unknown>([
        ["a", { type: "inbound-rtp", kind: "audio", packetsReceived: opts.inbound ?? 0 }],
        ["b", { type: "inbound-rtp", kind: "video", packetsReceived: 50 }],
        ["c", { type: "outbound-rtp", kind: "audio" }],
      ]);
    }),
  };
  return pc;
}

let gum: ReturnType<typeof vi.fn>;
let enumerate: ReturnType<typeof vi.fn>;
let play: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;
const saved: Record<string, unknown> = {};

function stream(tracks: Track[] = [track()]) {
  return { getTracks: () => tracks, getAudioTracks: () => tracks.filter((t) => t.kind === "audio") };
}

beforeEach(() => {
  UserAgent.instances = [];
  Registerer.instances = [];
  Inviter.instances = [];
  sip.script.start = async () => {};
  sip.script.register = async (reg) => reg.setState(RegistererState.Registered);
  sip.script.invite = sip.acceptInvite;
  FakeAudioContext.instances = [];
  FakeAudioContext.failCreate = false;
  FakeAudioContext.noStreamDest = false;
  FakeAudioContext.streamDestThrows = false;
  localStorage.clear();
  for (const k of ["AudioContext", "MediaStream", "RTCRtpSender", "Notification", "fetch"]) {
    saved[k] = (globalThis as Record<string, unknown>)[k];
  }
  (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;
  (globalThis as Record<string, unknown>).RTCRtpSender = {
    getCapabilities: () => ({
      codecs: [{ mimeType: "audio/opus" }, { mimeType: "audio/PCMA" }, { mimeType: "audio/PCMU" }],
    }),
  };
  gum = vi.fn(async () => stream());
  enumerate = vi.fn(async () => []);
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: gum, enumerateDevices: enumerate },
    configurable: true,
  });
  play = vi.fn(() => Promise.resolve());
  HTMLMediaElement.prototype.play = play as never;
  HTMLMediaElement.prototype.pause = vi.fn();
  fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ iceServers: [{ urls: "turns:turn.example:443" }] }) }));
  (globalThis as Record<string, unknown>).fetch = fetchMock;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) (globalThis as Record<string, unknown>)[k] = v;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const creds = { extension: "101", password: "pw", domain: "pbx.example", displayName: "Ali" };

type Internals = {
  ua: InstanceType<typeof UserAgent> | null;
  registerer: InstanceType<typeof Registerer> | null;
  preferredMicId: string;
  preferredSpeakerId: string;
  preferredRingId: string;
  consultSession: unknown;
  remoteAudio: HTMLAudioElement;
  ringAudio: HTMLAudioElement;
  reconnectAttempt: number;
};
const inner = (sp: Softphone) => sp as unknown as Internals;

async function connected() {
  const sp = new Softphone();
  const statuses: string[] = [];
  const phases: Array<[string, unknown]> = [];
  sp.onStatus = (s) => statuses.push(s);
  sp.onCallPhase = (p, info) => phases.push([p, info]);
  sp.onSession = vi.fn();
  await sp.connect(creds);
  const ua = UserAgent.instances.at(-1)!;
  return { sp, ua, statuses, phases };
}

function incoming(ua: InstanceType<typeof UserAgent>, identity?: ConstructorParameters<typeof Invitation>[0]) {
  const inv = new Invitation(identity);
  ua.delegate!.onInvite!(inv);
  return inv;
}

/** Dial with the invite left pending so ringing / answer can be scripted. */
async function dialed(sp: Softphone, pc = fakePc()) {
  sip.script.invite = async (s) => {
    s.sessionDescriptionHandler = { peerConnection: pc };
  };
  await sp.dial("1002", "pbx.example");
  sip.script.invite = sip.acceptInvite;
  return { inviter: Inviter.instances.at(-1)!, pc };
}

describe("connect / register", () => {
  it("registers the WebRTC sibling user over the page websocket with API ICE servers", async () => {
    const { sp, ua, statuses } = await connected();
    expect(statuses.slice(0, 2)).toEqual(["connecting", "registered"]);
    expect(sp.status).toBe("registered");
    expect((ua.options.uri as { raw: string }).raw).toBe("sip:101w@pbx.example");
    expect(ua.options.authorizationUsername).toBe("101w");
    expect(ua.options.authorizationPassword).toBe("pw");
    expect((ua.options.transportOptions as { server: string }).server).toBe(
      `ws://${window.location.host}/asterisk-ws`,
    );
    const sdh = ua.options.sessionDescriptionHandlerFactoryOptions as {
      constraints: unknown;
      peerConnectionConfiguration: { iceServers: unknown };
    };
    expect(sdh.constraints).toEqual({ audio: true, video: false });
    expect(sdh.peerConnectionConfiguration.iceServers).toEqual([{ urls: "turns:turn.example:443" }]);
    // SDP goes out on the first usable candidate (relay here: TURN is configured),
    // with a 3 s cap instead of SIP.js's 5 s.
    expect((sdh as unknown as { iceGatheringTimeout: number }).iceGatheringTimeout).toBe(3000);
    const factory = ua.options.sessionDescriptionHandlerFactory as (s: unknown, o: unknown) => {
      session: unknown;
      options: unknown;
      peerConnectionDelegate?: { onicecandidate?: unknown };
    };
    const made = factory("session", { o: 1 });
    expect(made.session).toBe("session");
    expect(made.options).toEqual({ o: 1 });
    expect(typeof made.peerConnectionDelegate?.onicecandidate).toBe("function");
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/ice-servers", { credentials: "include" });
    expect(Registerer.instances[0]!.opts).toEqual({ expires: 90 });
  });

  it("uses the page host when the SIP domain is localhost or empty", async () => {
    const sp = new Softphone();
    await sp.connect({ ...creds, domain: "localhost" });
    expect((UserAgent.instances[0]!.options.uri as { raw: string }).raw).toBe(`sip:101w@${window.location.hostname}`);
    await sp.connect({ ...creds, domain: "" });
    expect((UserAgent.instances[1]!.options.uri as { raw: string }).raw).toBe(`sip:101w@${window.location.hostname}`);
    await sp.connect({ ...creds, domain: "127.0.0.1" });
    expect((UserAgent.instances[2]!.options.uri as { raw: string }).raw).toBe(`sip:101w@${window.location.hostname}`);
  });

  it("ignores a websocket URL on a plain-http page", async () => {
    const sp = new Softphone();
    await sp.connect({ ...creds, websocketUrl: "wss://pbx.example/ws" });
    expect((UserAgent.instances[0]!.options.transportOptions as { server: string }).server).toContain("ws://");
  });

  it("falls back to public STUN when the ICE endpoint fails, is not ok, or is empty", async () => {
    const stun = [{ urls: "stun:stun.l.google.com:19302" }];
    const ice = () =>
      (UserAgent.instances.at(-1)!.options.sessionDescriptionHandlerFactoryOptions as {
        peerConnectionConfiguration: { iceServers: unknown };
      }).peerConnectionConfiguration.iceServers;
    const sp = new Softphone();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await sp.connect(creds);
    expect(ice()).toEqual(stun);
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    await sp.connect(creds);
    expect(ice()).toEqual(stun);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ iceServers: [] }) });
    await sp.connect(creds);
    expect(ice()).toEqual(stun);
  });

  it("adds the build-time TURN server when the API gave none", async () => {
    vi.stubEnv("VITE_TURN_URL", " turn:turn.example:3478 ");
    fetchMock.mockRejectedValue(new Error("offline"));
    const sp = new Softphone();
    await sp.connect(creds);
    const ice = (UserAgent.instances[0]!.options.sessionDescriptionHandlerFactoryOptions as {
      peerConnectionConfiguration: { iceServers: unknown[] };
    }).peerConnectionConfiguration.iceServers;
    expect(ice).toEqual([
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "turn:turn.example:3478", username: "monosip", credential: "turnpass" },
    ]);

    vi.stubEnv("VITE_TURN_USERNAME", "u1");
    vi.stubEnv("VITE_TURN_CREDENTIAL", "c1");
    await sp.connect(creds);
    const ice2 = (UserAgent.instances[1]!.options.sessionDescriptionHandlerFactoryOptions as {
      peerConnectionConfiguration: { iceServers: Array<{ username?: string }> };
    }).peerConnectionConfiguration.iceServers;
    expect(ice2[1]).toMatchObject({ username: "u1", credential: "c1" });
  });

  it("does not add the build-time TURN server when the API already sent one", async () => {
    vi.stubEnv("VITE_TURN_URL", "turn:turn.example:3478");
    const sp = new Softphone();
    await sp.connect(creds);
    const ice = (UserAgent.instances[0]!.options.sessionDescriptionHandlerFactoryOptions as {
      peerConnectionConfiguration: { iceServers: unknown[] };
    }).peerConnectionConfiguration.iceServers;
    expect(ice).toHaveLength(1);
  });

  it("rejects an extension that makes no SIP URI", async () => {
    const sp = new Softphone();
    await expect(sp.connect({ ...creds, domain: "invalid.example" })).rejects.toThrow("Invalid SIP URI");
  });

  it("treats a registration that settles without an event as registered", async () => {
    sip.script.register = async (reg) => {
      reg.state = RegistererState.Registered;
    };
    const { sp, statuses } = await connected();
    expect(sp.status).toBe("registered");
    expect(statuses).toEqual(["connecting", "registered"]);
  });

  it("stays connecting while the registrar has not answered", async () => {
    sip.script.register = async () => {};
    const { sp } = await connected();
    expect(sp.status).toBe("connecting");
  });

  it("unregisters and stops the previous agent when connecting again", async () => {
    const { sp, ua } = await connected();
    const reg = Registerer.instances[0]!;
    await sp.connect(creds);
    expect(reg.unregister).toHaveBeenCalled();
    expect(ua.stop).toHaveBeenCalled();
    // The replaced socket closing late must not count as a lost link.
    ua.transport.stateChange.emit(TransportState.Disconnected);
    reg.setState(RegistererState.Unregistered);
    expect(sp.status).toBe("registered");
  });

  it("turns a websocket 1006 failure into an actionable message and retries", async () => {
    vi.useFakeTimers();
    sip.script.start = async () => {
      throw new Error("WebSocket closed wss://x (code: 1006)");
    };
    const sp = new Softphone();
    await expect(sp.connect(creds)).rejects.toThrow(/SIP WebSocket failed \(ws:\/\/.*\/asterisk-ws\)\. Accept the HTTPS/);
    expect(sp.status).toBe("error");
    sip.script.start = async () => {};
    await vi.advanceTimersByTimeAsync(2000);
    expect(UserAgent.instances).toHaveLength(2);
    expect(sp.status).toBe("registered");
    expect(inner(sp).reconnectAttempt).toBe(0);
  });

  it("rethrows other start failures unchanged, or swallows them when asked", async () => {
    const boom = new Error("boom");
    sip.script.start = async () => {
      throw boom;
    };
    const sp = new Softphone();
    await expect(sp.connect(creds)).rejects.toBe(boom);
    await expect(sp.connect(creds, false)).resolves.toBeUndefined();
    sip.script.start = async () => {
      throw "plain";
    };
    await expect(sp.connect(creds)).rejects.toBe("plain");
    await sp.disconnect(true);
  });

  it("stays quiet when start fails after the user left", async () => {
    let fail!: (e: Error) => void;
    sip.script.start = () => new Promise<void>((_, rej) => (fail = rej));
    const sp = new Softphone();
    const onStatus = vi.fn();
    sp.onStatus = onStatus;
    const pending = sp.connect(creds);
    await vi.waitFor(() => expect(UserAgent.instances).toHaveLength(1));
    await sp.disconnect(true);
    fail(new Error("closed"));
    await expect(pending).resolves.toBeUndefined();
    expect(onStatus).not.toHaveBeenCalledWith("error", undefined);
  });

  it("does not register when the user left while the agent was starting", async () => {
    let started!: () => void;
    sip.script.start = () => new Promise<void>((res) => (started = res));
    const sp = new Softphone();
    const pending = sp.connect(creds);
    await vi.waitFor(() => expect(UserAgent.instances).toHaveLength(1));
    await sp.disconnect(true);
    started();
    await pending;
    expect(Registerer.instances).toHaveLength(0);
  });

  it("abandons a connect when the user left during teardown of the old agent", async () => {
    const { sp, ua } = await connected();
    let stopped!: () => void;
    ua.stop.mockImplementationOnce(() => new Promise<void>((res) => (stopped = res)));
    const pending = sp.connect(creds);
    await vi.waitFor(() => expect(ua.stop).toHaveBeenCalled());
    const leaving = sp.disconnect(true);
    stopped();
    await pending;
    await leaving;
    expect(UserAgent.instances).toHaveLength(1);
  });

  it("ignores a failing ua.stop during teardown", async () => {
    const { sp, ua } = await connected();
    ua.stop.mockRejectedValueOnce(new Error("already closed"));
    await expect(sp.disconnect()).resolves.toBeUndefined();
    expect(sp.status).toBe("idle");
  });
});

describe("lost link and reconnect", () => {
  it("reconnects with backoff when the socket drops and resets on success", async () => {
    vi.useFakeTimers();
    const { sp, ua, statuses } = await connected();
    sip.script.start = async () => {
      throw new Error("down");
    };
    ua.transport.stateChange.emit(TransportState.Disconnected);
    expect(sp.status).toBe("error");
    expect(statuses.at(-1)).toBe("error");
    // 2s, 4s, 8s, then capped at 15s.
    await vi.advanceTimersByTimeAsync(2000);
    expect(UserAgent.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(UserAgent.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(UserAgent.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(8000);
    expect(UserAgent.instances).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(UserAgent.instances).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(UserAgent.instances).toHaveLength(5);
    sip.script.start = async () => {};
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sp.status).toBe("registered");
    expect(inner(sp).reconnectAttempt).toBe(0);
  });

  it("treats an unregistered registrar as a lost link", async () => {
    vi.useFakeTimers();
    const { sp } = await connected();
    Registerer.instances[0]!.setState(RegistererState.Unregistered);
    expect(sp.status).toBe("error");
    await vi.advanceTimersByTimeAsync(2000);
    expect(UserAgent.instances).toHaveLength(2);
  });

  it("does not reconnect after the user disconnects mid-recovery", async () => {
    vi.useFakeTimers();
    const { sp, ua } = await connected();
    let stopped!: () => void;
    ua.stop.mockImplementationOnce(() => new Promise<void>((res) => (stopped = res)));
    ua.transport.stateChange.emit(TransportState.Disconnected);
    // A second drop while recovering is ignored.
    ua.transport.stateChange.emit(TransportState.Disconnected);
    const leaving = sp.disconnect(true);
    stopped();
    await leaving;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(UserAgent.instances).toHaveLength(1);
  });

  it("ends a live call locally when the PBX goes away", async () => {
    vi.useFakeTimers();
    const { sp, ua, phases } = await connected();
    const { inviter } = await dialed(sp);
    inviter.setState(SessionState.Established);
    vi.setSystemTime(Date.now() + 7000);
    ua.transport.stateChange.emit(TransportState.Disconnected);
    expect(sp.session).toBeNull();
    expect(phases.at(-1)).toEqual(["ended", { seconds: 7, peer: "1002", reason: "remote" }]);
    expect(sp.onSession).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(2500);
    expect(sp.callPhase).toBe("idle");
  });

  it("only clears a finished call's session when the PBX goes away", async () => {
    vi.useFakeTimers();
    const { sp, ua, phases } = await connected();
    sp.session = new Invitation() as never;
    sp.callPhase = "ended";
    const before = phases.length;
    ua.transport.stateChange.emit(TransportState.Disconnected);
    expect(sp.session).toBeNull();
    expect(phases.length).toBe(before);
    expect(sp.onSession).toHaveBeenLastCalledWith(null);
  });

  it("skips the reconnect timer once stopped", async () => {
    vi.useFakeTimers();
    const sp = new Softphone();
    const priv = sp as unknown as { scheduleReconnect(): void; tryReconnect(): Promise<void>; connectOpts: unknown };
    priv.scheduleReconnect();
    await priv.tryReconnect();
    expect(UserAgent.instances).toHaveLength(0);
  });
});

describe("registration probe", () => {
  it("re-registers every 20s while the registrar answers", async () => {
    vi.useFakeTimers();
    await connected();
    const reg = Registerer.instances[0]!;
    sip.script.register = async (_r, opts) => {
      (opts as { requestDelegate: { onAccept(): void } }).requestDelegate.onAccept();
    };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reg.register).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reg.register).toHaveBeenCalledTimes(3);
  });

  it("stops probing after a rejected re-register", async () => {
    vi.useFakeTimers();
    const { sp } = await connected();
    const reg = Registerer.instances[0]!;
    sip.script.register = async (_r, opts) => {
      (opts as { requestDelegate: { onReject(): void } }).requestDelegate.onReject();
    };
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(reg.register).toHaveBeenCalledTimes(2);
    expect(sp.status).toBe("registered");
  });

  it("keeps probing when the re-register throws", async () => {
    vi.useFakeTimers();
    await connected();
    const reg = Registerer.instances[0]!;
    sip.script.register = async () => {
      throw new Error("busy");
    };
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reg.register).toHaveBeenCalledTimes(3);
  });

  it("drops the link when a probe gets no answer in 10s, and a late answer is ignored", async () => {
    vi.useFakeTimers();
    const { sp } = await connected();
    let accept!: () => void;
    sip.script.register = async (_r, opts) => {
      accept = (opts as { requestDelegate: { onAccept(): void } }).requestDelegate.onAccept;
    };
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sp.status).toBe("error");
    accept();
    expect(sp.status).toBe("error");
  });

  it("skips a probe while not registered", async () => {
    vi.useFakeTimers();
    const { sp } = await connected();
    const reg = Registerer.instances[0]!;
    sp.status = "connecting";
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reg.register).toHaveBeenCalledTimes(1);
  });
});

describe("outgoing call", () => {
  it("refuses to dial before connecting, an empty number or an invalid target", async () => {
    const sp = new Softphone();
    await expect(sp.dial("1002", "pbx.example")).rejects.toThrow("Not connected");
    await sp.connect(creds);
    await expect(sp.dial("abc", "pbx.example")).rejects.toThrow("Enter a number");
    await expect(sp.dial("1002", "invalid")).rejects.toThrow("Invalid target");
  });

  it("dials the sanitised number, plays ringback and reorders codecs to PCMU first", async () => {
    const { sp, ua, phases } = await connected();
    (ua.options.sessionDescriptionHandlerFactoryOptions as { constraints: unknown }).constraints = { audio: { deviceId: "x" } };
    await sp.dial("+90 (532) 1#", "pbx.example");
    const inviter = Inviter.instances[0]!;
    expect(inviter.target.raw).toBe("sip:905321#@pbx.example");
    expect(sp.session).toBe(inviter);
    expect(sp.onSession).toHaveBeenCalledWith(inviter);
    expect(phases.at(-1)).toEqual(["dialing", { seconds: 0, peer: "905321#", reason: undefined }]);
    expect((ua.options.sessionDescriptionHandlerFactoryOptions as { constraints: unknown }).constraints).toEqual({
      audio: true,
      video: false,
    });
    // ringback is the flat 440 + 480 pair
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.oscillators.map((o) => o.frequency.value)).toEqual([440, 480]);
    expect(play).toHaveBeenCalled();

    const modifier = (inviter.invite.mock.calls[0]![0] as {
      sessionDescriptionHandlerModifiers: Array<(d: RTCSessionDescriptionInit) => Promise<RTCSessionDescriptionInit>>;
    }).sessionDescriptionHandlerModifiers[0]!;
    const sdp = [
      "v=0",
      "o=- 1 2 IN IP4 127.0.0.1",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111 9 8 0 101 13",
      "a=rtpmap:111 opus/48000/2",
      "a=rtpmap:9 G722/8000",
      "a=rtpmap:8 PCMA/8000",
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:101 telephone-event/8000",
    ].join("\n");
    const out = await modifier({ type: "offer", sdp });
    expect(out.sdp!.split("\r\n")[2]).toBe("m=audio 9 UDP/TLS/RTP/SAVPF 0 8 9 101 13 111");
    expect(out.type).toBe("offer");
    const noSdp = { type: "offer" } as RTCSessionDescriptionInit;
    expect(await modifier(noSdp)).toBe(noSdp);
    const video = { type: "offer", sdp: "v=0\r\nm=video 9 RTP 96" } as RTCSessionDescriptionInit;
    expect(await modifier(video)).toBe(video);
  });

  it("applies the saved mic and speaker after the INVITE goes out", async () => {
    const { sp } = await connected();
    inner(sp).preferredMicId = "mic-1";
    inner(sp).preferredSpeakerId = "spk-1";
    const setSinkId = vi.fn(async () => {});
    (inner(sp).remoteAudio as unknown as { setSinkId: unknown }).setSinkId = setSinkId;
    const pc = fakePc();
    const newTrack = track();
    gum.mockImplementation(async () => stream([newTrack]));
    await dialed(sp, pc);
    expect(gum).toHaveBeenCalledWith({ audio: { deviceId: "mic-1" } });
    expect(pc.sender.replaceTrack).toHaveBeenCalledWith(newTrack);
    expect(setSinkId).toHaveBeenCalledWith("spk-1");
  });

  it("turns a refused microphone into a friendly error and clears the call", async () => {
    const { sp } = await connected();
    sip.script.invite = async () => {
      throw Object.assign(new Error("x"), { name: "NotAllowedError" });
    };
    await expect(sp.dial("1002", "pbx.example")).rejects.toThrow("Microphone permission is required");
    expect(sp.session).toBeNull();
    expect(sp.onSession).toHaveBeenLastCalledWith(null);
  });

  it("goes active on answer, warns once when no RTP arrives, and ends remotely", async () => {
    vi.useFakeTimers();
    const { sp, phases } = await connected();
    const onMediaWarning = vi.fn();
    sp.onMediaWarning = onMediaWarning;
    const { inviter, pc } = await dialed(sp);
    inviter.setState(SessionState.Establishing);
    expect(sp.callPhase).toBe("dialing");
    vi.setSystemTime(Date.now() + 3000);
    inviter.setState(SessionState.Established);
    expect(sp.callPhase).toBe("active");
    expect(inner(sp).remoteAudio.muted).toBe(false);
    expect(pc.addEventListener).toHaveBeenCalledWith("track", expect.any(Function));
    // PCMU first, then the rest; only audio transceivers are touched.
    expect(pc.transceiver.setCodecPreferences).toHaveBeenCalledWith([
      { mimeType: "audio/PCMU" },
      { mimeType: "audio/PCMA" },
      { mimeType: "audio/opus" },
    ]);
    // Re-attaching swaps the track listener instead of stacking another.
    expect(pc.removeEventListener).toHaveBeenCalledWith("track", expect.any(Function));
    await vi.advanceTimersByTimeAsync(4000);
    expect(onMediaWarning).toHaveBeenCalledWith("no_rtp");
    await (sp as unknown as { checkRemoteRtp(): Promise<void> }).checkRemoteRtp();
    expect(onMediaWarning).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 10_000);
    const audio = inner(sp).remoteAudio;
    inviter.setState(SessionState.Terminated);
    expect(phases.at(-1)).toEqual(["ended", { seconds: 17, peer: "1002", reason: "remote" }]);
    expect(sp.session).toBeNull();
    expect(audio.srcObject).not.toBeNull();
    await vi.advanceTimersByTimeAsync(600);
    expect(audio.srcObject).toBeNull();
    await vi.advanceTimersByTimeAsync(1900);
    expect(sp.callPhase).toBe("idle");
  });

  it("stays quiet when RTP flows, stats fail, or the call has no peer connection", async () => {
    vi.useFakeTimers();
    for (const pc of [fakePc({ inbound: 12 }), fakePc({ statsThrows: true })]) {
      const { sp } = await connected();
      const onMediaWarning = vi.fn();
      sp.onMediaWarning = onMediaWarning;
      const { inviter } = await dialed(sp, pc);
      inviter.setState(SessionState.Established);
      await vi.advanceTimersByTimeAsync(4000);
      expect(pc.getStats).toHaveBeenCalled();
      expect(onMediaWarning).not.toHaveBeenCalled();
    }
    const { sp } = await connected();
    const onMediaWarning = vi.fn();
    sp.onMediaWarning = onMediaWarning;
    sip.script.invite = async () => {};
    await sp.dial("1002", "pbx.example");
    Inviter.instances.at(-1)!.setState(SessionState.Established);
    await vi.advanceTimersByTimeAsync(4000);
    expect(onMediaWarning).not.toHaveBeenCalled();
  });

  it("plays remote audio tracks as they arrive and stops the ringback", async () => {
    const { sp } = await connected();
    const { inviter, pc } = await dialed(sp);
    inviter.setState(SessionState.Establishing);
    const ctx = FakeAudioContext.instances[0]!;
    const handler = pc.listeners.get("track")!;
    const early = track();
    handler({ track: track("video") });
    handler({ track: early });
    handler({ track: early });
    const remote = inner(sp).remoteAudio.srcObject as unknown as FakeMediaStream;
    expect(remote.getTracks().filter((t) => t === early)).toHaveLength(1);
    expect(inner(sp).remoteAudio.muted).toBe(false);
    // ringback stopped: no new tick after its interval
    expect(ctx.oscillators).toHaveLength(2);
  });

  it("survives a browser with no codec preferences API", async () => {
    (globalThis as Record<string, unknown>).RTCRtpSender = { getCapabilities: () => ({ codecs: [] }) };
    const { sp } = await connected();
    const { inviter, pc } = await dialed(sp);
    inviter.setState(SessionState.Established);
    expect(pc.transceiver.setCodecPreferences).not.toHaveBeenCalled();
    (globalThis as Record<string, unknown>).RTCRtpSender = {
      getCapabilities: () => {
        throw new Error("old");
      },
    };
    expect(() => inviter.setState(SessionState.Established)).not.toThrow();
  });
});

describe("hangup", () => {
  it("cancels a ringing outgoing call and reports a local end", async () => {
    vi.useFakeTimers();
    const { sp, phases } = await connected();
    const { inviter } = await dialed(sp);
    inviter.state = SessionState.Establishing;
    await sp.hangup();
    expect(inviter.cancel).toHaveBeenCalled();
    expect(phases.at(-1)).toEqual(["ended", { seconds: 0, peer: "1002", reason: "local" }]);
    // The late Terminated does not report a second end.
    inviter.setState(SessionState.Terminated);
    expect(phases.filter(([p]) => p === "ended")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(sp.callPhase).toBe("idle");
  });

  it("sends BYE on an answered call", async () => {
    const { sp } = await connected();
    const { inviter } = await dialed(sp);
    inviter.setState(SessionState.Established);
    await sp.hangup();
    expect(inviter.bye).toHaveBeenCalled();
    expect(sp.session).toBeNull();
  });

  it("declines a ringing incoming call with 486", async () => {
    const { sp, ua } = await connected();
    const inv = incoming(ua);
    inv.reject.mockRejectedValueOnce(new Error("gone"));
    await sp.hangup();
    expect(inv.reject).toHaveBeenCalledWith({ statusCode: 486, reasonPhrase: "Busy Here" });
    expect(sp.callPhase).toBe("ended");
  });

  it("just clears a session that is already ending", async () => {
    const { sp } = await connected();
    const { inviter } = await dialed(sp);
    inviter.state = SessionState.Terminating;
    await sp.hangup();
    expect(inviter.bye).not.toHaveBeenCalled();
    expect(inviter.cancel).not.toHaveBeenCalled();
    expect(sp.session).toBeNull();
  });

  it("goes idle with no call", async () => {
    const sp = new Softphone();
    const phases: string[] = [];
    sp.onCallPhase = (p) => phases.push(p);
    await sp.hangup();
    expect(phases).toEqual(["idle"]);
  });

  it("does not end a new call when the previous one reports Terminated late", async () => {
    vi.useFakeTimers();
    const { sp, phases } = await connected();
    const first = (await dialed(sp)).inviter;
    first.setState(SessionState.Established);
    await sp.hangup();
    // The user dials again before the PBX answered the BYE.
    const second = (await dialed(sp)).inviter;
    first.setState(SessionState.Terminated);
    expect(sp.session).toBe(second);
    expect(sp.callPhase).toBe("dialing");
    expect(phases.at(-1)![0]).toBe("dialing");
    // An early-establishing old call does not steal the media element either.
    first.setState(SessionState.Establishing);
    expect(sp.callPhase).toBe("dialing");
  });
});

describe("incoming call", () => {
  it("rings with the double ringtone, shows the caller and answers with PCMU first", async () => {
    const { sp, ua, phases } = await connected();
    const inv = incoming(ua, { uri: { user: "2001" } });
    expect(sp.session).toBe(inv);
    expect(sp.callPhase).toBe("ringing");
    expect(phases.at(-1)).toEqual(["ringing", { seconds: 0, peer: "2001", reason: undefined }]);
    expect(inner(sp).remoteAudio.muted).toBe(true);
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.oscillators.map((o) => o.frequency.value)).toEqual([880, 1175, 880, 1175]);
    expect(ctx.oscillators.every((o) => o.type === "triangle")).toBe(true);

    const pc = fakePc();
    inv.sessionDescriptionHandler = { peerConnection: pc };
    inv.setState(SessionState.Establishing);
    // Early media during ringing stays muted and keeps our ringtone.
    pc.listeners.get("track")!({ track: track() });
    expect(inner(sp).remoteAudio.muted).toBe(true);

    inner(sp).preferredMicId = "mic-1";
    await sp.answer();
    expect(inv.accept).toHaveBeenCalledWith({ sessionDescriptionHandlerModifiers: [expect.any(Function)] });
    expect(pc.sender.replaceTrack).toHaveBeenCalled();
    inv.setState(SessionState.Established);
    expect(sp.callPhase).toBe("active");
    expect(inner(sp).remoteAudio.muted).toBe(false);
  });

  it("falls back to the display name and then to nothing for the caller", async () => {
    const { sp, ua } = await connected();
    incoming(ua, { displayName: "Reception" });
    expect(sp.callPhase).toBe("ringing");
    expect((sp as unknown as { callPeer: string }).callPeer).toBe("Reception");
    sp.session = null;
    incoming(ua, {});
    expect((sp as unknown as { callPeer: string }).callPeer).toBe("");
  });

  it("answers a second call with 486 Busy instead of replacing the live one", async () => {
    const { sp, ua } = await connected();
    const first = incoming(ua);
    const second = new Invitation();
    second.reject.mockRejectedValueOnce(new Error("gone"));
    ua.delegate!.onInvite!(second);
    expect(second.reject).toHaveBeenCalledWith({ statusCode: 486, reasonPhrase: "Busy Here" });
    expect(sp.session).toBe(first);
    // A terminated leftover session does not block a new call.
    first.state = SessionState.Terminated;
    const third = incoming(ua);
    expect(sp.session).toBe(third);
  });

  it("does nothing on answer without a ringing call", async () => {
    const sp = new Softphone();
    await expect(sp.answer()).resolves.toBeUndefined();
  });

  it("reports a failed accept as a friendly microphone error", async () => {
    const { sp, ua } = await connected();
    const inv = incoming(ua);
    inv.accept.mockRejectedValueOnce(new Error("Requested device not found"));
    await expect(sp.answer()).rejects.toThrow("No microphone found");
  });

  it("clears a stale saved mic and uses the default when the probe fails", async () => {
    const { sp, ua } = await connected();
    localStorage.setItem("monosip.audioDevices", JSON.stringify({ mic: "gone", speaker: "s" }));
    inner(sp).preferredMicId = "gone";
    incoming(ua);
    gum.mockRejectedValueOnce(new Error("Overconstrained"));
    await sp.answer();
    expect(inner(sp).preferredMicId).toBe("");
    expect(JSON.parse(localStorage.getItem("monosip.audioDevices")!)).toEqual({ mic: "", speaker: "s" });
  });

  it("throws a friendly error when no microphone works at all", async () => {
    const { sp, ua } = await connected();
    incoming(ua);
    gum.mockRejectedValue(Object.assign(new Error("none"), { name: "NotFoundError" }));
    await expect(sp.answer()).rejects.toThrow("No microphone found");
  });

  it("shows a desktop notification for a call while the tab is hidden", async () => {
    const shown: Array<{ title: string; opts: unknown; close: ReturnType<typeof vi.fn>; onclick?: () => void }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
      close = vi.fn();
      onclick?: () => void;
      constructor(title: string, opts: unknown) {
        shown.push(Object.assign(this, { title, opts }));
      }
    }
    (globalThis as Record<string, unknown>).Notification = FakeNotification;
    const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    const { sp, ua } = await connected();
    incoming(ua, { uri: { user: "2001" } });
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("MonoSIP — Incoming call");
    expect(shown[0]!.opts).toMatchObject({ body: "From 2001", tag: "monosip-incoming" });
    shown[0]!.onclick!();
    expect(focus).toHaveBeenCalled();
    expect(shown[0]!.close).toHaveBeenCalled();

    // Permission not decided yet: ask, then show once granted.
    FakeNotification.permission = "default";
    sp.session = null;
    incoming(ua, {});
    await vi.waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]!.opts).toMatchObject({ body: "From Unknown" });

    // Asked and refused: nothing.
    FakeNotification.requestPermission.mockResolvedValueOnce("denied");
    sp.session = null;
    incoming(ua);
    await Promise.resolve();
    await Promise.resolve();
    expect(shown).toHaveLength(2);

    // Denied for good: never asks.
    FakeNotification.permission = "denied";
    FakeNotification.requestPermission.mockClear();
    sp.session = null;
    incoming(ua);
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();

    // Visible tab: no notification.
    vis.mockReturnValue("visible");
    FakeNotification.permission = "granted";
    sp.session = null;
    incoming(ua);
    expect(shown).toHaveLength(2);
  });

  it("rings without notifications when the API is missing or throws", async () => {
    const { sp, ua } = await connected();
    delete (globalThis as Record<string, unknown>).Notification;
    incoming(ua);
    expect(sp.callPhase).toBe("ringing");
    (globalThis as Record<string, unknown>).Notification = {
      get permission(): string {
        throw new Error("blocked");
      },
    };
    sp.session = null;
    expect(() => incoming(ua)).not.toThrow();
  });
});

describe("mute and hold across calls", () => {
  it("starts every call unmuted and off hold, so un-hold re-enables the mic", async () => {
    const { sp } = await connected();
    const first = await dialed(sp);
    first.inviter.setState(SessionState.Established);
    sp.setMute(true);
    await sp.setHold(true);
    expect(sp.muted).toBe(true);
    expect(sp.onHold).toBe(true);
    await sp.hangup();

    const second = await dialed(sp, fakePc());
    second.inviter.setState(SessionState.Established);
    expect(sp.muted).toBe(false);
    expect(sp.onHold).toBe(false);
    await sp.setHold(true);
    expect(second.pc.senderTrack.enabled).toBe(false);
    await sp.setHold(false);
    expect(second.pc.senderTrack.enabled).toBe(true);
  });

  it("keeps the mic off on un-hold while muted", async () => {
    const { sp } = await connected();
    const { inviter, pc } = await dialed(sp);
    inviter.setState(SessionState.Established);
    sp.setMute(true);
    await sp.setHold(true);
    await sp.setHold(false);
    expect(pc.senderTrack.enabled).toBe(false);
  });

  it("holds a call whose handler has no peer connection without throwing", async () => {
    const { sp, ua } = await connected();
    const inv = incoming(ua);
    inv.state = SessionState.Established;
    await expect(sp.setHold(true)).resolves.toBeUndefined();
    inv.sessionDescriptionHandler = {
      peerConnection: { getSenders: () => [{ track: null }], getReceivers: () => [{ track: null }] },
    };
    await expect(sp.setHold(true)).resolves.toBeUndefined();
  });

  it("puts the call on hold with a re-INVITE and silences both directions locally", async () => {
    const { sp } = await connected();
    const { inviter, pc } = await dialed(sp);
    inviter.setState(SessionState.Established);
    inviter.invite.mockClear();
    await sp.setHold(true);
    expect(inviter.invite).toHaveBeenCalledTimes(1);
    expect(inviter.sessionDescriptionHandlerOptionsReInvite).toMatchObject({ hold: true });
    expect(sp.onHold).toBe(true);
    expect(pc.senderTrack.enabled).toBe(false);
    expect(pc.receiverTrack.enabled).toBe(false);

    await sp.setHold(false);
    expect(inviter.invite).toHaveBeenCalledTimes(2);
    expect(inviter.sessionDescriptionHandlerOptionsReInvite).toMatchObject({ hold: false });
    expect(sp.onHold).toBe(false);
    expect(pc.senderTrack.enabled).toBe(true);
    expect(pc.receiverTrack.enabled).toBe(true);
  });

  it("stays off hold and says why when the PBX rejects the re-INVITE", async () => {
    const { sp } = await connected();
    const { inviter, pc } = await dialed(sp);
    inviter.setState(SessionState.Established);
    inviter.sessionDescriptionHandlerOptionsReInvite = { iceGatheringTimeout: 3000 };
    const rejectWith = (message: unknown) => async (_s: unknown, opts?: unknown) => {
      (opts as { requestDelegate: { onReject: (r: unknown) => void } }).requestDelegate.onReject({ message });
    };
    sip.script.invite = rejectWith({ statusCode: 488 });
    await expect(sp.setHold(true)).rejects.toThrow("Hold rejected (488)");
    expect(sp.onHold).toBe(false);
    expect(inviter.sessionDescriptionHandlerOptionsReInvite).toEqual({ iceGatheringTimeout: 3000 });
    expect(pc.senderTrack.enabled).toBe(true);

    sip.script.invite = rejectWith({});
    await expect(sp.setHold(true)).rejects.toThrow("Hold rejected (no reply)");
  });

  it("reports a resume that could not be sent or was refused", async () => {
    const { sp } = await connected();
    const { inviter } = await dialed(sp);
    inviter.setState(SessionState.Established);
    await sp.setHold(true);
    sip.script.invite = async () => {
      throw new Error("transport down");
    };
    await expect(sp.setHold(false)).rejects.toThrow("transport down");
    expect(sp.onHold).toBe(true);
    sip.script.invite = async (_s, opts) => {
      (opts as { requestDelegate: { onReject: (r: unknown) => void } }).requestDelegate.onReject({
        message: { statusCode: 500 },
      });
    };
    await expect(sp.setHold(false)).rejects.toThrow("Resume rejected (500)");
  });
});

describe("DTMF", () => {
  it("appends to the RTCDTMFSender buffer so quick presses are not dropped", async () => {
    const dtmf = { canInsertDTMF: true, toneBuffer: "0", insertDTMF: vi.fn() };
    const { sp } = await connected();
    const { inviter } = await dialed(sp, fakePc({ dtmf }));
    inviter.setState(SessionState.Established);
    await sp.sendDtmf("6");
    expect(dtmf.insertDTMF).toHaveBeenCalledWith("06", 120, 70);
    expect(inviter.info).not.toHaveBeenCalled();
  });

  it("falls back to SIP INFO when the sender cannot insert DTMF", async () => {
    const { sp } = await connected();
    const { inviter } = await dialed(sp, fakePc({ dtmf: { canInsertDTMF: false } }));
    inviter.setState(SessionState.Established);
    await sp.sendDtmf("#");
    expect(inviter.info).toHaveBeenCalledWith({
      requestOptions: {
        body: { contentDisposition: "render", contentType: "application/dtmf-relay", content: "Signal=#\r\nDuration=250\r\n" },
      },
    });
  });

  it("does nothing without a call", async () => {
    const sp = new Softphone();
    await expect(sp.sendDtmf("1")).resolves.toBeUndefined();
  });
});

describe("blind transfer", () => {
  it("rejects an invalid target and ends the call after REFER", async () => {
    vi.useFakeTimers();
    const { sp, phases } = await connected();
    const { inviter } = await dialed(sp);
    inviter.setState(SessionState.Established);
    await expect(sp.transfer("1", "invalid")).rejects.toThrow("Invalid transfer target");
    await sp.transfer("1003", "pbx.example");
    expect((inviter.refer.mock.calls[0]![0] as { raw: string }).raw).toBe("sip:1003@pbx.example");
    expect(phases.at(-1)![0]).toBe("ended");
    expect((phases.at(-1)![1] as { reason: string }).reason).toBe("local");
    await vi.advanceTimersByTimeAsync(2500);
    expect(sp.callPhase).toBe("idle");
  });

  it("reports zero seconds when the start time is unknown", async () => {
    const { sp, ua, phases } = await connected();
    const inv = incoming(ua);
    inv.state = SessionState.Established;
    await sp.transfer("1003", "pbx.example");
    expect(phases.at(-1)![1]).toMatchObject({ seconds: 0, peer: "2001" });
  });
});

describe("attended transfer", () => {
  async function onCall() {
    const ctx = await connected();
    const { inviter, pc } = await dialed(ctx.sp);
    inviter.setState(SessionState.Established);
    return { ...ctx, original: inviter, pc };
  }

  it("guards against a missing call, a second consult and a bad number", async () => {
    const sp = new Softphone();
    await expect(sp.startConsult("1003", "pbx.example")).rejects.toThrow("No active established call");
    const { sp: sp2 } = await onCall();
    await expect(sp2.startConsult("x", "pbx.example")).rejects.toThrow("Enter consult number");
    await expect(sp2.startConsult("1003", "invalid")).rejects.toThrow("Invalid target");
    await sp2.startConsult("1003", "pbx.example");
    await expect(sp2.startConsult("1004", "pbx.example")).rejects.toThrow("Consult already in progress");
  });

  it("holds the caller, dials the consult target and hands the consult dialog to the PBX", async () => {
    vi.useFakeTimers();
    const { sp, original, pc, phases } = await onCall();
    await sp.startConsult("1003", "pbx.example");
    expect(sp.onHold).toBe(true);
    expect(pc.senderTrack.enabled).toBe(false);
    const consult = Inviter.instances.at(-1)!;
    expect(consult.target.raw).toBe("sip:1003@pbx.example");
    await expect(sp.completeConsultTransfer()).rejects.toThrow("Consult call not answered yet");
    const consultPc = fakePc();
    consult.sessionDescriptionHandler = { peerConnection: consultPc };
    consult.setState(SessionState.Established);
    expect(consultPc.addEventListener).toHaveBeenCalled();
    await sp.completeConsultTransfer();
    // The session itself is the target, so Refer-To carries the Replaces parameter.
    expect(original.refer.mock.calls[0]![0]).toBe(consult);
    expect(sp.session).toBeNull();
    expect(phases.at(-1)![0]).toBe("ended");
    // Neither leg is ended by us while the PBX is still replacing the dialog.
    expect(consult.bye).not.toHaveBeenCalled();
    expect(original.bye).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2500);
    expect(sp.callPhase).toBe("idle");
  });

  it("ends only the legs the PBX left up after the transfer", async () => {
    vi.useFakeTimers();
    const { sp, original } = await onCall();
    await sp.startConsult("1003", "pbx.example");
    const consult = Inviter.instances.at(-1)!;
    consult.state = SessionState.Established;
    consult.bye.mockRejectedValueOnce(new Error("gone"));
    await sp.completeConsultTransfer();
    original.state = SessionState.Terminated;
    await vi.advanceTimersByTimeAsync(3000);
    expect(consult.bye).toHaveBeenCalledTimes(1);
    expect(original.bye).not.toHaveBeenCalled();
  });

  it("keeps both calls when the PBX refuses the transfer", async () => {
    const { sp, original } = await onCall();
    await expect(sp.completeConsultTransfer()).rejects.toThrow("No consult call to complete");
    await sp.startConsult("1003", "pbx.example");
    const consult = Inviter.instances.at(-1)!;
    consult.state = SessionState.Established;
    type Reject = { requestDelegate: { onReject: (r: { message: { statusCode?: number } }) => void } };
    original.refer.mockImplementationOnce(async (_t: unknown, o: unknown) => (o as Reject).requestDelegate.onReject({ message: { statusCode: 603 } }));
    await expect(sp.completeConsultTransfer()).rejects.toThrow("Transfer rejected (603)");
    original.refer.mockImplementationOnce(async (_t: unknown, o: unknown) => (o as Reject).requestDelegate.onReject({ message: {} }));
    await expect(sp.completeConsultTransfer()).rejects.toThrow("Transfer rejected (no reply)");
    original.refer.mockRejectedValueOnce(new Error("socket closed"));
    await expect(sp.completeConsultTransfer()).rejects.toThrow("socket closed");
    expect(sp.session).toBe(original);
    expect(consult.bye).not.toHaveBeenCalled();
  });

  it("forgets a consult the far end hung up", async () => {
    const { sp } = await onCall();
    await sp.startConsult("1003", "pbx.example");
    Inviter.instances.at(-1)!.setState(SessionState.Terminated);
    expect(inner(sp).consultSession).toBeNull();
  });

  it("cancels a ringing consult and takes the caller off hold", async () => {
    const { sp, pc } = await onCall();
    await sp.startConsult("1003", "pbx.example");
    const consult = Inviter.instances.at(-1)!;
    consult.state = SessionState.Establishing;
    await sp.cancelConsult();
    expect(consult.cancel).toHaveBeenCalled();
    expect(inner(sp).consultSession).toBeNull();
    expect(sp.onHold).toBe(false);
    expect(pc.senderTrack.enabled).toBe(true);
  });

  it("hangs up an answered consult on cancel and ignores a failing BYE", async () => {
    const { sp } = await onCall();
    await sp.startConsult("1003", "pbx.example");
    const consult = Inviter.instances.at(-1)!;
    consult.state = SessionState.Established;
    consult.bye.mockRejectedValueOnce(new Error("gone"));
    await sp.cancelConsult();
    expect(consult.bye).toHaveBeenCalled();
    expect(inner(sp).consultSession).toBeNull();
  });

  it("hangs up an answered consult on cancel", async () => {
    const { sp } = await onCall();
    await sp.startConsult("1003", "pbx.example");
    const consult = Inviter.instances.at(-1)!;
    consult.state = SessionState.Established;
    await sp.cancelConsult();
    expect(consult.bye).toHaveBeenCalledTimes(1);
    expect(sp.onHold).toBe(false);
  });

  it("cancels a consult with no session left", async () => {
    const sp = new Softphone();
    await expect(sp.cancelConsult()).resolves.toBeUndefined();
    inner(sp).consultSession = { state: SessionState.Initial };
    await sp.cancelConsult();
    expect(inner(sp).consultSession).toBeNull();
  });

  it("frees the consult slot and resumes the caller when the consult INVITE fails", async () => {
    const { sp, pc } = await onCall();
    sip.script.invite = async (s, opts) => {
      if (s.state === SessionState.Established) return sip.acceptInvite(s, opts); // the hold re-INVITE
      (s as unknown as { setState(v: string): void }).setState(SessionState.Terminated);
      throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    };
    await expect(sp.startConsult("1003", "pbx.example")).rejects.toThrow("Microphone permission is required");
    expect(inner(sp).consultSession).toBeNull();
    expect(sp.onHold).toBe(false);
    expect(pc.senderTrack.enabled).toBe(true);
    // A retry is not blocked by the failed attempt.
    sip.script.invite = sip.acceptInvite;
    await expect(sp.startConsult("1003", "pbx.example")).resolves.toBeUndefined();
  });
});

describe("audio devices", () => {
  it("clears all preferences when the microphone probe is refused", async () => {
    localStorage.setItem("monosip.audioDevices", JSON.stringify({ mic: "m", speaker: "s", ring: "r" }));
    gum.mockRejectedValueOnce(new Error("denied"));
    const sp = new Softphone();
    await sp.loadPreferredDevices();
    expect([inner(sp).preferredMicId, inner(sp).preferredSpeakerId, inner(sp).preferredRingId]).toEqual(["", "", ""]);
  });

  it("routes the ringtone to the ring device and ignores sink errors", async () => {
    localStorage.setItem("monosip.audioDevices", JSON.stringify({ speaker: "spk", ring: "ring" }));
    enumerate.mockResolvedValue([
      { kind: "audiooutput", deviceId: "spk" },
      { kind: "audiooutput", deviceId: "ring" },
    ]);
    const sp = new Softphone();
    const ringSink = vi.fn(async (_id: string) => {
      throw new Error("x");
    });
    (inner(sp).ringAudio as unknown as { setSinkId: unknown }).setSinkId = ringSink;
    (inner(sp).remoteAudio as unknown as { setSinkId: unknown }).setSinkId = vi.fn(async () => {});
    await sp.loadPreferredDevices();
    expect(ringSink).toHaveBeenCalledWith("ring");

    await sp.connect(creds);
    incoming(UserAgent.instances[0]!);
    expect((inner(sp).ringAudio.srcObject as unknown as { kind?: string }) instanceof FakeMediaStream).toBe(true);
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.gains[0]!.connect).toHaveBeenCalledWith(expect.objectContaining({ kind: "ring-dest" }));
    await sp.hangup();
    expect(inner(sp).ringAudio.srcObject).toBeNull();
  });

  it("clears both sinks with no saved speaker, tolerating a failing reset", async () => {
    const sp = new Softphone();
    const remoteSink = vi.fn(async () => {
      throw new Error("x");
    });
    const ringSink = vi.fn(async () => {});
    (inner(sp).remoteAudio as unknown as { setSinkId: unknown }).setSinkId = remoteSink;
    (inner(sp).ringAudio as unknown as { setSinkId: unknown }).setSinkId = ringSink;
    await sp.loadPreferredDevices();
    expect(remoteSink).toHaveBeenCalledWith("");
    expect(ringSink).toHaveBeenCalledWith("");
  });

  it("skips the ring sink on browsers without setSinkId", async () => {
    localStorage.setItem("monosip.audioDevices", JSON.stringify({ ring: "ring" }));
    enumerate.mockResolvedValue([{ kind: "audiooutput", deviceId: "ring" }]);
    const sp = new Softphone();
    await expect(sp.loadPreferredDevices()).resolves.toBeUndefined();
    expect(inner(sp).preferredRingId).toBe("ring");
  });

  it("swaps the live mic track, falling back to the default device", async () => {
    const sp = new Softphone();
    await sp.setInputDevice("m1");
    expect(inner(sp).preferredMicId).toBe("m1");
    expect(gum).not.toHaveBeenCalled();

    const pc = fakePc();
    sp.session = { sessionDescriptionHandler: { peerConnection: pc } } as never;
    localStorage.setItem("monosip.audioDevices", "{bad");
    gum.mockRejectedValueOnce(new Error("gone"));
    await sp.setInputDevice("m2");
    expect(gum).toHaveBeenLastCalledWith({ audio: true });
    expect(inner(sp).preferredMicId).toBe("");
    expect(pc.sender.replaceTrack).toHaveBeenCalled();

    await sp.setInputDevice("");
    expect(gum).toHaveBeenLastCalledWith({ audio: true });

    gum.mockResolvedValueOnce(stream([]));
    pc.sender.replaceTrack.mockClear();
    await sp.setInputDevice("m3");
    expect(pc.sender.replaceTrack).not.toHaveBeenCalled();

    sp.session = {
      sessionDescriptionHandler: { peerConnection: { getSenders: () => [{ track: track("video") }] } },
    } as never;
    await expect(sp.setInputDevice("m4")).resolves.toBeUndefined();
  });

  it("skips the output device on browsers without setSinkId", async () => {
    const sp = new Softphone();
    await sp.setOutputDevice("spk");
    expect(inner(sp).preferredSpeakerId).toBe("spk");
  });

  it("forgets the saved mic on an invalid-constraint error", async () => {
    const { sp } = await connected();
    inner(sp).preferredMicId = "bad";
    sip.script.invite = async () => {
      throw Object.assign(new Error("x"), { name: "OverconstrainedError" });
    };
    await expect(sp.dial("1002", "pbx.example")).rejects.toThrow("The saved microphone setting is not valid");
    expect(inner(sp).preferredMicId).toBe("");
    sip.script.invite = async () => {
      throw new Error("Invalid constraint");
    };
    await expect(sp.dial("1002", "pbx.example")).rejects.toThrow("The saved microphone setting is not valid");
    sip.script.invite = async () => {
      throw new Error("Permission denied by system");
    };
    await expect(sp.dial("1002", "pbx.example")).rejects.toThrow("Microphone permission is required");
    sip.script.invite = async () => {
      throw "socket gone";
    };
    await expect(sp.dial("1002", "pbx.example")).rejects.toThrow("socket gone");
    const other = new Error("other");
    sip.script.invite = async () => {
      throw other;
    };
    await expect(sp.dial("1002", "pbx.example")).rejects.toBe(other);
  });
});

describe("local tones", () => {
  it("repeats the ringback every 4s and the ringtone every 3s until stopped", async () => {
    vi.useFakeTimers();
    const { sp, ua } = await connected();
    await dialed(sp);
    const ctx = FakeAudioContext.instances[0]!;
    await vi.advanceTimersByTimeAsync(4000);
    expect(ctx.oscillators).toHaveLength(4);
    await sp.hangup();
    await vi.advanceTimersByTimeAsync(8000);
    expect(ctx.oscillators).toHaveLength(4);

    sp.session = null;
    incoming(ua);
    const before = ctx.oscillators.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(ctx.oscillators.length).toBe(before + 4);
  });

  it("resumes a suspended audio context and plays tones to the speakers without a ring device", async () => {
    const sp = new Softphone();
    sp.playDtmfTone("1");
    const ctx = FakeAudioContext.instances[0]!;
    ctx.state = "suspended";
    sp.playDtmfTone("2");
    expect(ctx.resume).toHaveBeenCalled();
    FakeAudioContext.noStreamDest = true;
    await sp.connect(creds);
    incoming(UserAgent.instances[0]!);
    expect(ctx.gains.at(-1)!.connect).toHaveBeenCalledWith(ctx.destination);
  });

  it("falls back to the speakers when a stream destination cannot be made", async () => {
    FakeAudioContext.streamDestThrows = true;
    const sp = new Softphone();
    inner(sp).preferredRingId = "ring";
    await sp.connect(creds);
    incoming(UserAgent.instances[0]!);
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.gains[0]!.connect).toHaveBeenCalledWith(ctx.destination);
  });

  it("keeps ringing logic alive when Web Audio is unavailable", async () => {
    FakeAudioContext.failCreate = true;
    const sp = new Softphone();
    expect(() => sp.playDtmfTone("1")).not.toThrow();
    await sp.connect(creds);
    expect(() => incoming(UserAgent.instances[0]!)).not.toThrow();
    expect(sp.callPhase).toBe("ringing");
  });
});

describe("requestNotifyPermission", () => {
  it("asks the browser when the choice is still open", async () => {
    (globalThis as Record<string, unknown>).Notification = {
      permission: "default",
      requestPermission: vi.fn(async () => "denied"),
    };
    await expect(Softphone.requestNotifyPermission()).resolves.toBe("denied");
  });
});

describe("edge flows", () => {
  it("reports a caller who hangs up before answer as a zero-second remote end", async () => {
    const { sp, ua, phases } = await connected();
    const inv = incoming(ua, { uri: { user: "2001" } });
    inv.setState(SessionState.Terminated);
    expect(phases.at(-1)).toEqual(["ended", { seconds: 0, peer: "2001", reason: "remote" }]);
    expect(sp.session).toBeNull();
  });

  it("moves an ended phone back to dialing when its call starts establishing", async () => {
    const { sp } = await connected();
    const { inviter } = await dialed(sp);
    sp.callPhase = "ended";
    inviter.setState(SessionState.Establishing);
    expect(sp.callPhase).toBe("dialing");
  });

  it("counts RTP stats without a packet counter as zero", async () => {
    vi.useFakeTimers();
    const { sp } = await connected();
    const onMediaWarning = vi.fn();
    sp.onMediaWarning = onMediaWarning;
    const pc = fakePc();
    pc.getStats.mockResolvedValueOnce(new Map([["a", { type: "inbound-rtp", kind: "audio" }]]));
    const { inviter } = await dialed(sp, pc);
    inviter.setState(SessionState.Established);
    await vi.advanceTimersByTimeAsync(4000);
    expect(onMediaWarning).toHaveBeenCalledWith("no_rtp");
  });

  it("builds a fresh remote stream when a track arrives after the element was cleared", async () => {
    const { sp } = await connected();
    const { inviter, pc } = await dialed(sp);
    inviter.setState(SessionState.Established);
    inner(sp).remoteAudio.srcObject = null;
    const t = track();
    pc.listeners.get("track")!({ track: t });
    expect((inner(sp).remoteAudio.srcObject as unknown as FakeMediaStream).getTracks()).toEqual([t]);
  });

  it("stops the probe timers when the user leaves mid-probe", async () => {
    vi.useFakeTimers();
    const { sp } = await connected();
    let accept!: () => void;
    sip.script.register = async (_r, opts) => {
      accept = (opts as { requestDelegate: { onAccept(): void } }).requestDelegate.onAccept;
    };
    await vi.advanceTimersByTimeAsync(20_000);
    await sp.disconnect(true);
    accept();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sp.status).toBe("registered");
    expect(UserAgent.instances).toHaveLength(1);
  });

  it("gives up quietly when a reconnect cannot even build the SIP URI", async () => {
    vi.useFakeTimers();
    const { sp, ua } = await connected();
    (sp as unknown as { connectOpts: typeof creds }).connectOpts = { ...creds, domain: "invalid.example" };
    ua.transport.stateChange.emit(TransportState.Disconnected);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sp.status).toBe("connecting");
    expect(UserAgent.instances).toHaveLength(1);
  });

  it("frees the consult slot when the INVITE fails before any state change", async () => {
    const ctx = await connected();
    const { inviter } = await dialed(ctx.sp);
    inviter.setState(SessionState.Established);
    sip.script.invite = async (inv, opts) => {
      if (inv === inviter) return sip.acceptInvite(inv, opts);
      throw new Error("socket closed");
    };
    await expect(ctx.sp.startConsult("1003", "pbx.example")).rejects.toThrow("socket closed");
    expect(inner(ctx.sp).consultSession).toBeNull();
    expect(ctx.sp.onHold).toBe(false);
  });

  it("leaves a newer consult alone when an older attempt fails late", async () => {
    const ctx = await connected();
    const { inviter } = await dialed(ctx.sp);
    inviter.setState(SessionState.Established);
    sip.script.invite = async (inv, opts) => {
      if (inv === inviter) return sip.acceptInvite(inv, opts);
      inv.setState(SessionState.Terminated);
      throw new Error("late failure");
    };
    await expect(ctx.sp.startConsult("1003", "pbx.example")).rejects.toThrow();
    expect(inner(ctx.sp).consultSession).toBeNull();
  });

  it("completes a consult on a call whose start time is unknown", async () => {
    const { sp, ua, phases } = await connected();
    const inv = incoming(ua, { uri: { user: "2001" } });
    inv.state = SessionState.Established;
    await sp.startConsult("1003", "pbx.example");
    Inviter.instances.at(-1)!.state = SessionState.Established;
    await sp.completeConsultTransfer();
    expect(phases.at(-1)).toEqual(["ended", { seconds: 0, peer: "2001", reason: "local" }]);
  });

  it("ignores a failing reset to the default output", async () => {
    const sp = new Softphone();
    (inner(sp).remoteAudio as unknown as { setSinkId: unknown }).setSinkId = vi.fn(async () => {
      throw new Error("x");
    });
    await expect(sp.setOutputDevice("gone")).resolves.toBeUndefined();
    expect(inner(sp).preferredSpeakerId).toBe("");
  });

  it("drops a saved speaker the browser no longer lists and applies a valid ring device", async () => {
    localStorage.setItem("monosip.audioDevices", JSON.stringify({ speaker: "gone", ring: "ring" }));
    enumerate.mockResolvedValue([{ kind: "audiooutput", deviceId: "ring" }]);
    const sp = new Softphone();
    const ringSink = vi.fn(async () => {});
    (inner(sp).ringAudio as unknown as { setSinkId: unknown }).setSinkId = ringSink;
    await sp.loadPreferredDevices();
    expect(inner(sp).preferredSpeakerId).toBe("");
    expect(ringSink).toHaveBeenCalledWith("ring");
  });
});
