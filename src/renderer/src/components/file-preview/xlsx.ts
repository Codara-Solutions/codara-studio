import JSZip from "jszip";
import type { CSSProperties } from "react";
import { dateFromSerial, formatCode, formatNumber, isDateCode, readNumber, serialFromDate } from "./numberFormat";

// A light xlsx reader and writer. Reading keeps each cell's stored value and
// the looks a person notices. Writing replaces only the edited cells inside
// the sheet's own XML, so every other part of the file stays as it was.

export type CellValue = string | number | boolean | null;
export interface SheetCell {
  value: CellValue;
  style: number;
  formula?: string;
  /** A stored formula error such as #REF!. */
  error?: boolean;
}
export interface CellEdit { value: CellValue; style: number }
/** Edits of one sheet, by "row:column" from zero. */
export type SheetEdits = Map<string, CellEdit>;
export interface CellRange { row: number; column: number; rows: number; columns: number }
export interface CellLook { css: CSSProperties; code: string; align?: "left" | "center" | "right"; wrap: boolean }

export interface Sheet {
  rows: (SheetCell | undefined)[][];
  /** Up to the last cell that holds something. */
  rowCount: number;
  columnCount: number;
  truncated: boolean;
  /** Widths and heights the file sets, in pixels at 100%; zero is hidden. */
  widths: Map<number, number>;
  heights: Map<number, number>;
  defaultWidth?: number;
  merges: CellRange[];
  frozenRows: number;
  frozenColumns: number;
  /** Why no cell of this sheet can change here. */
  readOnly: string | null;
  /** Why this one cell cannot change here. */
  locked: (row: number, column: number) => string | null;
  /** Charts and pictures, which are kept in the file but not drawn. */
  drawings: boolean;
}

export interface Workbook {
  sheets: string[];
  date1904: boolean;
  look: (style: number) => CellLook;
  load: (index: number) => Promise<Sheet>;
  hasFormulas: () => Promise<boolean>;
  save: (edits: Map<number, SheetEdits>) => Promise<Uint8Array>;
}

export const MAX_ROWS = 50_000;
export const MAX_COLUMNS = 256;
const MAX_CELLS = 1_000_000;
const MAX_PART_BYTES = 200 * 1024 * 1024;
const DAMAGED = "This workbook is damaged and cannot be read.";

interface Element { start: number; bodyStart: number; bodyEnd: number; end: number; attrs: string; prefix: string }

// Scans for one closing tag per element, so a damaged file fails at once
// instead of being searched over and over.
function* elements(xml: string, name: string): Generator<Element> {
  const open = new RegExp(`<((?:[\\w.-]+:)?)${name}(?=[\\s/>])([^<>]*)>`, "g");
  for (let match = open.exec(xml); match; match = open.exec(xml)) {
    const bodyStart = open.lastIndex;
    const prefix = match[1];
    if (match[2].endsWith("/")) {
      yield { start: match.index, bodyStart, bodyEnd: bodyStart, end: bodyStart, attrs: match[2].slice(0, -1), prefix };
      continue;
    }
    const close = `</${prefix}${name}>`;
    const bodyEnd = xml.indexOf(close, bodyStart);
    if (bodyEnd < 0) throw new Error(DAMAGED);
    open.lastIndex = bodyEnd + close.length;
    yield { start: match.index, bodyStart, bodyEnd, end: open.lastIndex, attrs: match[2], prefix };
  }
}
const bodies = (xml: string, name: string) => [...elements(xml, name)].map((el) => ({ attrs: el.attrs, body: xml.slice(el.bodyStart, el.bodyEnd) }));
const first = (xml: string, name: string) => bodies(xml, name)[0];

const patterns = new Map<string, RegExp>();
function attr(attrs: string, name: string): string | undefined {
  let pattern = patterns.get(name);
  if (!pattern) patterns.set(name, pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  const match = pattern.exec(attrs);
  return match ? decode(match[1] ?? match[2]) : undefined;
}
const on = (value: string | undefined) => value === "1" || value === "true";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decode(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, decimal, name) => {
    if (name) return ENTITIES[name] ?? all;
    const point = hex ? parseInt(hex, 16) : Number(decimal);
    return point <= 0x10ffff ? String.fromCodePoint(point) : all;
  });
}
const encode = (text: string) => text
  // XML holds no control characters, and Excel reads _x000D_ as one.
  .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "").replace(/_(?=x[\da-f]{4}_)/gi, "_x005F_")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r\n?/g, "\n");

