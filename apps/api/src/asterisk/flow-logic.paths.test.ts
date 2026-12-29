import { describe, expect, it } from "vitest";
import type { FlowJson } from "@monosip/shared";
import {
  compare,
  conditionLeft,
  decodeCallbackPlace,
  dialStatusToHandle,
  encodeCallbackPlace,
  expandTemplate,
  getKeyMinDigits,
  jsonPath,
  matchDirectoryExtension,
  nameToKeypad,
  nextNode,
  numberToTurkishWords,
  resolveMenuDigit,
  shouldDialQueueCallback,
} from "./flow-logic.js";

const n = (id: string, type: string) => ({ id, type, position: { x: 0, y: 0 }, data: {} });

describe("expandTemplate — injection and filters", () => {
  it("does not expand $names that arrive inside a variable's value", () => {
    // Caller ID / API data is inserted verbatim, never re-read as a template
    expect(expandTemplate("Hi {{name}}", { name: "$secret", secret: "LEAK" })).toBe("Hi $secret");
    expect(expandTemplate("$a", { a: "{{b}}", b: "LEAK" })).toBe("{{b}}");
  });

  it("still expands both forms in one template", () => {
    expect(expandTemplate("$x-{{y}}-$x", { x: "1", y: "2" })).toBe("1-2-1");
  });

  it("leaves $ followed by a digit (prices) alone", () => {
    expect(expandTemplate("costs $5", {})).toBe("costs $5");
  });

  it("an unknown filter passes the value through", () => {
    expect(expandTemplate("{{v|nope}}", { v: "abc" })).toBe("abc");
  });

  it("applies English filter aliases", () => {
    expect(expandTemplate("{{p|province}}", { p: "34" })).toBe("İstanbul");
    expect(expandTemplate("{{p|province}}", { p: "99" })).toBe("");
    expect(expandTemplate("{{d|digits}}", { d: "0312-84" })).toBe("0 3 1 2 8 4");
    expect(expandTemplate("{{r|round}}", { r: "15,72" })).toBe("16");
    expect(expandTemplate("{{r|round}}", { r: "abc" })).toBe("abc");
    expect(expandTemplate("{{r|round}}", { r: " " })).toBe(" ");
    expect(expandTemplate("{{a|ascii}}", { a: "IŞIK İzmir" })).toBe("isik izmir");
  });

  it("amount reads Turkish lira in words", () => {
    expect(expandTemplate("{{a|amount}}", { a: "6566.77" })).toBe("altı bin beş yüz altmış altı virgül yetmiş yedi");
    expect(expandTemplate("{{a|tl}}", { a: "10.05" })).toBe("on virgül sıfır beş");
    expect(expandTemplate("{{a|tl}}", { a: "100" })).toBe("yüz");
    expect(expandTemplate("{{a|tl}}", { a: "-1.5" })).toBe("eksi bir virgül elli");
    expect(expandTemplate("{{a|tl}}", { a: "-0.001" })).toBe("sıfır");
    expect(expandTemplate("{{a|tl}}", { a: "x" })).toBe("x");
    expect(expandTemplate("{{a|tl}}", { a: "" })).toBe("");
  });

  it("treats a null template as empty", () => {
    expect(expandTemplate(null as unknown as string, {})).toBe("");
  });
});

describe("numberToTurkishWords", () => {
  it("handles scales, 'bin' and negatives", () => {
    expect(numberToTurkishWords(1000)).toBe("bin");
    expect(numberToTurkishWords(2_001_000)).toBe("iki milyon bin");
    expect(numberToTurkishWords(342)).toBe("üç yüz kırk iki");
    expect(numberToTurkishWords(-3)).toBe("-3");
    expect(numberToTurkishWords(Number.NaN)).toBe("NaN");
  });
});

