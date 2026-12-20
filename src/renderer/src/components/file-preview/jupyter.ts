import { jsonLanguage } from "@codemirror/lang-json";
import type { SyntaxNode } from "@lezer/common";

type Obj = Record<string, unknown>;
export type Cell = {
  cell_type: "markdown" | "code" | "raw";
  source: string | string[];
  outputs?: unknown[];
  execution_count?: number | null;
};
type Book = { cells: Cell[]; language: string; minor: number };

export function object(value: unknown): Obj | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Obj : undefined;
}

export function lines(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(s => typeof s === "string")) return value.join("");
}

function isCell(value: unknown): value is Cell {
  const cell = object(value);
  return !!cell && typeof cell.cell_type === "string" && ["markdown", "code", "raw"].includes(cell.cell_type) &&
    lines(cell.source) !== undefined &&
    (cell.outputs === undefined || Array.isArray(cell.outputs));
}

export function parseBook(text: string): Book | null {
  if (!text.trim()) return { cells: [], language: "", minor: 5 };
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (data.nbformat !== 4 || !Array.isArray(data.cells) || !data.cells.every(isCell)) return null;
    const language = data.metadata?.language_info?.name ?? data.metadata?.kernelspec?.language;
    return { cells: data.cells, language: typeof language === "string" ? language : "", minor: data.nbformat_minor };
  } catch {
    return null;
  }
}

// Replace only the cell source. Re-encoding a whole notebook would silently
// round large integers in rich outputs and rewrite other tools' metadata.
function field(text: string, node: SyntaxNode | null, name: string) {
  const matches = node?.getChildren("Property").filter(p => {
    const key = p.getChild("PropertyName");
    return key && JSON.parse(text.slice(key.from, key.to)) === name;
  });
  return matches?.length === 1 ? matches[0].lastChild : null;
}

function cellArray(text: string) {
  const root = jsonLanguage.parser.parse(text).topNode.getChild("Object");
  const array = field(text, root, "cells");
  if (array?.name !== "Array") throw new Error("Cannot locate notebook cells");
  return array;
}

export function editSource(text: string, index: number) {
  const cells = cellArray(text);
  const cell = cells.getChildren("Object")[index];
  const source = cell && field(text, cell, "source");
  if (!source || !["String", "Array"].includes(source.name)) throw new Error("Cannot locate cell source");
  const prefix = text.slice(0, source.from);
  const suffix = text.slice(source.to);
  return (value: string) => prefix + JSON.stringify(source.name === "String" ? value : value.split(/(?<=\n)/)) + suffix;
}

export function addCell(text: string, book: Book, type: "markdown" | "code") {
  const cell = {
    cell_type: type, metadata: {}, source: [],
    ...(book.minor >= 5 && { id: crypto.randomUUID() }),
    ...(type === "code" && { execution_count: null, outputs: [] }),
  };
  if (!text.trim()) return JSON.stringify({ cells: [cell], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1) + "\n";
  const array = cellArray(text);
  const last = array.getChildren("Object").at(-1);
  const at = last?.to ?? array.from + 1;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const block = JSON.stringify(cell, null, 1).replaceAll("\n", nl + "  ");
  return text.slice(0, at) + (last ? "," : "") + nl + "  " + block + text.slice(at);
}
