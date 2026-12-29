import { describe, expect, it } from "vitest";
import { classifyNumber, countryFromDialed, matchDialPattern } from "./call-policy.js";

describe("call-policy pure edge cases", () => {
  it("maps 12- and 13-digit 90 numbers to TR", () => {
    expect(countryFromDialed("+905321234567")).toBe("TR");
    expect(countryFromDialed("9021212345678")).toBe("TR");
    expect(countryFromDialed("+90212")).toBe("TR"); // falls through to the prefix table
  });

  it("classifies a bare 13-digit 90… number through the international path", () => {
    expect(classifyNumber("9021212345678")).toBe("localFixed");
    expect(classifyNumber("90212123456")).toBe("localFixed");
  });

  it('follows Asterisk: "." is one-or-more, "!" is zero-or-more', () => {
    expect(matchDialPattern("9", "_9.")).toBe(false);
    expect(matchDialPattern("95", "_9.")).toBe(true);
    expect(matchDialPattern("9", "_9!")).toBe(true);
    expect(matchDialPattern("s", "_.")).toBe(false);
    expect(matchDialPattern("s", "_!")).toBe(true);
  });

  it("wildcard patterns also match against the digit-only form", () => {
    expect(matchDialPattern("(0212) 555", "0212*")).toBe(true);
    expect(matchDialPattern("abc", "0212*")).toBe(false);
  });
});