describe("compare — every operator", () => {
  it("numeric comparisons", () => {
    expect(compare("2", "10", "<")).toBe(true);
    expect(compare("10", "2", "<")).toBe(false);
    expect(compare("5", "5", ">=")).toBe(true);
    expect(compare("5", "6", "<=")).toBe(true);
    expect(compare("7", "6", ">")).toBe(true);
  });

  it("string comparisons", () => {
    expect(compare("a", "b", "!=")).toBe(true);
    expect(compare("hello", "ell", "contains")).toBe(true);
    expect(compare("hello", "he", "starts_with")).toBe(true);
    expect(compare("hello", "lo", "ends_with")).toBe(true);
    expect(compare("", "", "empty")).toBe(true);
    expect(compare("x", "", "empty")).toBe(false);
  });

  it("regex matches, and an invalid pattern is false instead of throwing", () => {
    expect(compare("0532", "^05", "regex")).toBe(true);
    expect(() => compare("x", "([", "regex")).not.toThrow();
    expect(compare("x", "([", "regex")).toBe(false);
  });

  it("area_code strips 90 / 0 prefixes and needs a code", () => {
    expect(compare("+90 312 123 4567", "312", "area_code")).toBe(true);
    expect(compare("03121234567", "312", "area_code")).toBe(true);
    expect(compare("3121234567", "312", "area_code")).toBe(true);
    expect(compare("03121234567", "", "area_code")).toBe(false);
  });

  it("country_code by label, by digits and for national TR numbers", () => {
    expect(compare("905321112233", "TR", "country_code")).toBe(true);
    expect(compare("905321112233", "turkey", "country_code")).toBe(true);
    expect(compare("05321112233", "TR", "country_code")).toBe(true);
    expect(compare("0532", "TR", "country_code")).toBe(false);
    expect(compare("12025550100", "USA", "country_code")).toBe(true);
    expect(compare("12025550100", "us", "country_code")).toBe(true);
    expect(compare("4930123", "+49", "country_code")).toBe(true);
    expect(compare("4930123", "44", "country_code")).toBe(false);
    expect(compare("4930123", "DE", "country_code")).toBe(false);
  });

  it("an unknown operator is false", () => {
    expect(compare("a", "a", "~=")).toBe(false);
  });
});

describe("conditionLeft", () => {
  it("falls back to caller, then DID, for prefix ops only", () => {
    expect(conditionLeft({ caller: "0312" }, "", "area_code")).toBe("0312");
    expect(conditionLeft({ did: "850" }, "", "country_code")).toBe("850");
    expect(conditionLeft({}, "", "country_code")).toBe("");
    expect(conditionLeft({ caller: "0312" }, "", "=")).toBe("");
    expect(conditionLeft({ v: 5 }, "v", "=")).toBe("5");
  });
});

