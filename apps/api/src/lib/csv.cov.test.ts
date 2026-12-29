import { describe, expect, it } from "vitest";
import { csvCell } from "./csv.js";

describe("csvCell empty values", () => {
  it("writes null and undefined as an empty cell", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(0)).toBe("0");
  });

  it("neutralises formula-leading cells and quotes separators", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-1+2")).toBe("'-1+2");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("+90,555")).toBe(`"'+90,555"`);
  });
});
