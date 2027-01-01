import { describe, expect, it } from "vitest";
import { CSV_BOM, csvCell, csvUnguard, parseCsv } from "./csv.js";

describe("csvCell", () => {
  it("guards a formula lead even behind apostrophes, so the guard can be undone", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("'=1+1")).toBe("''=1+1");
    expect(csvCell("'plain")).toBe("'plain");
    expect(csvCell("\tTab")).toBe("'\tTab");
  });

  it("quotes outer whitespace, which a reader would otherwise trim", () => {
    expect(csvCell(" a ")).toBe('" a "');
    expect(csvCell("a b")).toBe("a b");
  });
});

describe("csvUnguard", () => {
  it("removes exactly the apostrophe the export added", () => {
    expect(csvUnguard("'=1+1")).toBe("=1+1");
    expect(csvUnguard("''@x")).toBe("'@x");
    expect(csvUnguard("'plain")).toBe("'plain");
    expect(csvUnguard("-5")).toBe("-5");
    expect(csvUnguard("")).toBe("");
  });
});

describe("parseCsv", () => {
  it("splits plain, quoted and escaped cells", () => {
    expect(parseCsv("a, b ,c")).toEqual([["a", "b", "c"]]);
    expect(parseCsv('1,"x, y","say ""hi"""')).toEqual([["1", "x, y", 'say "hi"']]);
    expect(parseCsv('1, "padded" ,')).toEqual([["1", "padded", ""]]);
    expect(parseCsv('a"b,c')).toEqual([['a"b', "c"]]);
  });

  it("keeps line breaks inside a quoted cell and ends records on LF, CRLF or CR", () => {
    expect(parseCsv('1,"two\r\nlines"\r\n2,"a\nb"\r3,c\n')).toEqual([
      ["1", "two\r\nlines"],
      ["2", "a\nb"],
      ["3", "c"],
    ]);
  });

  it("skips blank lines and a leading byte-order mark", () => {
    expect(parseCsv(`${CSV_BOM}number,name\n\n  \r\n100,Ali\n\n`)).toEqual([
      ["number", "name"],
      ["100", "Ali"],
    ]);
    expect(parseCsv("")).toEqual([]);
  });

  it("keeps whitespace of quoted cells and trims bare ones", () => {
    expect(parseCsv('" a ",  b  ,""')).toEqual([[" a ", "b", ""]]);
  });

  it("treats a quote after a closed quoted cell as text, not a new quoted cell", () => {
    expect(parseCsv('"a" "b",c')).toEqual([['a"b"', "c"]]);
  });

  it("undoes the formula guard", () => {
    expect(parseCsv(`'=SUM(1),"'+90,5",'ok`)).toEqual([["=SUM(1)", "+90,5", "'ok"]]);
  });
});

describe("csvCell → parseCsv round trip", () => {
  // Deterministic generator: a failure must reproduce on every run.
  let seed = 20240517;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const alphabet = [
    ..."abcçğıİöşüÖŞ09",
    ",", '"', ";", "'", "=", "+", "-", "@", " ", "\t", "\n", "\r", "📞", "🇹🇷", "]",
  ];
  const randomCell = () =>
    Array.from({ length: rand(9) }, () => alphabet[rand(alphabet.length)]).join("");

  it("returns every cell unchanged, whatever it contains", () => {
    for (let round = 0; round < 400; round++) {
      const rows = Array.from({ length: 1 + rand(4) }, () => [
        // A first cell that is never blank, as an exported number is.
        `n${round}`,
        ...Array.from({ length: 1 + rand(4) }, randomCell),
      ]);
      const text = rows.map((r) => r.map(csvCell).join(",")).join("\n");
      expect(parseCsv(text), JSON.stringify(text)).toEqual(rows);
      expect(parseCsv(CSV_BOM + text.replace(/(?<!\r)\n(?=n\d)/g, "\r\n"))).toEqual(
        parseCsv(text),
      );
    }
  });

  it("never emits a cell a spreadsheet would run as a formula", () => {
    for (const lead of ["=", "+", "-", "@", "\t", "\r"]) {
      for (const prefix of ["", "'", "''"]) {
        expect(csvCell(`${prefix}${lead}x`).replace(/^"/, "")).toMatch(/^'/);
      }
    }
  });
});