/** The text of a string item, without the reading hints (rPh) some languages add. */
function stringText(xml: string): string {
  const body = xml.replace(/<((?:[\w.-]+:)?)rPh[\s>][\s\S]*?<\/\1rPh>/g, "");
  return bodies(body, "t").map((part) => decode(part.body)).join("").replace(/_x([\da-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function columnLabel(index: number): string {
  let label = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
}
function parseAddress(address: string): { row: number; column: number } {
  const match = /^\$?([A-Z]{1,3})\$?(\d+)$/.exec(address);
  if (!match) throw new Error(DAMAGED);
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  return { row: Number(match[2]) - 1, column: column - 1 };
}
function parseRange(ref: string): CellRange {
  const [from, to = from] = ref.split(":").map(parseAddress);
  return { ...from, rows: to.row - from.row + 1, columns: to.column - from.column + 1 };
}
const contains = (range: CellRange, row: number, column: number) =>
  row >= range.row && row < range.row + range.rows && column >= range.column && column < range.column + range.columns;

// The palette behind indexed colors, from index 8.
const INDEXED = ("000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 800000 008000 000080 808000 800080 008080 C0C0C0 808080 " +
  "9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF " +
  "00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 " +
  "003366 339966 003300 333300 993300 993366 333399 333333").split(" ");

function readStyles(xml: string, theme: string): (style: number) => CellLook {
  const scheme = ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"].map((name) => {
    const body = first(theme, name)?.body ?? "";
    return /(?:lastClr|val)="([\da-f]{6})"/i.exec(body)?.[1];
  });
  const color = (parent: string, name: string): string | undefined => {
    const attrs = first(parent, name)?.attrs;
    if (attrs === undefined) return undefined;
    const themed = attr(attrs, "theme");
    const index = attr(attrs, "indexed");
    const hex = attr(attrs, "rgb")?.slice(-6) ?? (themed !== undefined ? scheme[Number(themed)] : index !== undefined ? INDEXED[Number(index) - 8] : undefined);
    if (!hex || !/^[\da-f]{6}$/i.test(hex)) return undefined;
    const tint = Number(attr(attrs, "tint") ?? 0);
    return "#" + hex.match(/../g)!.map((part) => {
      const channel = parseInt(part, 16);
      return Math.round(tint < 0 ? channel * (1 + tint) : channel + (255 - channel) * tint).toString(16).padStart(2, "0");
    }).join("");
  };
  const list = (group: string, name: string) => bodies(first(xml, group)?.body ?? "", name);
  const formats = new Map(list("numFmts", "numFmt").map(({ attrs }) => [Number(attr(attrs, "numFmtId")), attr(attrs, "formatCode") ?? "General"]));
  const flag = (body: string, name: string) => {
    const found = first(body, name);
    return !!found && !["0", "false", "none"].includes(attr(found.attrs, "val") ?? "1");
  };
  const points = (body: string) => Number(attr(first(body, "sz")?.attrs ?? "", "val") ?? 11);
  // Sizes are kept against the workbook's own body text, which shows at the grid's size.
  const base = points(list("fonts", "font")[0]?.body ?? "");
  const fonts = list("fonts", "font").map(({ body }) => ({
    fontSize: points(body) === base ? undefined : `${Math.min(3, Math.max(0.7, points(body) / base))}em`,
    fontWeight: flag(body, "b") ? 650 : undefined,
    fontStyle: flag(body, "i") ? "italic" : undefined,
    textDecoration: [flag(body, "u") && "underline", flag(body, "strike") && "line-through"].filter(Boolean).join(" ") || undefined,
    color: color(body, "color"),
  }));
  const fills = list("fills", "fill").map(({ body }) => {
    const pattern = first(body, "patternFill");
    return pattern && !["none", undefined].includes(attr(pattern.attrs, "patternType")) ? color(pattern.body, "fgColor") : undefined;
  });
  const borders = list("borders", "border").map(({ body }) => {
    const css: CSSProperties = {};
    for (const [side, key] of [["top", "borderTop"], ["bottom", "borderBottom"], ["left", "borderLeft"], ["right", "borderRight"]] as const) {
      const line = first(body, side);
      const kind = line && attr(line.attrs, "style");
      if (kind && kind !== "none") {
        css[key] = `${kind === "medium" || kind === "thick" ? 2 : kind === "double" ? 3 : 1}px ${kind === "double" ? "double" : /dash|dot/i.test(kind) ? "dashed" : "solid"} var(--grid-line-strong)`;
      }
    }
    return css;
  });
  const looks = list("cellXfs", "xf").map(({ attrs, body }): CellLook => {
    const at = (name: string) => Number(attr(attrs, name) ?? 0);
    const { color: ink, ...font } = fonts[at("fontId")] ?? {};
    const fill = fills[at("fillId")];
    const css: CSSProperties = { ...borders[at("borderId")], ...font };
    const luminance = (hex: string) => [299, 587, 114].reduce((sum, weight, i) => sum + weight * parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16), 0) / 1000;
    if (fill) {
      css.backgroundColor = fill;
      css.color = ink ?? (luminance(fill) > 140 ? "#1c1c1c" : "#ffffff");
    } else if (ink && luminance(ink) > 30 && luminance(ink) < 235) {
      // Black and white follow the reading background; a color leans to its ink so it stays readable there.
      css.color = `color-mix(in oklab, ${ink} 65%, var(--ink))`;
    }
    const alignment = first(body, "alignment")?.attrs ?? "";
    const horizontal = attr(alignment, "horizontal");
    const indent = Number(attr(alignment, "indent") ?? 0);
    if (indent) css.paddingLeft = `calc(var(--grid-pad) + ${Math.min(indent, 15) * 9}px)`;
    return {
      css, code: formatCode(at("numFmtId"), formats), wrap: on(attr(alignment, "wrapText")),
      align: horizontal === "left" || horizontal === "right" ? horizontal : horizontal?.startsWith("center") ? "center" : undefined,
    };
  });
  const plain: CellLook = { css: {}, code: "General", wrap: false };
  return (style) => looks[style] ?? plain;
}

export async function openWorkbook(bytes: Uint8Array): Promise<Workbook> {
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error("This workbook has a password or is in the old Excel format. Open it in Excel.");
  const zip = await JSZip.loadAsync(bytes).catch(() => { throw new Error(DAMAGED); });
  const read = async (path: string, from = zip) => {
    const file = from.file(path);
    if (!file) return "";
    const size = (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    if (size > MAX_PART_BYTES) throw new Error("This sheet is too large to open here.");
    // Strict, so text this cannot read back exactly is never saved over.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.async("uint8array"));
  };
  const relations = async (path: string) => {
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const xml = await read(`${folder}_rels/${path.slice(folder.length)}.rels`);
    return bodies(xml, "Relationship").map(({ attrs }) => {
      const target = attr(attrs, "Target") ?? "";
      // Resolved as a URL so "../tables/table1.xml" and "/xl/..." both work.
      const full = attr(attrs, "TargetMode") === "External" ? "" : decodeURIComponent(new URL(target, `file:///${folder}`).pathname.slice(1));
      return { id: attr(attrs, "Id"), type: attr(attrs, "Type")?.split("/").pop(), path: full };
    });
  };
  const book = (await relations("")).find((rel) => rel.type === "officeDocument")?.path ?? "xl/workbook.xml";
  const xml = await read(book);
  const parts = await relations(book);
  const part = (type: string) => parts.find((rel) => rel.type === type)?.path ?? "";
  const sheets = bodies(xml, "sheet").flatMap(({ attrs }) => {
    const id = /(?:^|\s)[\w.-]+:id\s*=\s*["']([^"']*)/.exec(attrs)?.[1];
    const target = parts.find((rel) => rel.id === id);
    return target?.type === "worksheet" && !["hidden", "veryHidden"].includes(attr(attrs, "state") ?? "") ? [{ name: attr(attrs, "name") ?? "Sheet", path: target.path }] : [];
  });
  if (!sheets.length) throw new Error(DAMAGED);
  const date1904 = on(attr(first(xml, "workbookPr")?.attrs ?? "", "date1904"));
  const strings = bodies(await read(part("sharedStrings")), "si").map(({ body }) => stringText(body));
  const look = readStyles(await read(part("styles")), await read(part("theme")));
  const signed = Object.keys(zip.files).some((name) => name.startsWith("_xmlsignatures/"));
  let formulas: Promise<boolean> | null = null;

  const load = async (index: number): Promise<Sheet> => {
    const { path } = sheets[index];
    const source = await read(path);
    const sheet = readSheet(source, strings, signed);
    const locks: { range: CellRange; why: string }[] = [];
    for (const rel of await relations(path)) {
      if (rel.type !== "table" && rel.type !== "pivotTable") continue;
      const table = await read(rel.path);
      const range = parseRange(attr(first(table, rel.type === "table" ? "table" : "location")?.attrs ?? "", "ref") ?? "A1");
      // Excel repairs a table whose headings no longer match its own list of names.
      if (rel.type === "table") locks.push({ range: { ...range, rows: Number(attr(first(table, "table").attrs, "headerRowCount") ?? 1) }, why: "Table headings can only be changed in Excel." });
      else locks.push({ range, why: "Pivot tables can only be changed in Excel." });
    }
    const own = sheet.locked;
    return { ...sheet, locked: (row, column) => own(row, column) ?? locks.find((lock) => contains(lock.range, row, column))?.why ?? null };
  };

  const hasFormulas = () => formulas ??= (async () => {
    for (const { path } of sheets) if (/<(?:[\w.-]+:)?f[\s/>]/.test(await read(path))) return true;
    return false;
  })();

  const save = async (edits: Map<number, SheetEdits>) => {
    // From the original bytes each time, so an undone edit leaves no trace.
    const next = await JSZip.loadAsync(bytes);
    const put = (path: string, text: string) => next.file(path, new TextEncoder().encode(text), { createFolders: false, date: new Date() });
    let overwritten = false;
    for (const [index, cells] of edits) {
      if (!cells.size) continue;
      const patched = patchSheet(await read(sheets[index].path), cells);
      overwritten ||= patched.overwroteFormula;
      put(sheets[index].path, patched.xml);
    }
    // Stored results are stale now, so Excel works them out again as it opens.
    if (await hasFormulas()) put(book, recalculateOnOpen(xml));
    const chain = part("calcChain");
    if (overwritten && next.file(chain)) {
      // A chain entry for a cell without a formula makes Excel report damage; it rebuilds a missing chain.
      next.remove(chain);
      const folder = book.slice(0, book.lastIndexOf("/") + 1);
      const drop = (text: string, name: string, test: (attrs: string) => boolean) =>
        [...elements(text, name)].reverse().reduce((all, el) => test(el.attrs) ? all.slice(0, el.start) + all.slice(el.end) : all, text);
      const rels = `${folder}_rels/${book.slice(folder.length)}.rels`;
      put(rels, drop(await read(rels), "Relationship", (attrs) => !!attr(attrs, "Type")?.endsWith("/calcChain")));
      put("[Content_Types].xml", drop(await read("[Content_Types].xml"), "Override", (attrs) => attr(attrs, "PartName") === `/${chain}`));
    }
    return next.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  };
  return { sheets: sheets.map(({ name }) => name), date1904, look, load, hasFormulas, save };
}

function readSheet(xml: string, strings: string[], signed: boolean): Sheet {
  const data = elements(xml, "sheetData").next().value as Element | undefined;
  if (!data) throw new Error(DAMAGED);
  const head = xml.slice(0, data.start);
  const tail = xml.slice(data.end);
  const body = xml.slice(data.bodyStart, data.bodyEnd);
  const rows: Sheet["rows"] = [];
  const widths = new Map<number, number>();
  const heights = new Map<number, number>();
  const locks: { range: CellRange; why: string }[] = [];
  const format = first(head, "sheetFormatPr")?.attrs ?? "";
  // A column's width is in characters of the default font, 7 px each; the
  // extra leaves room for Studio's wider cell padding.
  const width = (chars: string) => Math.round(Number(chars) * 7 + 12);
  for (const { attrs } of bodies(first(head, "cols")?.body ?? "", "col")) {
    const size = on(attr(attrs, "hidden")) ? 0 : attr(attrs, "width") ? width(attr(attrs, "width")!) : undefined;
    const last = Math.min(Number(attr(attrs, "max")), MAX_COLUMNS);
    for (let column = Number(attr(attrs, "min")); size !== undefined && column <= last; column++) widths.set(column - 1, size);
  }
  let rowCount = 0, columnCount = 0, cells = 0, row = -1, ordered = !/<!--|<!\[CDATA\[/.test(body);
  for (const line of elements(body, "row")) {
    const number = attr(line.attrs, "r");
    const index = number ? Number(number) - 1 : row + 1;
    if (!(index > row)) ordered = false;
    row = index;
    const kept = index < MAX_ROWS && cells < MAX_CELLS;
    if (kept) {
      const height = Number(attr(line.attrs, "ht"));
      if (on(attr(line.attrs, "hidden"))) heights.set(index, 0);
      // Points to pixels; a height nobody chose is not made tighter than the grid's own.
      else if (height > 20 || (height && on(attr(line.attrs, "customHeight")))) heights.set(index, height * 4 / 3);
    }
    if (line.bodyStart === line.bodyEnd) continue;
    const inner = body.slice(line.bodyStart, line.bodyEnd);
    if (!kept) {
      if (/<(?:[\w.-]+:)?(?:v|t)[\s>]/.test(inner)) rowCount = index + 1;
      continue;
    }
    const list: Sheet["rows"][number] = [];
    let column = -1;
    for (const el of elements(inner, "c")) {
      cells++;
      const address = attr(el.attrs, "r");
      const next = address ? parseAddress(address).column : column + 1;
      if (!(next > column)) ordered = false;
      column = next;
      const content = inner.slice(el.bodyStart, el.bodyEnd);
      const cell: SheetCell = { value: null, style: Number(attr(el.attrs, "s") ?? 0) };
      const type = attr(el.attrs, "t");
      if (content) {
        const raw = first(content, "v")?.body;
        if (type === "inlineStr") cell.value = stringText(content);
        else if (raw !== undefined && raw !== "") {
          if (type === "s") cell.value = strings[Number(raw)] ?? "";
          else if (type === "b") cell.value = raw === "1";
          else if (type === "str" || type === "e" || type === "d") cell.value = decode(raw);
          else cell.value = Number(raw);
          if (type === "e") cell.error = true;
        }
        const formula = first(content, "f");
        if (formula) {
          cell.formula = decode(formula.body);
          const ref = attr(formula.attrs, "ref");
          const kind = attr(formula.attrs, "t");
          if (ref && (kind === "array" || kind === "dataTable")) locks.push({ range: parseRange(ref), why: "This cell is part of a formula that fills several cells. Change it in Excel." });
          else if (ref) locks.push({ range: { row: index, column, rows: 1, columns: 1 }, why: "Other cells use this cell's formula. Change it in Excel." });
        }
      }
      if (column < MAX_COLUMNS) list[column] = cell;
      if (cell.value !== null || cell.formula !== undefined) {
        columnCount = Math.max(columnCount, column + 1);
        rowCount = index + 1;
      }
    }
    if (list.length) rows[index] = list;
  }
  const pane = first(first(head, "sheetViews")?.body ?? "", "pane")?.attrs ?? "";
  const frozen = attr(pane, "state")?.startsWith("frozen");
  const protection = first(tail, "sheetProtection")?.attrs;
  const readOnly = signed ? "This workbook is signed. Changing it would break the signature."
    : protection && on(attr(protection, "sheet")) ? "This sheet is protected. Unprotect it in Excel to change it."
    : !ordered ? "This sheet is stored in a way Studio can read but not safely change." : null;
  const base = attr(format, "defaultColWidth");
  return {
    rows, rowCount, columnCount, widths, heights, readOnly,
    truncated: rowCount > MAX_ROWS || columnCount > MAX_COLUMNS || cells >= MAX_CELLS,
    defaultWidth: base ? width(base) : undefined,
    merges: bodies(first(tail, "mergeCells")?.body ?? "", "mergeCell").map(({ attrs }) => parseRange(attr(attrs, "ref") ?? "A1")),
    frozenRows: frozen ? Number(attr(pane, "ySplit") ?? 0) : 0,
    frozenColumns: frozen ? Number(attr(pane, "xSplit") ?? 0) : 0,
    locked: (at, column) => locks.find((lock) => contains(lock.range, at, column))?.why ?? null,
    drawings: /<(?:[\w.-]+:)?(?:drawing|picture)[\s/>]/.test(tail),
  };
}

/** The sheet's XML with these cells replaced; everything else is copied as it is. */
export function patchSheet(xml: string, edits: SheetEdits): { xml: string; overwroteFormula: boolean } {
  const data = elements(xml, "sheetData").next().value as Element | undefined;
  if (!data) throw new Error(DAMAGED);
  const { prefix } = data;
  const byRow = new Map<number, [number, CellEdit][]>();
  for (const [key, edit] of edits) {
    const [row, column] = key.split(":").map(Number);
    byRow.set(row, [...byRow.get(row) ?? [], [column, edit]]);
  }
  let overwroteFormula = false;
  let lastRow = 0, lastColumn = 0;

  // Copies `body`, handing over each element that has an edit and adding the
  // missing ones where their place in the order is.
  const merge = <T>(body: string, name: string, todo: [number, T][], place: (attrs: string) => number | null, write: (index: number, edit: T, old: Element | null) => string) => {
    const pending = [...todo].sort((a, b) => a[0] - b[0]);
    let out = "", at = 0, last = -1;
    const flush = (limit: number) => {
      while (pending.length && pending[0][0] < limit) out += write(...pending.shift()!, null);
    };
    for (const el of elements(body, name)) {
      last = place(el.attrs) ?? last + 1;
      out += body.slice(at, el.start);
      flush(last);
      out += pending[0]?.[0] === last ? write(...pending.shift()!, el) : body.slice(el.start, el.end);
      at = el.end;
    }
    flush(Infinity);
    return out + body.slice(at);
  };
  const source = xml.slice(data.bodyStart, data.bodyEnd);
  const body = merge(source, "row", [...byRow], (attrs) => attr(attrs, "r") ? Number(attr(attrs, "r")) - 1 : null, (row, cells, old) => {
    const inner = old ? source.slice(old.bodyStart, old.bodyEnd) : "";
    const next = merge(inner, "c", cells, (attrs) => attr(attrs, "r") ? parseAddress(attr(attrs, "r")!).column : null, (column, edit, cell) => {
      if (cell && [...elements(inner.slice(cell.bodyStart, cell.bodyEnd), "f")].length) overwroteFormula = true;
      if (!cell && edit.value === null) return "";
      lastRow = Math.max(lastRow, row);
      lastColumn = Math.max(lastColumn, column);
      const style = cell ? attr(cell.attrs, "s") : edit.style || undefined;
      const open = `<${prefix}c r="${columnLabel(column)}${row + 1}"${style !== undefined ? ` s="${style}"` : ""}`;
      const close = `</${prefix}c>`;
      if (edit.value === null) return `${open}/>`;
      if (typeof edit.value === "string") return `${open} t="inlineStr"><${prefix}is><${prefix}t xml:space="preserve">${encode(edit.value)}</${prefix}t></${prefix}is>${close}`;
      return `${open}${typeof edit.value === "boolean" ? ' t="b"' : ""}><${prefix}v>${Number(edit.value)}</${prefix}v>${close}`;
    });
    if (!next) return old ? source.slice(old.start, old.end) : "";
    // "spans" is a hint about which columns the row uses; a wrong one is worse than none.
    return `<${prefix}row${old ? old.attrs.replace(/\sspans="[^"]*"/, "").trimEnd() : ` r="${row + 1}"`}>${next}</${prefix}row>`;
  });
  const head = xml.slice(0, data.start).replace(/(<(?:[\w.-]+:)?dimension\s[^<>]*?ref=")([A-Z]+\d+(?::[A-Z]+\d+)?)"/, (_, before, ref) => {
    const range = parseRange(ref);
    const row = Math.max(range.row + range.rows - 1, lastRow);
    const column = Math.max(range.column + range.columns - 1, lastColumn);
    return `${before}${columnLabel(range.column)}${range.row + 1}:${columnLabel(column)}${row + 1}"`;
  });
  return { xml: `${head}<${prefix}sheetData${data.attrs.trimEnd()}>${body}</${prefix}sheetData>${xml.slice(data.end)}`, overwroteFormula };
}

export function recalculateOnOpen(xml: string): string {
  const calc = elements(xml, "calcPr").next().value as Element | undefined;
  if (calc) {
    const attrs = calc.attrs.replace(/\sfullCalcOnLoad\s*=\s*(?:"[^"]*"|'[^']*')/, "").trimEnd();
    return `${xml.slice(0, calc.start)}<${calc.prefix}calcPr${attrs} fullCalcOnLoad="1"/>${xml.slice(calc.end)}`;
  }
  // The schema fixes where calcPr goes: after the last of these that is there.
  for (const name of ["definedNames", "externalReferences", "functionGroups", "sheets"]) {
    const before = elements(xml, name).next().value as Element | undefined;
    if (before) return `${xml.slice(0, before.end)}<${before.prefix}calcPr fullCalcOnLoad="1"/>${xml.slice(before.end)}`;
  }
  throw new Error(DAMAGED);
}

export function cellText(cell: SheetCell | undefined, look: (style: number) => CellLook, date1904: boolean): string {
  if (!cell) return "";
  if (cell.value === null) return cell.formula === undefined ? "" : `=${cell.formula}`;
  if (typeof cell.value === "number") return formatNumber(cell.value, look(cell.style).code, date1904);
  return typeof cell.value === "boolean" ? cell.value ? "TRUE" : "FALSE" : cell.value;
}

const isoDate = (at: Date) => at.toISOString().slice(0, 10);

/** What a cell holds, as a person would type it. */
export function editText(cell: SheetCell | undefined, look: (style: number) => CellLook, date1904: boolean): string {
  if (!cell) return "";
  if (cell.formula !== undefined) return `=${cell.formula || "(shared formula)"}`;
  if (typeof cell.value !== "number") return cellText(cell, look, date1904);
  const { code } = look(cell.style);
  if (isDateCode(code) && cell.value >= 1) {
    const at = dateFromSerial(cell.value, date1904);
    return cell.value % 1 ? `${isoDate(at)} ${at.toISOString().slice(11, 19)}` : isoDate(at);
  }
  return code.includes("%") ? `${Number((cell.value * 100).toPrecision(15))}%` : String(cell.value);
}

/** The value typed text stands for in a cell of this number format; it throws words to show. */
export function typedValue(text: string, code: string, date1904: boolean): CellValue {
  if (text === "") return null;
  if (text.length > 32_767) throw new Error("A cell holds at most 32,767 characters.");
  if (code === "@") return text;
  if (/^=./.test(text)) throw new Error("Studio cannot add or change formulas. Use Excel for this cell.");
  const trimmed = text.trim();
  if (/^(true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === "true";
  const date = isDateCode(code) ? /^(\d{4})-(\d\d?)-(\d\d?)(?:[ T](\d\d?):(\d\d)(?::(\d\d))?)?$/.exec(trimmed) : null;
  if (date) {
    const day = serialFromDate(Number(date[1]), Number(date[2]), Number(date[3]), date1904);
    if (day !== null) return day + (Number(date[4] ?? 0) * 3600 + Number(date[5] ?? 0) * 60 + Number(date[6] ?? 0)) / 86_400;
  }
  const number = readNumber(trimmed);
  if (!number) return text;
  return !number.percent && code.includes("%") ? Number((number.value / 100).toPrecision(15)) : number.value;
}
