import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: {} }));

const { onlyGiven } = await import("./admin-extensions.js");

describe("onlyGiven", () => {
  it("keeps only keys present in the raw body", () => {
    expect(onlyGiven({ dnd: false, name: "A" }, { name: "A" })).toEqual({ name: "A" });
  });

  it("a missing or non-object raw body keeps nothing", () => {
    expect(onlyGiven({ dnd: false }, undefined)).toEqual({});
    expect(onlyGiven({ dnd: false }, null)).toEqual({});
    expect(onlyGiven({ dnd: false }, "dnd")).toEqual({});
  });
});
