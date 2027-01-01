/** Excel reads a CSV as UTF-8 only when the file starts with this mark. */
export const CSV_BOM = "\uFEFF";

/**
 * A cell a spreadsheet would run as a formula. Leading apostrophes count too:
 * guarding `=x` but not `'=x` would make both export as `'=x`, and an import
 * could not tell them apart.
 */
const FORMULA_LEAD = /^'*[=+\-@\t\r]/;
const GUARDED = /^'+[=+\-@\t\r]/;

/**
 * CSV cell formatting that survives spreadsheets (CWE-1236):
 * - quote cells containing separators, quotes or newlines, doubling embedded quotes
 * - quote cells with outer whitespace, which readers trim from bare cells
 * - prefix formula-leading characters (= + - @ tab CR) with a single quote, so
 *   attacker-influenced caller ID cannot become a live spreadsheet formula when
 *   an admin opens an export.
 */
export function csvCell(value: unknown): string {
  let s = value == null ? "" : String(value);
  if (FORMULA_LEAD.test(s)) s = `'${s}`;
  if (/[",\n\r]|^\s|\s$/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Removes the one apostrophe `csvCell` puts in front of a formula-leading value. */
export function csvUnguard(cell: string): string {
  return GUARDED.test(cell) ? cell.slice(1) : cell;
}

/**
 * Parses CSV text into records of cells (RFC 4180): a quoted cell may hold
 * commas, line breaks and doubled quotes. Inverse of `csvCell`, so a leading
 * byte-order mark is dropped, the formula guard is removed and only bare
 * (unquoted) cells are trimmed. Blank lines are skipped.
 */
export function parseCsv(text: string): string[][] {
  const src = text.startsWith(CSV_BOM) ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let cur = "";
  let quoted = false;
  // The cell being read was written in quotes, so its whitespace is data.
  let wasQuoted = false;

  const endCell = () => {
    record.push(csvUnguard(wasQuoted ? cur : cur.trim()));
    cur = "";
    wasQuoted = false;
  };
  const endRecord = () => {
    endCell();
    if (record.length > 1 || record[0] !== "") records.push(record);
    record = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"' && !wasQuoted && cur.trim() === "") {
      cur = "";
      quoted = true;
      wasQuoted = true;
    } else if (ch === ",") {
      endCell();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRecord();
    } else if (!wasQuoted || ch.trim() !== "") {
      // Padding after a closing quote (`"a" ,b`) is not part of the cell.
      cur += ch;
    }
  }
  endRecord();
  return records;
}
