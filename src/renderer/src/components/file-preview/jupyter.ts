import { jsonLanguage } from "@codemirror/lang-json";
import type { SyntaxNode } from "@lezer/common";

type Obj = Record<string, unknown>;
export type Cell = {
  id?: string;
  cell_type: "markdown" | "code" | "raw";
  source: string | string[];
  outputs?: unknown[];
  execution_count?: number | null;
};
export type Book = { cells: Cell[]; language: string; minor: number };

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
    const language = data.metadata?.language_info?.name ?? data.metadata?.kernelspec?.language ?? data.metadata?.kernelspec?.name;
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
  const root = jsonLanguage.parser.parse(text.replace(/^\uFEFF/, " ")).topNode.getChild("Object");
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


export type CellAction = "up" | "down" | "duplicate" | "delete" | "markdown" | "code";
export function changeCells(text: string, book: Book, index: number, action: CellAction) {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const fresh = () => crypto.randomUUID();
  const insert = action === "code" || action === "markdown";
  const cell = {
    cell_type: action, metadata: {}, source: [],
    ...(book.minor >= 5 && { id: fresh() }),
    ...(action === "code" && { execution_count: null, outputs: [] }),
  };
  if (!text.trim() && insert) {
    return JSON.stringify({ cells: [cell], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1) + nl;
  }
  const array = cellArray(text);
  const nodes = array.getChildren("Object");
  const parts = nodes.map(node => text.slice(node.from, node.to));
  if (nodes.length !== book.cells.length || index < 0 || index >= nodes.length + Number(insert)) {
    throw new Error("Cannot locate cell");
  }
  if (insert) {
    parts.splice(index, 0, JSON.stringify(cell, null, 1).replaceAll("\n", nl + "  "));
  } else if (action === "delete") {
    parts.splice(index, 1);
  } else if (action === "duplicate") {
    const node = nodes[index];
    const id = field(text, node, "id");
    const copy = id ? text.slice(node.from, id.from) + JSON.stringify(fresh()) + text.slice(id.to, node.to)
      : book.minor < 5 ? parts[index] : '{"id":' + JSON.stringify(fresh()) + "," + parts[index].slice(1);
    parts.splice(index + 1, 0, copy);
  } else {
    const to = action === "up" ? index - 1 : index + 1;
    if (!nodes[to]) return text;
    [parts[index], parts[to]] = [parts[to], parts[index]];
  }
  const body = parts.length ? nl + "  " + parts.join("," + nl + "  ") + nl + " " : "";
  return text.slice(0, array.from + 1) + body + text.slice(array.to - 1);
}

// Preserve the original output JSON until the person explicitly runs or clears a cell.
export function setOutputs(text: string, index: number, outputs: unknown[], count: number | null) {
  const node = cellArray(text).getChildren("Object")[index];
  const output = field(text, node, "outputs");
  const execution = field(text, node, "execution_count");
  if (!output || !execution) throw new Error("Missing code cell fields. Check Source.");
  const patches = [{ node: output, value: JSON.stringify(outputs) }, { node: execution, value: JSON.stringify(count) }];
  for (const patch of patches.sort((a, b) => b.node.from - a.node.from)) {
    text = text.slice(0, patch.node.from) + patch.value + text.slice(patch.node.to);
  }
  return text;
}