describe("jsonPath / nextNode / misc", () => {
  it("jsonPath supports $, $. and plain paths", () => {
    const o = { a: { b: 1 } };
    expect(jsonPath(o, "$")).toBe(o);
    expect(jsonPath(o, "$a.b")).toBe(1);
    expect(jsonPath(o, "a.b")).toBe(1);
    expect(jsonPath(o, "a.x.y")).toBeUndefined();
    expect(jsonPath(null, "a")).toBeUndefined();
  });

  it("nextNode follows a label, falls back non-strict, and handles a dangling edge", () => {
    const flow = {
      nodes: [n("a", "start"), n("b", "hangup")],
      edges: [
        { id: "1", source: "a", target: "b", label: "yes" },
        { id: "2", source: "x", target: "missing" },
      ],
    } as unknown as FlowJson;
    expect(nextNode(flow, "a", "yes")?.id).toBe("b");
    expect(nextNode(flow, "a", "no")?.id).toBe("b");
    expect(nextNode(flow, "a", "no", true)).toBeUndefined();
    expect(nextNode(flow, "x")).toBeUndefined();
    expect(nextNode(flow, "zzz")).toBeUndefined();
  });

  it("dialStatusToHandle maps congestion and unavailable variants", () => {
    expect(dialStatusToHandle("congestion")).toBe("busy");
    expect(dialStatusToHandle("CHANUNAVAIL")).toBe("chanunavail");
    expect(dialStatusToHandle("UNAVAILABLE")).toBe("chanunavail");
    expect(dialStatusToHandle("CANCEL")).toBe("noanswer");
  });

  it("nameToKeypad maps Turkish letters and keeps digits", () => {
    expect(nameToKeypad("Işık 2")).toBe("47452");
    expect(nameToKeypad("Çağrı")).toBe("22474");
  });

  it("matchDirectoryExtension ranks surname, then full name, then number prefix", () => {
    const all = [
      { number: "101", name: "Ali Demir" },
      { number: "102", name: "Mehmet Kaya" },
      { number: "205", name: "Zeynep" },
    ];
    expect(matchDirectoryExtension(all, "")).toBeUndefined();
    expect(matchDirectoryExtension(all, "102")?.name).toBe("Mehmet Kaya");
    expect(matchDirectoryExtension(all, "5292")?.number).toBe("102"); // KAYA exact
    expect(matchDirectoryExtension(all, "254")?.number).toBe("101"); // ALI… full name
    expect(matchDirectoryExtension(all, "20")?.number).toBe("205");
    expect(matchDirectoryExtension(all, "8888")).toBeUndefined();
    expect(matchDirectoryExtension([{ number: "1", name: "" }], "1")?.number).toBe("1");
  });

  it("callback place encode/decode and dial decision", () => {
    expect(encodeCallbackPlace(null)).toBeNull();
    expect(encodeCallbackPlace(0)).toBeNull();
    expect(encodeCallbackPlace(Number.NaN)).toBeNull();
    expect(encodeCallbackPlace(3.7)).toBe("place:3");
    expect(decodeCallbackPlace(null)).toBeNull();
    expect(decodeCallbackPlace("x")).toBeNull();
    expect(decodeCallbackPlace("place:4")).toBe(4);
    expect(shouldDialQueueCallback(0, null)).toBe(true);
    expect(shouldDialQueueCallback(2, null)).toBe(false);
    expect(shouldDialQueueCallback(2, 3)).toBe(true);
    expect(shouldDialQueueCallback(3, 3)).toBe(false);
  });
});

describe("resolveMenuDigit", () => {
  const flow = {
    nodes: [n("m", "menu"), n("a", "hangup")],
    edges: [{ id: "1", source: "m", target: "a", sourceHandle: "1" }],
  } as unknown as FlowJson;

  it("without an invalid exit, exhausted retries become timeout", () => {
    expect(resolveMenuDigit({ flow, nodeId: "m", digits: ["9", "9"], startIdx: 0, retries: 1 })).toEqual({
      handle: "timeout",
      nextIdx: 2,
    });
  });

  it("retries accept a correct digit on the second try", () => {
    expect(resolveMenuDigit({ flow, nodeId: "m", digits: ["9", "1"], startIdx: 0 })).toEqual({ handle: "1", nextIdx: 2 });
  });

  it("empty and explicit timeout entries are timeouts", () => {
    expect(resolveMenuDigit({ flow, nodeId: "m", digits: [""], startIdx: 0 }).handle).toBe("timeout");
    expect(resolveMenuDigit({ flow, nodeId: "m", digits: ["timeout"], startIdx: 0 }).handle).toBe("timeout");
  });

  it("a non-numeric retries value means no retries (like the live menu)", () => {
    expect(
      resolveMenuDigit({ flow, nodeId: "m", digits: ["9", "1"], startIdx: 0, retries: Number.NaN }),
    ).toEqual({ handle: "timeout", nextIdx: 1 });
  });
});

describe("getKeyMinDigits", () => {
  it("keeps 0, floors and clamps, and defaults only when unset or invalid", () => {
    expect(getKeyMinDigits(0)).toBe(0);
    expect(getKeyMinDigits("0")).toBe(0);
    expect(getKeyMinDigits(3.9)).toBe(3);
    expect(getKeyMinDigits(-2)).toBe(0);
    expect(getKeyMinDigits(undefined)).toBe(1);
    expect(getKeyMinDigits(null)).toBe(1);
    expect(getKeyMinDigits(" ")).toBe(1);
    expect(getKeyMinDigits("abc")).toBe(1);
  });
});
