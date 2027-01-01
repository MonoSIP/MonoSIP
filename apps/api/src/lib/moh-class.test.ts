import { describe, expect, it } from "vitest";
import { legacyMohDirName, mohDirName, mohSectionName } from "./moh-class.js";

describe("mohDirName", () => {
  it("keeps names that are already a plain directory name", () => {
    for (const n of ["lobby", "a2_coll", "Jazz-2.0", "default"]) expect(mohDirName(n)).toBe(n);
  });

  it("an empty name is the built-in class", () => {
    expect(mohDirName("")).toBe("default");
  });

  it("gives every other name its own directory", () => {
    const spaced = mohDirName("a2 coll");
    expect(spaced).toMatch(/^a2_coll~[0-9a-f]{16}$/);
    expect(spaced).not.toBe(mohDirName("a2_coll"));
    expect(spaced).not.toBe(mohDirName("a2;coll"));
    expect(mohDirName("a2 coll")).toBe(spaced);
    expect(mohDirName("Bekleme müziği")).toMatch(/^Bekleme_m_zi_i~[0-9a-f]{16}$/);
  });

  it("never names the class root or its parent", () => {
    expect(mohDirName(".")).toMatch(/^~[0-9a-f]{16}$/);
    expect(mohDirName("..")).toMatch(/^~[0-9a-f]{16}$/);
    expect(mohDirName(".")).not.toBe(mohDirName(".."));
    expect(mohDirName("../../etc")).toMatch(/^_\.\._etc~[0-9a-f]{16}$/);
  });

  it("never contains a path separator", () => {
    expect(mohDirName("../../etc")).not.toContain("/");
    expect(mohDirName("a\\b")).not.toContain("\\");
  });

  it("keeps the directory name short for long names", () => {
    expect(mohDirName("x ".repeat(50)).length).toBe(48 + 1 + 16);
  });
});

describe("legacyMohDirName", () => {
  it("is the old character replacement", () => {
    expect(legacyMohDirName("a2 coll")).toBe("a2_coll");
    expect(legacyMohDirName("")).toBe("default");
  });
});

describe("mohSectionName", () => {
  it("keeps readable names, trimmed", () => {
    expect(mohSectionName(" Jazz & Blues ")).toBe("Jazz & Blues");
    expect(mohSectionName("Bekleme müziği")).toBe("Bekleme müziği");
  });

  it("replaces names the config or the dialplan would interpret", () => {
    for (const bad of [
      "a]\n[evil",
      "Jazz; lobby",
      "a(b)",
      "a,b",
      "${SHELL(id)}",
      "$[1+1]",
      'q"uote',
      "back\\slash",
      "tab\there",
      "   ",
    ]) {
      const s = mohSectionName(bad);
      expect(s, bad).toMatch(/^[\w.-]*~[0-9a-f]{16}$/);
      expect(s).toBe(mohDirName(bad));
    }
  });
});
