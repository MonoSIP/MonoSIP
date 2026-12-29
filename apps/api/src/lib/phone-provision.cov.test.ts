import { describe, expect, it } from "vitest";
import { deskPhoneConfig } from "./phone-provision.js";

const base = { number: "100", name: "Ada", password: "pw", host: "sip.example" };
const peers = [
  { number: "100", name: "Self" },
  { number: "101", name: "" },
  { number: "102", name: " \n " },
  { number: "103", name: "Cem & <Co>" },
];

describe("BLF label falls back to the number when the peer has no name", () => {
  it("Yealink", () => {
    const { body } = deskPhoneConfig({ ...base, profile: "YEALINK", peers });
    expect(body).toContain("linekey.1.label = 101");
    expect(body).toContain("linekey.2.label = 102");
    expect(body).not.toContain("linekey.4.");
  });

  it("Fanvil", () => {
    const { body, contentType } = deskPhoneConfig({ ...base, profile: "Fanvil", peers });
    expect(contentType).toBe("text/plain; charset=utf-8");
    expect(body).toContain("Fkey1 Title        :101");
    expect(body).toContain("Fkey2 Title        :102");
    expect(body).toContain("Fkey3 Title        :Cem & <Co>");
    expect(body).not.toContain("Fkey4");
  });

  it("Grandstream", () => {
    const { body, contentType } = deskPhoneConfig({ ...base, profile: "grandstream", peers });
    expect(contentType).toBe("text/xml; charset=utf-8");
    expect(body).toContain("<P1465>101</P1465>");
    expect(body).toContain("<P1467>102</P1467>");
    expect(body).toContain("<P1469>Cem &amp; &lt;Co&gt;</P1469>");
    expect(body).not.toContain("<P1369>");
  });
});
