import {
  memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref,
} from "react";
import type { ReaderBackground } from "@shared/types";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import FindBar from "../find/FindBar";
import { useGridFind, type GridSource } from "../find/useGridFind";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { useViewerZoom } from "../zoom/useViewerZoom";
import ColumnResize from "./ColumnResize";
import { csvColumnLabel, parseCsv } from "./csv";
import type { RowSort } from "./queryRows";
import "./reader.css";
import "./sheet-grid.css";

// The one grid behind CSV, Excel and SQLite files. Rows and columns are the
// places on screen; each viewer maps them to its own file. Only the cells in
// view are mounted, so a long or wide file scrolls like a short one.

export interface GridCellLook { css?: CSSProperties; align?: "left" | "center" | "right"; wrap?: boolean; /** Decimals may be cut to fit, as in a cell without a number format. */ general?: boolean }
export interface GridRange { row: number; column: number; rows: number; columns: number }
export interface GridWrite { row: number; column: number; text: string }
export interface GridModel {
  rows: number;
  columns: number;
  headRows: number;
  headColumns: number;
  /** Rows and columns past the data can be typed into. */
  grows: boolean;
  text: (row: number, column: number) => string;
  /** What editing the cell starts from. */
  edit: (row: number, column: number) => string;
  number: (row: number, column: number) => number | null;
  look: (row: number, column: number) => GridCellLook | undefined;
  /** Column in the file, which its letter names. */
  source: (column: number) => number;
  rowNumber: (row: number) => number | string;
  /** data-cell, which find paints by. */
  id: (row: number, column: number) => string;
  title: (column: number) => string;
  width: (column: number) => number;
  fit: (column: number) => number;
  height: (row: number) => number;
  merges: GridRange[];
  /** Throws words to show. Absent: nothing here can change. */
  write?: (cells: GridWrite[]) => void;
  /** Why, when there is no `write`. */
  readOnly?: string;
  locked?: (row: number, column: number) => string | null;
  /** Changes when the file changed other than through `write`. */
  revision: unknown;
}
export interface GridMenuItem { label: string; run: () => void }
export interface SheetGridHandle {
  /** Applies the cell being edited; false when it could not be. */
  commit: () => boolean;
  clearSelection: () => void;
}

interface Selection { row: number; column: number; toRow: number; toColumn: number }
interface Edit { row: number; column: number; draft: string; from: "cell" | "key" | "bar"; revision: unknown }

const GUTTER = 46;
const LETTERS = 24;
const OVERSCAN = 8;
const MAX_WRITES = 200_000;
const IS_MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
// The last copy, so a paste inside Studio keeps full values, not their shown form.
let copied: { text: string; cells: string[][] } | null = null;

let ruler: CanvasRenderingContext2D | null = null;
/** Text width at 100% zoom, with room for tabular figures. */
export function textWidth(text: string): number {
  if (!ruler) {
    ruler = document.createElement("canvas").getContext("2d");
    if (ruler) ruler.font = `13px ${getComputedStyle(document.body).fontFamily || "sans-serif"}`;
  }
  return (ruler?.measureText(text).width ?? text.length * 7) * 1.04;
}
export function fitWidth(texts: Iterable<string>, least = 64, most = 320): number {
  let width = least;
  for (const text of texts) width = Math.max(width, textWidth(text.slice(0, 80)) + 20);
  return Math.ceil(Math.min(width, most));
}
/** Row height that shows this text wrapped at `width`. */
export function wrappedHeight(text: string, width: number, single: number): number {
  let lines = 0;
  for (const line of text.split("\n", 40)) lines += Math.max(1, Math.ceil(line.length * 5 < width - 18 ? 1 : textWidth(line) * 1.06 / (width - 18)));
  return Math.max(single, Math.min(lines, 20) * 18 + 8);
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
/** Index of the last offset at or before `at`. */
function indexAt(offsets: Float64Array, at: number): number {
  let low = 0, high = offsets.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (offsets[middle] <= at) low = middle; else high = middle - 1;
  }
  return low;
}
function offsetsOf(count: number, size: (index: number) => number): Float64Array {
  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i] + size(i);
  return offsets;
}
const between = (value: number, a: number, b: number) => value >= Math.min(a, b) && value <= Math.max(a, b);

