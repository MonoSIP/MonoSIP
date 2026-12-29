import { describe, expect, it } from "vitest";
import {
  DEFAULT_MENU_DIGITS,
  defaultDataForType,
  exitsForNode,
  menuDigits,
  modalMaxWidth,
  nodeBlurb,
  nodeColor,
  nodeShortTitle,
  nodeTitle,
  speechLangOptions,
  voiceOptions,
} from "./nodeMeta";

const ALL_TYPES = [
  "start",
  "announce",
  "tts",
  "menu",
  "get_key",
  "api",
  "condition",
  "set_var",
  "wait",
  "language",
  "time_condition",
  "directory",
  "subflow",
  "transfer",
  "queue",
  "voicemail",
  "hangup",
];

describe("speech options", () => {
  it("lists English and Turkish with readable labels", () => {
    const opts = speechLangOptions();
    expect(opts.map((o) => o.value)).toEqual(["en", "tr"]);
    expect(opts.every((o) => o.label.length > 0)).toBe(true);
  });

  it("offers EMA only for Turkish and puts System default first", () => {
    expect(voiceOptions("en").map((o) => o.value)).toEqual(["default", "female", "male"]);
    expect(voiceOptions("TR").map((o) => o.value)).toEqual(["default", "female", "male", "ema-lightning"]);
    // Empty language falls back to English.
    expect(voiceOptions("").map((o) => o.value)).toEqual(["default", "female", "male"]);
    expect(voiceOptions("tr", { includeDefault: false }).map((o) => o.value)).toEqual([
      "female",
      "male",
      "ema-lightning",
    ]);
    expect(voiceOptions("tr", { includeDefault: true })[0]).toEqual({ value: "default", label: "System default" });
  });
});

describe("menuDigits", () => {
  it("uses the configured keys as strings and drops blanks", () => {
    expect(menuDigits({ digits: [1, "2", "", "#"] })).toEqual(["1", "2", "#"]);
  });

  it("falls back to the default keypad when nothing is configured", () => {
    expect(menuDigits({})).toEqual(DEFAULT_MENU_DIGITS);
    expect(menuDigits({ digits: [] })).toEqual(DEFAULT_MENU_DIGITS);
    expect(menuDigits({ digits: "12" })).toEqual(DEFAULT_MENU_DIGITS);
    // A copy, so callers can mutate it safely.
    expect(menuDigits({})).not.toBe(DEFAULT_MENU_DIGITS);
  });
});

describe("exitsForNode", () => {
  it("maps each node type to its canvas exits", () => {
    for (const t of ["start", "announce", "tts", "set_var", "language", "wait", "unknown"]) {
      expect(exitsForNode(t, {})).toEqual(["next"]);
    }
    expect(exitsForNode("get_key", {})).toEqual(["next", "timeout"]);
    expect(exitsForNode("directory", {})).toEqual(["found", "not_found"]);
    expect(exitsForNode("subflow", {})).toEqual(["return"]);
    expect(exitsForNode("menu", { digits: ["1", "9"] })).toEqual(["1", "9", "timeout", "invalid"]);
    expect(exitsForNode("api", {})).toEqual(["success", "error"]);
    expect(exitsForNode("condition", {})).toEqual(["true", "false"]);
    expect(exitsForNode("time_condition", {})).toEqual(["open", "lunch", "closed", "holiday"]);
    for (const t of ["queue", "voicemail", "hangup"]) expect(exitsForNode(t, {})).toEqual([]);
  });

  it("only gives a transfer dial-status exits when it rings an extension", () => {
    expect(exitsForNode("transfer", {})).toEqual(["noanswer", "busy", "chanunavail"]);
    expect(exitsForNode("transfer", { destType: "extension" })).toEqual(["noanswer", "busy", "chanunavail"]);
    expect(exitsForNode("transfer", { destType: "queue" })).toEqual([]);
  });
});

describe("defaultDataForType", () => {
  it("seeds sensible defaults per type", () => {
    expect(defaultDataForType("announce")).toEqual({ text: "Welcome", language: "en", gender: "default" });
    expect(defaultDataForType("tts")).toEqual(defaultDataForType("announce"));
    expect(defaultDataForType("menu")).toMatchObject({ digits: ["1", "2"], maxDigits: 1, retries: 2 });
    expect(defaultDataForType("api")).toMatchObject({ method: "GET", authType: "none", retry: 0 });
    expect(defaultDataForType("condition")).toEqual({ variable: "caller", op: "=", value: "" });
    expect(defaultDataForType("set_var")).toEqual({ name: "my_var", value: "" });
    expect(defaultDataForType("wait")).toEqual({ seconds: 5, moh: "" });
    expect(defaultDataForType("get_key")).toMatchObject({ name: "pin", maxDigits: 4, minDigits: 1 });
    expect(defaultDataForType("language")).toEqual({ language: "en" });
    expect(defaultDataForType("time_condition")).toEqual({ scheduleId: "" });
    expect(defaultDataForType("directory")).toEqual({ language: "en", timeoutMs: 10000, maxDigits: 8 });
    expect(defaultDataForType("transfer")).toEqual({ destType: "extension", destId: "", timeout: 30 });
    expect(defaultDataForType("queue")).toEqual({ priority: 0 });
    expect(defaultDataForType("voicemail")).toEqual({ extension: "" });
    expect(defaultDataForType("subflow")).toEqual({ flowId: "" });
    expect(defaultDataForType("hangup")).toEqual({});
    expect(defaultDataForType("bogus")).toEqual({});
  });

  it("returns a fresh object each time so nodes never share state", () => {
    const a = defaultDataForType("menu");
    const b = defaultDataForType("menu");
    expect(a).not.toBe(b);
    expect(a.digits).not.toBe(b.digits);
  });
});

describe("titles, colors and blurbs", () => {
  it("has a title, short title, color and blurb for every known type", () => {
    for (const t of ALL_TYPES) {
      expect(nodeTitle(t)).not.toBe(t);
      expect(nodeShortTitle(t).length).toBeGreaterThan(0);
      expect(nodeColor(t)).toMatch(/^#[0-9a-f]{6}$/);
      expect(nodeBlurb(t).length).toBeGreaterThan(0);
    }
    expect(nodeTitle("menu")).toBe("IVR menu");
    expect(nodeShortTitle("condition")).toBe("If");
    expect(nodeColor("hangup")).toBe("#dc2626");
  });

  it("falls back for an unknown type", () => {
    expect(nodeTitle("mystery")).toBe("mystery");
    expect(nodeShortTitle("mystery")).toBe("mystery");
    expect(nodeColor("mystery")).toBe("#64748b");
    expect(nodeBlurb("mystery")).toBe("");
  });

  it("sizes the settings modal by how much the node has to configure", () => {
    expect(modalMaxWidth("api")).toBe("max-w-2xl");
    expect(modalMaxWidth("menu")).toBe("max-w-2xl");
    expect(modalMaxWidth("transfer")).toBe("max-w-xl");
    expect(modalMaxWidth("condition")).toBe("max-w-xl");
    expect(modalMaxWidth("wait")).toBe("max-w-lg");
  });
});
