export type CsvDelimiter = "auto" | "," | ";" | "\t" | "|";
export const CSV_ROW_LIMIT = 50_000;
export const CSV_COLUMN_LIMIT = 200;

export function isCsvPath(path: string): boolean {
  return /\.(csv|tsv|psv)$/i.test(path);
}

export interface CsvData {
  rows: string[][];
  rowStarts: number[];
  sourceRows: number;
  sourceColumns: number;
  malformed: boolean;
  truncated: boolean;
}

// Keep values as strings: previewing must preserve leading zeros, large IDs,
// formula-like text, whitespace, and the spelling of dates and decimals.
export function parseCsv(
  text: string,
  delimiter: string,
  rowLimit = CSV_ROW_LIMIT + 1,
  columnLimit = CSV_COLUMN_LIMIT,
  sample = false,
  blankLines = false,
): CsvData {
  const rows: string[][] = [];
  const rowStarts: number[] = [];
  let rowStart = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let row: string[] = [];
  let value = "";
  let quoted = false;
  let closedQuote = false;
  let started = false;
  let fieldStarted = false;
  let columns = 0;
  let sourceRows = 0;
  let sourceColumns = 0;
  let malformed = false;
  const append = (char: string) => {
    if (sourceRows < rowLimit && columns < columnLimit) value += char;
  };
  const finishCell = () => {
    if (sourceRows < rowLimit && columns < columnLimit) row.push(value);
    columns++;
    value = "";
    closedQuote = false;
    fieldStarted = false;
  };
  const finishRow = () => {
    finishCell();
    if (sourceRows < rowLimit) { rows.push(row); rowStarts.push(rowStart); }
    sourceRows++;
    sourceColumns = Math.max(sourceColumns, columns);
    row = [];
    columns = 0;
    started = false;
  };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          append('"');
          i++;
        } else {
          quoted = false;
          closedQuote = true;
        }
      } else append(char);
      continue;
    }
    if (char === delimiter) {
      finishCell();
      started = true;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      // A truly blank line is not a record. Explicit empty cells still are.
      if (started || columns > 0 || blankLines) finishRow();
      rowStart = i + 1;
      if (sample && sourceRows >= rowLimit) break;
    } else if (char === '"' && !fieldStarted) {
      quoted = true;
      started = true;
      fieldStarted = true;
    } else {
      if (closedQuote || char === '"') malformed = true;
      append(char);
      started = true;
      fieldStarted = true;
    }
  }
  if (quoted) malformed = true;
  if (started || columns > 0) finishRow();
  return {
    rows, rowStarts, sourceRows, sourceColumns, malformed,
    truncated: sourceRows > rowLimit || sourceColumns > columnLimit,
  };
}

export function resolveCsv(text: string, path: string, choice: CsvDelimiter) {
  const preamble = /^\uFEFF?sep=([,;\t|])(?:\r\n|\n|\r)/i.exec(text);
  const content = preamble ? text.slice(preamble[0].length) : text;
  let delimiter = choice === "auto" ? preamble?.[1] : choice;
  if (!delimiter) {
    const preferred = /\.tsv$/i.test(path) ? "\t" : /\.psv$/i.test(path) ? "|" : ",";
    let best = 0;
    delimiter = preferred;
    for (const candidate of [preferred, ...[",", ";", "\t", "|"].filter((d) => d !== preferred)]) {
      const sample = parseCsv(content, candidate, 32, CSV_COLUMN_LIMIT, true);
      const counts = new Map<number, number>();
      for (const row of sample.rows) {
        if (row.length > 1) counts.set(row.length, (counts.get(row.length) ?? 0) + 1);
      }
      for (const [width, count] of counts) {
        const score = count / Math.max(sample.rows.length, 1) * 100 + Math.min(width, 10) - (sample.malformed ? 20 : 0);
        if (score > best) { best = score; delimiter = candidate; }
      }
    }
  }
  const parsed = parseCsv(content, delimiter);
  if (preamble) parsed.rowStarts = parsed.rowStarts.map((start) => start + preamble[0].length);
  return { ...parsed, delimiter };
}

export function csvColumnLabel(index: number): string {
  let label = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label;
  }
  return label;
}

export function isCsvNumber(value: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim());
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export function compareCsvCells(a: string, b: string): number {
  if (!a.trim()) return b.trim() ? 1 : 0;
  if (!b.trim()) return -1;
  if (isCsvNumber(a) && isCsvNumber(b)) {
    const left = Number(a), right = Number(b);
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left < right ? -1 : 1;
  }
  return collator.compare(a, b);
}

export type CsvSource = CsvData & { delimiter: string };
export interface CsvWrite { row: number; column: number; value: string }