export default function SheetGrid({ model, background, label, stripes = false, gutter = true, sort, onSort, onResize, onUndo, onRedo, onSave, menu, tools, panel, status, facts, onEditing, place = "", gridRef }: {
  model: GridModel;
  background: ReaderBackground;
  label: string;
  stripes?: boolean;
  gutter?: boolean;
  sort: RowSort;
  onSort: (column: number) => void;
  onResize: (column: number, width: number) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onSave?: () => void;
  /** Right-click on row numbers or column letters. */
  menu?: (axis: "row" | "column", from: number, to: number) => GridMenuItem[];
  /** At the end of the value bar. */
  tools?: ReactNode;
  /** Under the value bar: the filter, notices. */
  panel?: ReactNode;
  /** The left of the status line: sheet tabs. */
  status?: ReactNode;
  facts: string;
  onEditing?: (editing: boolean) => void;
  /** What is on screen: another sheet starts at its top. */
  place?: string;
  gridRef?: Ref<SheetGridHandle>;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, left: 0, width: 0, height: 0 });
  const [selection, setSelectionState] = useState<Selection | null>(null);
  const [edit, setEditState] = useState<Edit | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [menuAt, setMenuAt] = useState<{ axis: "row" | "column"; items: GridMenuItem[] } | null>(null);
  const menuAnchor = useRef<HTMLElement | null>(null);
  // Keys can arrive faster than renders: each acts on what the one before left.
  const live = useRef({ selection, edit, model });
  live.current.model = model;
  const setSelection = (next: Selection | null) => { live.current.selection = next; setSelectionState(next); };
  const setEdit = (next: Edit | null) => { live.current.edit = next; setEditState(next); };

  const { zoom, apply, focus } = useViewerZoom({ rootRef, scrollerRef, min: 0.5, max: 3 });
  usePublishViewerControl("zoom", useMemo(() => ({ level: zoom, apply, focus }), [zoom, apply, focus]));
  // A zoom keeps the point under the pointer; a sheet at its top or left edge stays there.
  const zoomed = useRef(zoom);
  useLayoutEffect(() => {
    if (zoomed.current === zoom) return;
    zoomed.current = zoom;
    if (view.top === 0) scrollerRef.current!.scrollTop = 0;
    if (view.left === 0) scrollerRef.current!.scrollLeft = 0;
  }, [zoom]);
  const placed = useRef(place);
  useLayoutEffect(() => {
    if (placed.current === place) return;
    placed.current = place;
    scrollerRef.current?.scrollTo(0, 0);
  }, [place]);
  const px = (value: number) => Math.round(value * zoom);
  const gutterWidth = gutter ? px(Math.max(GUTTER, 22 + 8 * String(model.rowNumber(Math.max(0, model.rows - 1))).length)) : 0;
  const lettersHeight = px(LETTERS);

  // Blank rows and columns fill the pane and leave somewhere to type next.
  const spare = useMemo(() => {
    let width = gutterWidth, height = lettersHeight;
    for (let column = 0; column < model.columns && width < view.width; column++) width += px(model.width(column));
    for (let row = 0; row < model.rows && height < view.height; row++) height += px(model.height(row));
    const fill = { rows: Math.max(0, Math.ceil((view.height - height) / px(model.height(model.rows)))), columns: Math.max(0, Math.ceil((view.width - width) / px(model.width(model.columns)))) };
    return model.grows ? { rows: Math.max(20, fill.rows), columns: Math.max(1, fill.columns) } : fill;
  }, [model, view.width, view.height, zoom, gutterWidth]);
  const rows = model.rows + spare.rows;
  const columns = model.columns + spare.columns;
  const tops = useMemo(() => offsetsOf(rows, (row) => px(model.height(row))), [model, rows, zoom]);
  const lefts = useMemo(() => offsetsOf(columns, (column) => px(model.width(column))), [model, columns, zoom]);
  // Frozen panes that would fill a small pane scroll with the rest instead.
  const headColumns = view.width && gutterWidth + lefts[Math.min(model.headColumns, columns)] > view.width * 0.6 ? 0 : Math.min(model.headColumns, columns);
  const headRows = view.height && tops[Math.min(model.headRows, rows)] > view.height * 0.6 ? 0 : Math.min(model.headRows, rows);
  const headHeight = lettersHeight + tops[headRows];
  // Blank columns that only fill the pane are cut at its edge, so they add no scrolling.
  const filled = gutterWidth + lefts[model.columns] < view.width;
  const width = filled ? view.width : gutterWidth + lefts[columns];
  const height = model.grows ? lettersHeight + tops[rows] : Math.max(view.height, lettersHeight + tops[model.rows]);
  const firstRow = Math.max(headRows, indexAt(tops, view.top + tops[headRows]) - OVERSCAN);
  const lastRow = Math.min(rows, indexAt(tops, view.top + view.height) + OVERSCAN);
  // Text from a cell further left can run into view, so a few more start there.
  const firstColumn = Math.max(headColumns, indexAt(lefts, view.left + lefts[headColumns]) - 6);
  const lastColumn = Math.min(columns, indexAt(lefts, view.left + view.width - gutterWidth) + 3);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current!;
    const measure = () => setView((was) => {
      const next = { top: scroller.scrollTop, left: scroller.scrollLeft, width: scroller.clientWidth, height: scroller.clientHeight };
      return (Object.keys(next) as (keyof typeof next)[]).every((key) => next[key] === was[key]) ? was : next;
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    scroller.addEventListener("scroll", measure, { passive: true });
    return () => { observer.disconnect(); scroller.removeEventListener("scroll", measure); };
  }, []);

  const covered = useMemo(() => {
    const map = new Map<string, GridRange>();
    for (const range of model.merges) {
      for (let row = range.row; row < Math.min(range.row + range.rows, model.rows); row++) {
        for (let column = range.column; column < range.column + range.columns; column++) map.set(`${row}:${column}`, range);
      }
    }
    return map;
  }, [model]);
  const cellAt = (row: number, column: number) => covered.get(`${row}:${column}`) ?? { row, column, rows: 1, columns: 1 };

  const reveal = useCallback((row: number, column: number, center = false) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (row >= headRows) {
      const top = tops[row] - tops[headRows];
      const room = scroller.clientHeight - headHeight;
      if (center) scroller.scrollTop = top - room / 2;
      else scroller.scrollTop = Math.min(top, Math.max(scroller.scrollTop, tops[row + 1] - tops[headRows] - room));
    }
    if (column >= headColumns) {
      const left = lefts[column] - lefts[headColumns];
      const room = scroller.clientWidth - gutterWidth - lefts[headColumns];
      scroller.scrollLeft = Math.min(left, Math.max(scroller.scrollLeft, lefts[column + 1] - lefts[headColumns] - room));
    }
  }, [tops, lefts, headRows, headColumns, headHeight, gutterWidth]);
  const revealNow = useRef(reveal);
  revealNow.current = reveal;

  const findGrid = useMemo<GridSource>(() => ({ rows: model.rows, columns: model.columns, text: model.text, cellId: model.id }), [model]);
  const find = useGridFind({
    hostRef: rootRef, scrollerRef, grid: model.rows ? findGrid : null, label: `Find in ${label}`,
    scrollToRow: (row, column) => reveal(row, column, true),
    anchorCell: () => selection && { row: selection.row, column: selection.column },
  });

  const editing = edit !== null;
  useEffect(() => onEditing?.(editing), [editing]);
  // Rows can be gone after a filter, a delete or a reload.
  useEffect(() => {
    if (selection && (selection.row >= rows || selection.column >= columns)) setSelection(null);
  }, [rows, columns]);

  const focusGrid = () => scrollerRef.current?.focus({ preventScroll: true });
  const select = (row: number, column: number, extend = false) => {
    const from = live.current.selection;
    if (!model.grows && (!model.rows || !model.columns)) return;
    row = clamp(row, 0, (model.grows ? rows : model.rows) - 1);
    column = clamp(column, 0, (model.grows ? columns : model.columns) - 1);
    setSelection(extend && from ? { ...from, toRow: row, toColumn: column } : { row, column, toRow: row, toColumn: column });
    setMessage(null);
    revealNow.current(row, column);
  };
  const move = (down: number, right: number, extend = false) => {
    const from = live.current.selection;
    if (!from) return select(0, 0);
    const start = extend ? { row: from.toRow, column: from.toColumn } : from;
    const block = cellAt(start.row, start.column);
    // Out of a merged cell in one step, and onto the corner of the next one.
    const next = { ...cellAt(
      clamp(down > 0 ? Math.max(start.row, block.row + block.rows - 1) + down : (down ? block.row : start.row) + down, 0, rows - 1),
      clamp(right > 0 ? Math.max(start.column, block.column + block.columns - 1) + right : (right ? block.column : start.column) + right, 0, columns - 1),
    ) };
    // Past what the file hides.
    while (tops[next.row + 1] === tops[next.row] && next.row + down >= 0 && next.row + down < rows && down) next.row += down;
    while (lefts[next.column + 1] === lefts[next.column] && next.column + right >= 0 && next.column + right < columns && right) next.column += right;
    select(next.row, next.column, extend);
  };
  const lockOf = (row: number, column: number) => model.write ? model.locked?.(row, column) ?? null : model.readOnly ?? "";
  const begin = (draft?: string, from: Edit["from"] = "cell") => {
    const at = live.current.selection;
    if (!at || live.current.edit) return;
    const why = lockOf(at.row, at.column);
    if (why !== null) return setMessage(why || null);
    setSelection({ ...at, toRow: at.row, toColumn: at.column });
    setMessage(null);
    setEdit({ row: at.row, column: at.column, draft: draft ?? model.edit(at.row, at.column), from, revision: model.revision });
  };
  const write = (cells: GridWrite[]): boolean => {
    try {
      const { model } = live.current;
      if (cells.length > MAX_WRITES) throw new Error("That is too many cells to change at once.");
      for (const { row, column } of cells) {
        const why = model.locked?.(row, column);
        if (why) throw new Error(why);
      }
      model.write?.(cells);
      setMessage(null);
      return true;
    } catch (reason) {
      setMessage((reason as Error).message);
      return false;
    }
  };
  const commit = (): boolean => {
    const { edit, model } = live.current;
    if (!edit) return true;
    if (edit.revision !== model.revision) {
      setMessage("The file changed while you were editing. Copy your value, press Esc, then edit the cell again.");
      return false;
    }
    if (edit.draft !== model.edit(edit.row, edit.column) && !write([{ row: edit.row, column: edit.column, text: edit.draft }])) return false;
    setEdit(null);
    return true;
  };
  const cancel = () => { setEdit(null); setMessage(null); focusGrid(); };
  useImperativeHandle(gridRef, () => ({ commit, clearSelection: () => { setSelection(null); setEdit(null); setMessage(null); } }));

  const range = selection && {
    row: Math.min(selection.row, selection.toRow), column: Math.min(selection.column, selection.toColumn),
    toRow: Math.max(selection.row, selection.toRow), toColumn: Math.max(selection.column, selection.toColumn),
  };
  const single = !!selection && selection.row === selection.toRow && selection.column === selection.toColumn;
  const onEditKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    // Until an arrow or a click moves the caret inside it, a cell opened by typing is left with the arrows.
    const arrows: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const step: [number, number] | undefined = event.key === "Enter" && !event.shiftKey && !event.altKey ? [1, 0]
      : event.key === "Tab" ? [0, event.shiftKey ? -1 : 1]
      : live.current.edit?.from === "key" && !event.shiftKey ? arrows[event.key] : undefined;
    if (event.key === "Escape") cancel();
    else if (step) {
      if (commit()) { focusGrid(); move(...step); }
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const clearCells = () => {
    if (!range) return;
    if (!model.write) return setMessage(model.readOnly ?? null);
    const cells: GridWrite[] = [];
    for (let row = range.row; row <= Math.min(range.toRow, model.rows - 1); row++) {
      for (let column = range.column; column <= Math.min(range.toColumn, model.columns - 1); column++) {
        if (model.edit(row, column) !== "") cells.push({ row, column, text: "" });
      }
    }
    if (cells.length) write(cells);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    const command = event.metaKey || event.ctrlKey;
    const { key, shiftKey } = event;
    const step = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[key];
    const page = Math.max(1, Math.floor((view.height - headHeight) / px(26)) - 1);
    const at = shiftKey && selection ? { row: selection.toRow, column: selection.toColumn } : selection ?? { row: 0, column: 0 };
    if (command && !event.altKey) {
      const lower = key.toLowerCase();
      if (step) select(step[0] ? step[0] < 0 ? 0 : model.rows - 1 : at.row, step[1] ? step[1] < 0 ? 0 : model.columns - 1 : at.column, shiftKey);
      else if (lower === "a") setSelection({ row: 0, column: 0, toRow: model.rows - 1, toColumn: model.columns - 1 });
      else if (lower === "z") (shiftKey ? onRedo : onUndo)?.();
      else if (lower === "y" && !IS_MAC) onRedo?.();
      else if (key === "Home" || key === "End") select(key === "Home" ? 0 : model.rows - 1, key === "Home" ? 0 : model.columns - 1, shiftKey);
      else return;
    } else if (command || event.altKey) return;
    else if (step) move(step[0], step[1], shiftKey);
    else if (key === "PageDown" || key === "PageUp") select(at.row + (key === "PageDown" ? page : -page), at.column, shiftKey);
    else if (key === "Home" || key === "End") select(at.row, key === "Home" ? 0 : model.columns - 1, shiftKey);
    else if (key === "Tab") {
      // At either end of a row Tab leaves the grid, so the keyboard is never caught in it.
      if (!selection || (shiftKey ? selection.column === 0 : selection.column >= model.columns - 1)) return;
      move(0, shiftKey ? -1 : 1);
    } else if (key === "Enter" || key === "F2") {
      if (!selection) select(0, 0);
      else if (model.write) begin();
      else rootRef.current?.querySelector<HTMLElement>(".grid-value")?.focus();
    } else if (key === "Delete" || key === "Backspace") clearCells();
    else if (key === "Escape" && selection) setSelection(null);
    else if (key.length === 1 && selection) begin(key, "key");
    else return;
    event.preventDefault();
  };

  const onCopy = (event: React.ClipboardEvent, cut = false) => {
    if (!range || event.target !== scrollerRef.current) return;
    const cells: string[][] = [], shown: string[] = [];
    for (let row = range.row; row <= range.toRow; row++) {
      const line: string[] = [], plain: string[] = [];
      for (let column = range.column; column <= range.toColumn; column++) {
        const text = model.text(row, column);
        const full = model.edit(row, column);
        // A formula pastes as its result: its references would point elsewhere.
        line.push(full.startsWith("=") ? text : full);
        plain.push(/[\t\n\r"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
      }
      cells.push(line);
      shown.push(plain.join("\t"));
    }
    copied = { text: shown.join("\n"), cells };
    event.clipboardData.setData("text/plain", copied.text);
    event.preventDefault();
    if (cut) clearCells();
  };
  const onPaste = (event: React.ClipboardEvent) => {
    if (!range || !model.write || event.target !== scrollerRef.current) return;
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    if (!text) return;
    let block = copied?.text === text ? copied.cells : null;
    if (!block) {
      const parsed = parseCsv(text, "\t", MAX_WRITES, MAX_WRITES, false, true);
      // Text that only looks quoted is taken as it is.
      block = parsed.malformed ? text.replace(/\n$/, "").split("\n").map((line) => line.split("\t")) : parsed.rows;
    }
    const fill = block.length === 1 && block[0].length === 1;
    const height = fill ? range.toRow - range.row + 1 : block.length;
    const across = fill ? range.toColumn - range.column + 1 : Math.max(...block.map((line) => line.length));
    const cells: GridWrite[] = [];
    for (let row = 0; row < height && cells.length <= MAX_WRITES; row++) {
      const line = fill ? block[0] : block[row];
      for (let column = 0; column < (fill ? across : line.length); column++) cells.push({ row: range.row + row, column: range.column + column, text: line[fill ? 0 : column] });
    }
    if (write(cells)) setSelection({ row: range.row, column: range.column, toRow: range.row + height - 1, toColumn: range.column + across - 1 });
  };

  const hit = (target: EventTarget | null) => {
    const at = target instanceof Element ? target.closest<HTMLElement>("[data-at]")?.dataset.at?.split(":").map(Number) : undefined;
    return at && { row: at[0], column: at[1] };
  };
  const dragging = useRef(false);
  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    const at = hit(event.target);
    const axis = (event.target as Element).closest<HTMLElement>("[data-axis]")?.dataset;
    if (!at && !axis) return;
    // The browser would move focus and start selecting text.
    event.preventDefault();
    if (!commit()) return;
    focusGrid();
    if (at) {
      dragging.current = true;
      scrollerRef.current!.setPointerCapture(event.pointerId);
      return select(at.row, at.column, event.shiftKey);
    }
    const from = event.shiftKey && live.current.selection;
    const index = Number(axis!.index);
    if (axis!.axis === "row") setSelection({ row: from ? from.row : index, column: 0, toRow: index, toColumn: Math.max(0, model.columns - 1) });
    else if (axis!.axis === "column") setSelection({ row: 0, column: from ? from.column : index, toRow: Math.max(0, model.rows - 1), toColumn: index });
    else setSelection({ row: 0, column: 0, toRow: Math.max(0, model.rows - 1), toColumn: Math.max(0, model.columns - 1) });
    setMessage(null);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    if (!dragging.current) return;
    const box = scrollerRef.current!.getBoundingClientRect();
    const at = hit(document.elementFromPoint(clamp(event.clientX, box.left + gutterWidth + 2, box.left + view.width - 2), clamp(event.clientY, box.top + lettersHeight + 2, box.top + view.height - 2)));
    const now = live.current.selection;
    if (at && now && (at.row !== now.toRow || at.column !== now.toColumn)) select(at.row, at.column, true);
  };
  const onContextMenu = (event: MouseEvent) => {
    const target = (event.target as Element).closest<HTMLElement>("[data-axis]");
    const axis = target?.dataset.axis;
    if (!target || !menu || (axis !== "row" && axis !== "column")) return;
    event.preventDefault();
    if (!commit()) return;
    const index = Number(target.dataset.index);
    const whole = range && (axis === "row" ? range.column === 0 && range.toColumn >= model.columns - 1 && between(index, range.row, range.toRow)
      : range.row === 0 && range.toRow >= model.rows - 1 && between(index, range.column, range.toColumn));
    if (!whole) {
      setSelection(axis === "row" ? { row: index, column: 0, toRow: index, toColumn: Math.max(0, model.columns - 1) }
        : { row: 0, column: index, toRow: Math.max(0, model.rows - 1), toColumn: index });
    }
    const [from, to] = whole ? axis === "row" ? [range.row, range.toRow] : [range.column, range.toColumn] : [index, index];
    const items = menu(axis, from, to);
    if (!items.length) return;
    menuAnchor.current = target;
    setMenuAt({ axis, items });
  };

  const stats = useMemo(() => {
    if (!range || single) return null;
    let count = 0, numbers = 0, sum = 0;
    for (let row = range.row; row <= Math.min(range.toRow, model.rows - 1); row++) {
      for (let column = range.column; column <= Math.min(range.toColumn, model.columns - 1); column++) {
        if (model.text(row, column) !== "") count++;
        const value = model.number(row, column);
        if (value !== null) { numbers++; sum += value; }
      }
    }
    return { count, numbers, sum };
  }, [selection, model]);
  const show = (value: number, digits = 10) => Number(value.toPrecision(12)).toLocaleString(undefined, { maximumFractionDigits: digits });

  const row = (index: number, head: boolean) => {
    if (tops[index + 1] === tops[index]) return null;
    const selected = range && index >= range.row && index <= range.toRow;
    return (
      <GridRow key={index} row={index} model={model} columns={columns} covered={covered}
        top={tops[index] - (head ? 0 : tops[headRows])} height={tops[index + 1] - tops[index]} head={head} last={head && index === headRows - 1}
        lefts={lefts} from={firstColumn} to={lastColumn} headColumns={headColumns} gutter={gutterWidth} zoom={zoom} striped={stripes && index % 2 === 1}
        selectFrom={selected ? range.column : -1} selectTo={selected ? range.toColumn : -1}
        selectTop={!!range && index === range.row} selectBottom={!!range && index === range.toRow} active={selection?.row === index ? selection.column : -1} />
    );
  };
  /** A block that spans rows: a merged cell, or the editor over its cell. */
  const over = (block: GridRange, head: boolean, key: string, child: (style: CSSProperties) => ReactNode) => {
    const left = gutterWidth + lefts[block.column];
    const bottom = Math.min(block.row + block.rows, rows), right = Math.min(block.column + block.columns, columns);
    const size = { width: lefts[right] - lefts[block.column], height: tops[bottom] - tops[block.row] };
    const held = right <= headColumns;
    return (
      <div key={key} className="grid-over" style={{ top: tops[block.row] - (head ? 0 : tops[headRows]), width, height: size.height, zIndex: held ? 3 : 1 }}>
        {child({ ...size, marginLeft: left, ...(held ? { position: "sticky", left } : {}) })}
      </div>
    );
  };
  const overlays = (head: boolean) => (
    <>
      {model.merges.filter((block) => (block.row < headRows) === head && (head || (block.row < lastRow && block.row + block.rows > firstRow))
        && block.column + block.columns > (block.column < headColumns ? 0 : firstColumn) && block.column < lastColumn).map((block) => over(block, head, `${block.row}:${block.column}`, (style) => {
        const inside = !!range && block.row <= range.toRow && block.row + block.rows > range.row && block.column <= range.toColumn && block.column + block.columns > range.column;
        return <GridCell model={model} row={block.row} column={block.column} style={style} tint={inside && !single} ring={inside && single ? "2px" : undefined} merged />;
      }))}
      {edit && edit.from !== "bar" && (edit.row < headRows) === head && over(cellAt(edit.row, edit.column), head, "edit", (style) => (
        <textarea autoFocus className="grid-editor" aria-label="Edit selected cell" value={edit.draft} spellCheck={false}
          style={{ ...style, width: undefined, height: undefined, minWidth: Number(style.width) + 1, minHeight: Number(style.height) + 1 }}
          onFocus={(event) => { const end = event.currentTarget.value.length; event.currentTarget.setSelectionRange(end, end); }}
          onPointerDown={() => setEdit({ ...edit, from: "cell" })}
          onChange={(event) => setEdit({ ...edit, draft: event.target.value })} onKeyDown={onEditKey} />
      ))}
    </>
  );
  const at = selection ? cellAt(selection.row, selection.column) : null;
  const address = at ? `${csvColumnLabel(model.source(at.column))}${model.rowNumber(at.row)}` : "";
  const barLock = at ? lockOf(at.row, at.column) : "";

  return (
    <section ref={rootRef} className="grid-view" data-reader-background={background} aria-label={`${label[0].toUpperCase()}${label.slice(1)} viewer`} tabIndex={-1}
      style={{ "--grid-zoom": zoom } as CSSProperties}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && onSave) {
          event.preventDefault();
          event.stopPropagation();
          if (commit()) onSave();
          return;
        }
        find.onKeyDown(event);
      }}>
      <div className="grid-bar">
        <span className="grid-address" aria-label="Selected cell">{address}</span>
        <div className="grid-value-box">
          <textarea className="grid-value" aria-label="Cell value" rows={1} spellCheck={false} disabled={!at}
            readOnly={barLock !== null} value={edit?.draft ?? (at ? model.edit(at.row, at.column) : "")}
            onFocus={() => { if (barLock === null) begin(undefined, "bar"); }}
            onChange={(event) => { if (edit) setEdit({ ...edit, draft: event.target.value }); }}
            onBlur={() => {
              // Reading a value in the bar opens it for editing; leaving it as it was closes it.
              const now = live.current.edit;
              if (now?.from === "bar" && now.draft === model.edit(now.row, now.column)) setEdit(null);
            }}
            onKeyDown={(event) => { if (live.current.edit) onEditKey(event); else if (event.key === "Escape") { event.stopPropagation(); focusGrid(); } }} />
        </div>
        {tools}
      </div>
      {message && <div className="grid-notice" role="alert">{message}</div>}
      {panel}
      <div className="grid-host codara-find-host">
        <div ref={scrollerRef} className="grid-scroll" role="grid" tabIndex={0} aria-label={label} aria-rowcount={model.rows} aria-colcount={model.columns}
          aria-readonly={!model.write} aria-activedescendant={selection ? `cell-${selection.row}-${selection.column}` : undefined}
          onKeyDown={onKeyDown} onCopy={onCopy} onCut={(event) => onCopy(event, true)} onPaste={onPaste} onContextMenu={onContextMenu}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={() => { dragging.current = false; }} onPointerCancel={() => { dragging.current = false; }}
          onDoubleClick={(event) => { if (hit(event.target)) begin(); }}>
          <div className="grid-canvas" style={{ width, height }}>
            <div className="grid-head" style={{ width, height: headHeight }}>
              <div className="grid-letters" role="row" style={{ height: lettersHeight }}>
                {gutter && <div className="grid-gutter grid-corner" data-axis="all" data-index={0} style={{ width: gutterWidth }} />}
                {Array.from({ length: headColumns + Math.max(0, lastColumn - firstColumn) }, (_, i) => i < headColumns ? i : firstColumn + i - headColumns).map((column) => {
                  if (lefts[column + 1] === lefts[column]) return null;
                  const own = column < model.columns;
                  const name = own ? model.title(column) : "";
                  const sorted = own && sort?.column === model.source(column) ? sort.direction : 0;
                  const letter = csvColumnLabel(model.source(column));
                  return (
                    <div key={column} role="columnheader" data-axis="column" data-index={column} aria-sort={sorted ? sorted === 1 ? "ascending" : "descending" : "none"}
                      className={`grid-letter${range && between(column, range.column, range.toColumn) ? " is-selected" : ""}`}
                      style={{ width: lefts[column + 1] - lefts[column], left: gutterWidth + lefts[column], position: column < headColumns ? "sticky" : "absolute", zIndex: column < headColumns ? 2 : undefined }}>
                      {own || model.grows ? letter : ""}
                      {own && <button type="button" className={`grid-sort${sorted ? " is-active" : ""}`} tabIndex={-1} aria-label={`Sort by ${name || letter}`}
                        title="Sort the rows on screen. The file keeps its order." onPointerDown={(event) => event.stopPropagation()}
                        onClick={() => { if (commit()) onSort(model.source(column)); }}>{sorted === -1 ? "↓" : "↑"}</button>}
                      {own && <ColumnResize label={name || `column ${letter}`} width={model.width(column)} defaultWidth={model.fit(column)} zoom={zoom} onResize={(size) => onResize(model.source(column), size)} />}
                    </div>
                  );
                })}
              </div>
              <div className="grid-frozen" style={{ height: tops[headRows] }}>
                {Array.from({ length: headRows }, (_, index) => row(index, true))}
                {overlays(true)}
              </div>
            </div>
            <div className="grid-body">
              {Array.from({ length: Math.max(0, lastRow - firstRow) }, (_, i) => row(firstRow + i, false))}
              {overlays(false)}
            </div>
          </div>
        </div>
        {find.bar && <FindBar {...find.bar} />}
      </div>
      <footer className="grid-status">
        {status}
        <span className="grid-facts" role="status">{facts}</span>
        {stats && <span className="grid-stats" aria-label="Selection">
          {stats.numbers > 0 && <><span>Sum <strong>{show(stats.sum)}</strong></span><span>Average <strong>{show(stats.sum / stats.numbers, Math.abs(stats.sum / stats.numbers) < 1 ? 6 : 2)}</strong></span></>}
          <span>Count <strong>{stats.count.toLocaleString()}</strong></span>
        </span>}
      </footer>
      <AnchoredMenu anchorRef={menuAnchor} open={menuAt !== null} onClose={(reason) => { setMenuAt(null); if (reason === "escape") focusGrid(); }}
        className="spark-menu" role="menu" ariaLabel={menuAt?.axis === "row" ? "Row" : "Column"} placement="below" menuItems>
        {menuAt?.items.map((item) => (
          <button key={item.label} type="button" role="menuitem" className="spark-menu-item"
            onClick={() => {
              setMenuAt(null);
              focusGrid();
              try { item.run(); } catch (reason) { setMessage((reason as Error).message); }
            }}>{item.label}</button>
        ))}
      </AnchoredMenu>
    </section>
  );
}

