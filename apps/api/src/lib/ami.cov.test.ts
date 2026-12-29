import { describe, expect, it } from "vitest";
import { normalizeTrunkStatus } from "./ami.js";

describe("normalizeTrunkStatus fallbacks", () => {
  it("blank input is unknown; whitespace-only and long states stay non-empty and capped", () => {
    expect(normalizeTrunkStatus("")).toBe("unknown");
    expect(normalizeTrunkStatus("   ")).toBe("-");
    expect(normalizeTrunkStatus("Some Very Long Vendor Specific State Name Here")).toHaveLength(32);
  });
});