/** Where each field of the record at `start` begins and ends; a well-formed record only. */
function fieldsAt(text: string, start: number, delimiter: string): [number, number][] {
  const fields: [number, number][] = [];
  let from = start;
  let quoted = false;
  for (let i = start; ; i++) {
    const char = text[i];
    if (char === '"') quoted = !quoted;
    else if (char === undefined || (!quoted && (char === delimiter || char === "\r" || char === "\n"))) {
      fields.push([from, i]);
      if (char !== delimiter) return fields;
      from = i + 1;
    }
  }
}
function encode(value: string, wasQuoted = false): string {
  // Any of the separators, so the file still reads the same when its separator is detected.
  return wasQuoted || /[",;\t|\r\n]/.test(value) || /^\s|\s$/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
function check(parsed: CsvSource): void {
  if (parsed.malformed) throw new Error("Check the file in Source before editing this cell.");
}
const newline = (text: string) => /\r\n|\n|\r/.exec(text)?.[0] ?? "\n";

// Every edit replaces whole fields in place, so untouched quoting, blank
// lines, the BOM, and line endings survive. Ragged rows gain only the cells
// they need, and a record is never left as a blank line, which is no record.
export function writeCsvCells(text: string, parsed: CsvSource, cells: CsvWrite[]): string {
  check(parsed);
  const byRow = new Map<number, CsvWrite[]>();
  for (const cell of cells) {
    if (!(cell.column >= 0 && cell.column < CSV_COLUMN_LIMIT)) throw new Error(`Only the first ${CSV_COLUMN_LIMIT} columns can be edited here.`);
    if ((parsed.rows[cell.row]?.[cell.column] ?? "") !== cell.value) byRow.set(cell.row, [...byRow.get(cell.row) ?? [], cell]);
  }
  let out = "";
  let at = 0;
  const known = [...byRow].filter(([row]) => row < parsed.rows.length).sort((a, b) => a[0] - b[0]);
  for (const [row, writes] of known) {
    const fields = fieldsAt(text, parsed.rowStarts[row], parsed.delimiter);
    const raw = fields.map(([start, end]) => text.slice(start, end));
    for (const { column, value } of writes) {
      while (raw.length <= column) raw.push("");
      raw[column] = encode(value, value !== "" && raw[column].startsWith('"'));
    }
    out += text.slice(at, parsed.rowStarts[row]) + (raw.join(parsed.delimiter) || '""');
    at = fields[fields.length - 1][1];
  }
  out += text.slice(at);
  const added = [...byRow].filter(([row]) => row >= parsed.rows.length);
  if (!added.length) return out;
  if (parsed.sourceRows > parsed.rows.length) throw new Error("Rows cannot be added here: this file is only partly loaded.");
  const line = newline(text);
  const last = Math.max(...added.map(([row]) => row));
  for (let row = parsed.rows.length; row <= last; row++) {
    const raw = Array<string>(Math.max(1, parsed.sourceColumns)).fill("");
    for (const { column, value } of byRow.get(row) ?? []) {
      while (raw.length <= column) raw.push("");
      raw[column] = encode(value);
    }
    out += (out && !/[\r\n]$/.test(out) && out !== "\uFEFF" ? line : "") + (raw.join(parsed.delimiter) || '""') + line;
  }
  return out;
}

export function replaceCsvCell(text: string, parsed: CsvSource, row: number, column: number, value: string): string {
  return writeCsvCells(text, parsed, [{ row, column, value }]);
}

export function insertCsvRows(text: string, parsed: CsvSource, at: number, count: number): string {
  check(parsed);
  const line = newline(text);
  const blank = ((Array<string>(Math.max(1, parsed.sourceColumns)).fill("").join(parsed.delimiter) || '""') + line).repeat(count);
  if (at < parsed.rows.length) return text.slice(0, parsed.rowStarts[at]) + blank + text.slice(parsed.rowStarts[at]);
  if (parsed.sourceRows > parsed.rows.length) throw new Error("Rows cannot be added here: this file is only partly loaded.");
  return text + (text && !/[\r\n]$/.test(text) ? line : "") + blank;
}

export function deleteCsvRows(text: string, parsed: CsvSource, rows: number[]): string {
  check(parsed);
  let out = "";
  let at = 0;
  for (const row of [...rows].sort((a, b) => a - b)) {
    const fields = fieldsAt(text, parsed.rowStarts[row], parsed.delimiter);
    out += text.slice(at, parsed.rowStarts[row]);
    at = fields[fields.length - 1][1];
    at += text.startsWith("\r\n", at) ? 2 : at < text.length ? 1 : 0;
  }
  return out + text.slice(at);
}

/** Adds `insert` blank columns before `column`, or removes the listed ones. */
export function changeCsvColumns(text: string, parsed: CsvSource, change: { column: number; insert: number } | { remove: number[] }): string {
  check(parsed);
  if (parsed.truncated) throw new Error("Columns cannot change here: this file is only partly loaded.");
  let out = "";
  let at = 0;
  for (const start of parsed.rowStarts) {
    const fields = fieldsAt(text, start, parsed.delimiter);
    let raw = fields.map(([from, to]) => text.slice(from, to));
    if ("remove" in change) raw = raw.filter((_, column) => !change.remove.includes(column));
    else if (raw.length >= change.column) raw.splice(change.column, 0, ...Array<string>(change.insert).fill(""));
    out += text.slice(at, start) + (raw.join(parsed.delimiter) || '""');
    at = fields[fields.length - 1][1];
  }
  return out + text.slice(at);
}