const GridRow = memo(function GridRow({ row, model, columns, covered, top, height, head, last, lefts, from, to, headColumns, gutter, zoom, striped, selectFrom, selectTo, selectTop, selectBottom, active }: {
  row: number; model: GridModel; columns: number; covered: Map<string, GridRange>; top: number; height: number; head: boolean; last: boolean;
  lefts: Float64Array; from: number; to: number; headColumns: number; gutter: number; zoom: number; striped: boolean;
  selectFrom: number; selectTo: number; selectTop: boolean; selectBottom: boolean; active: number;
}) {
  const single = selectTop && selectBottom && selectFrom === selectTo;
  const cell = (column: number) => {
    if (covered.has(`${row}:${column}`)) return null;
    const held = column < headColumns;
    const width = lefts[column + 1] - lefts[column];
    if (!width) return null;
    const inside = column >= selectFrom && column <= selectTo;
    const edges = inside ? [selectTop, column === selectTo, selectBottom, column === selectFrom].map((edge) => edge ? "2px" : "0").join(" ") : undefined;
    // Text runs over the empty cells after it, as in any spreadsheet.
    const text = model.text(row, column);
    let run = 0;
    if (text.length * 5 * zoom > width) {
      const look = model.look(row, column);
      if (!look?.wrap && (look?.align ?? "left") === "left" && textWidth(text) * zoom + 18 * zoom > width) {
        let end = column + 1;
        const limit = held ? headColumns : columns;
        while (end < limit && end < column + 12 && model.text(row, end) === "" && !covered.has(`${row}:${end}`)) end++;
        if (end > column + 1) run = lefts[end] - lefts[column];
      }
    }
    return (
      <GridCell key={column} model={model} row={row} column={column} ring={edges} tint={inside && !single && column !== active} active={column === active} run={run} room={width / zoom - 17}
        style={{ width, height, left: gutter + lefts[column], position: held ? "sticky" : "absolute" }} />
    );
  };
  return (
    <div className={`grid-row${last ? " is-last-frozen" : ""}${striped ? " is-striped" : ""}`} role="row" data-index={row} aria-rowindex={row + 1} data-frozen-row={head ? "" : undefined}
      style={{ top, height, width: gutter + lefts[columns] }}>
      {gutter > 0 && <div className={`grid-gutter${selectFrom >= 0 ? " is-selected" : ""}`} role="rowheader" data-axis="row" data-index={row} style={{ width: gutter }}>{row < model.rows || model.grows ? model.rowNumber(row) : ""}</div>}
      {Array.from({ length: headColumns }, (_, column) => cell(column))}
      {Array.from({ length: Math.max(0, to - from) }, (_, i) => cell(from + i))}
    </div>
  );
});

