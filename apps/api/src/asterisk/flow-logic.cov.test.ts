import { describe, expect, it } from "vitest";
import type { FlowJson } from "@monosip/shared";
import { expandTemplate, matchDirectoryExtension, nextNode, nameToKeypad } from "./flow-logic.js";

describe("expandTemplate", () => {
  it("an unknown $name expands to empty", () => {
    expect(expandTemplate("Hi $nobody!", {})).toBe("Hi !");
  });
});

describe("nextNode strict", () => {
  const flow = {
    nodes: [
      { id: "m", type: "menu", position: { x: 0, y: 0 }, data: {} },
      { id: "a", type: "hangup", position: { x: 0, y: 0 }, data: {} },
    ],
    edges: [{ id: "e1", source: "m", target: "a", sourceHandle: "1" }],
  } as unknown as FlowJson;

  it("strict never falls back to another key's edge; loose does", () => {
    expect(nextNode(flow, "m", "9", true)).toBeUndefined();
    expect(nextNode(flow, "m", "9")?.id).toBe("a");
  });
});

describe("nextNode without a handle", () => {
  it("takes the explicit next edge over a keyed one", () => {
    const flow = {
      nodes: ["s", "a", "b"].map((id) => ({ id, type: "hangup", position: { x: 0, y: 0 }, data: {} })),
      edges: [
        { id: "e1", source: "s", target: "a", sourceHandle: "1" },
        { id: "e2", source: "s", target: "b", sourceHandle: "next" },
      ],
    } as unknown as FlowJson;
    expect(nextNode(flow, "s")?.id).toBe("b");
  });
});

describe("directory keypad", () => {
  it("maps Turkish letters to their ASCII keys", () => {
    expect(nameToKeypad("Çağlar Öztürk")).toBe(nameToKeypad("Caglar Ozturk"));
  });

  it("a one-word name is its own surname", () => {
    const all = [{ number: "105", name: "Şule" }];
    expect(matchDirectoryExtension(all, nameToKeypad("Sule"))?.number).toBe("105");
  });
});