function GridCell({ model, row, column, style, ring, tint = false, active = false, merged = false, run = 0, room = 0 }: {
  model: GridModel; row: number; column: number; style: CSSProperties; ring?: string; tint?: boolean; active?: boolean; merged?: boolean; run?: number; room?: number;
}) {
  const text = model.text(row, column);
  const look = model.look(row, column);
  let shown = text;
  if (room && text.length * 9 > room && model.number(row, column) !== null && textWidth(text) > room) {
    // A number cut short would read as another number.
    const whole = look?.general ? /^-?\d+(?=\.)/.exec(text)?.[0].length ?? 0 : 0;
    const places = Math.floor(room / textWidth("0")) - whole - 1;
    shown = whole && places >= 0 ? String(Number(Number(text).toFixed(Math.min(places, 20)))) : "#".repeat(Math.max(1, Math.floor(room / textWidth("#"))));
  }
  return (
    <div id={`cell-${row}-${column}`} role="gridcell" aria-selected={!!ring || tint} data-cell={model.id(row, column)} data-at={`${row}:${column}`}
      className={`grid-cell${look?.wrap ? " is-wrapped" : ""}${active || (merged && ring) ? " is-active" : ""}${tint ? " is-tinted" : ""}${merged ? " is-merged" : ""}`}
      title={(text.length > 12 || shown !== text) && !run ? text.slice(0, 2000) : undefined}
      style={{ ...look?.css, textAlign: look?.align, ...style }}>
      <span className="grid-text" style={run ? { width: run, position: "absolute", left: 0 } : undefined} data-run={run ? "" : undefined}>{shown}</span>
      {ring && <i className="grid-ring" style={{ borderWidth: ring }} />}
    </div>
  );
}
