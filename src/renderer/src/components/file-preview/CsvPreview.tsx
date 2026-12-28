import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { ReaderBackground } from "@shared/types";
import {
  changeCsvColumns, csvColumnLabel, CSV_COLUMN_LIMIT, CSV_ROW_LIMIT, deleteCsvRows, insertCsvRows,
  resolveCsv, writeCsvCells, type CsvDelimiter,
} from "./csv";
import { readNumber } from "./numberFormat";
import { initialFilter, isFiltering, nextSort, queryRows, type RowSort } from "./queryRows";
import SheetGrid, { fitWidth, wrappedHeight, type GridModel, type SheetGridHandle } from "./SheetGrid";
import TableQuery, { FilterButton } from "./TableQuery";
import { CSV_SEPARATORS, sheetFacts, type CsvViewHandle } from "../viewer-bar/dataMenus";
import { markdownTable } from "../viewer-bar/markdownCopy";
import { EditTools } from "../viewer-bar/EditTools";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";

interface ViewSettings {
  delimiter: CsvDelimiter;
  header: boolean;
  density: "compact" | "comfortable" | "spacious";
  wrap: boolean;
  stripes: boolean;
  rowNumbers: boolean;
  freeze: boolean;
  hidden: number[];
  widths: Record<number, number>;
}

const defaults: ViewSettings = {
  delimiter: "auto", header: true, density: "comfortable",
  wrap: false, stripes: false, rowNumbers: true, freeze: false, hidden: [], widths: {},
};
const STORAGE_KEY = "spark.csv.views.v2";
// The view before the grid: its colors, sizes and widths were made for other cells.
const OLD_STORAGE_KEY = "spark.csv.views.v1";
const HEIGHTS = { compact: 22, comfortable: 26, spacious: 34 };
const HEADER = { css: { fontWeight: 600, backgroundColor: "var(--grid-gutter)" } };
const HEADER_NUMBER = { ...HEADER, align: "right" as const };
const NUMBER = { align: "right" as const };
const WRAPPED = { wrap: true };

function readSettings(path: string): ViewSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")[path];
    const value = stored ?? JSON.parse(localStorage.getItem(OLD_STORAGE_KEY) ?? "{}")[path];
    if (!value || typeof value !== "object") return defaults;
    const result = { ...defaults };
    for (const key of ["header", "wrap", "rowNumbers", "freeze"] as const) {
      if (typeof value[key] === "boolean") result[key] = value[key];
    }
    if (CSV_SEPARATORS.some((option) => option.value === value.delimiter)) result.delimiter = value.delimiter;
    if (Array.isArray(value.hidden)) {
      result.hidden = [...new Set<number>(value.hidden.filter((index: unknown) =>
        typeof index === "number" && Number.isInteger(index) && index >= 0 && index < CSV_COLUMN_LIMIT))];
    }
    if (!stored) return result;
    if (typeof value.stripes === "boolean") result.stripes = value.stripes;
    if (["compact", "comfortable", "spacious"].includes(value.density)) result.density = value.density;
    if (value.widths && typeof value.widths === "object") {
      result.widths = {};
      for (const [key, width] of Object.entries(value.widths)) {
        if (/^\d+$/.test(key) && Number(key) < CSV_COLUMN_LIMIT && typeof width === "number" && width >= 40 && width <= 640) {
          result.widths[Number(key)] = width;
        }
      }
    }
    return result;
  } catch { return defaults; }
}

/** One undo step: the text between two offsets, before and after. */
interface Step { at: number; before: string; after: string }
function stepBetween(before: string, after: string): Step {
  let at = 0;
  const shortest = Math.min(before.length, after.length);
  while (at < shortest && before.charCodeAt(at) === after.charCodeAt(at)) at++;
  let end = 0;
  while (end < shortest - at && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
  return { at, before: before.slice(at, before.length - end), after: after.slice(at, after.length - end) };
}

export default function CsvPreview({ path, text, onChange, dirty, onSave, autosaved = false, background = "theme" }: {
  background?: ReaderBackground;
  path: string;
  text: string;
  onChange: (text: string) => void;
  dirty: boolean;
  onSave: () => Promise<unknown>;
  /** The tab saves its text by itself: no Save on the bar. */
  autosaved?: boolean;
}) {
  const [settings, setSettings] = useState(() => readSettings(path));
  const [filtering, setFiltering] = useState(false);
  const [filter, setFilter] = useState(initialFilter);
  const deferredFilter = useDeferredValue(filter);
  const searching = isFiltering(deferredFilter);
  const [sort, setSort] = useState<RowSort>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const gridRef = useRef<SheetGridHandle>(null);
  const { hidden, widths, header } = settings;

  // Text this view did not write (Source, a reload) starts a new history.
  const sync = useRef({ text, revision: 0, undo: [] as Step[], redo: [] as Step[] });
  if (sync.current.text !== text) sync.current = { text, revision: sync.current.revision + 1, undo: [], redo: [] };
  const { revision } = sync.current;
  const change = useCallback((next: string) => {
    const now = sync.current;
    if (next === now.text) return;
    now.undo = [...now.undo.slice(-199), stepBetween(now.text, next)];
    now.redo = [];
    now.text = next;
    onChange(next);
  }, [onChange]);
  const travel = (from: "undo" | "redo", to: "undo" | "redo") => {
    const now = sync.current;
    const step = now[from].pop();
    if (!step) return;
    now[to].push(step);
    const [out, back] = from === "undo" ? [step.after, step.before] : [step.before, step.after];
    now.text = now.text.slice(0, step.at) + back + now.text.slice(step.at + out.length);
    onChange(now.text);
  };

  const parsed = useMemo(() => resolveCsv(text, path, settings.delimiter), [text, path, settings.delimiter]);
  const columnCount = Math.min(parsed.sourceColumns, CSV_COLUMN_LIMIT);
  const headed = header && parsed.rows.length > 0;
  const first = headed ? 1 : 0;
  const records = Math.min(parsed.rows.length, CSV_ROW_LIMIT + first);
  const truncated = parsed.truncated || parsed.sourceRows > CSV_ROW_LIMIT + first;
  const columns = useMemo(() => Array.from({ length: columnCount }, (_, index) => ({
    index,
    name: (headed && parsed.rows[0][index]) || `Column ${csvColumnLabel(index)}`,
  })), [headed && parsed.rows[0].join("\n"), columnCount]);
  const comma = parsed.delimiter === ";";
  const number = (value: string) => readNumber(value, comma)?.value ?? null;

  // Not worked out again by an edit, so a changed row stays where it is
  // until the sort or the filter is used again.
  const order = useMemo(() => {
    const data = Array.from({ length: Math.max(0, records - first) }, (_, index) => index + first);
    const cell = (record: number, column: number) => parsed.rows[record][column] ?? "";
    const plain = (record: number, column: number) => String(number(cell(record, column)) ?? cell(record, column));
    const matches = queryRows(data, /[<>≤≥]/.test(deferredFilter.condition) ? plain : cell, deferredFilter, null, columnCount);
    return [...(headed ? [0] : []), ...queryRows(matches, plain, initialFilter, sort)];
  }, [records, first, deferredFilter, sort, revision, parsed.delimiter]);
  const arranged = searching || sort !== null;
  const shown = useMemo(() => columns.map((column) => column.index).filter((index) => !hidden.includes(index)), [columns, hidden]);

  // Widths and sides come from a sample, and hold while cells change.
  const fits = useMemo(() => Array.from({ length: columnCount }, (_, column) => {
    const sample = parsed.rows.slice(first, first + 120).map((row) => row[column] ?? "");
    const filled = sample.filter((value) => value.trim());
    return {
      width: fitWidth([...sample, ...(headed ? [`${parsed.rows[0][column] ?? ""}mm`] : [])]),
      number: filled.length > 0 && filled.every((value) => number(value) !== null),
    };
  }), [columnCount, first, revision, parsed.delimiter]);
  const heights = useMemo(() => settings.wrap ? new Map(order.map((record) => [record, Math.max(HEIGHTS[settings.density],
    ...shown.map((column) => {
      const value = parsed.rows[record]?.[column] ?? "";
      return value.length < 6 ? 0 : wrappedHeight(value, widths[column] ?? fits[column]?.width ?? 88, HEIGHTS[settings.density]);
    }))])) : null, [settings.wrap, settings.density, parsed, order, shown, widths, fits]);

  const model = useMemo<GridModel>(() => {
    const recordAt = (row: number) => order[row] ?? parsed.rows.length + row - order.length;
    const sourceOf = (column: number) => shown[column] ?? columnCount + column - shown.length;
    const text = (row: number, column: number) => row < order.length ? parsed.rows[order[row]]?.[sourceOf(column)] ?? "" : "";
    return {
      rows: order.length,
      columns: shown.length,
      headRows: headed ? 1 : 0,
      headColumns: settings.freeze ? 1 : 0,
      grows: !parsed.malformed && !truncated && !arranged,
      text,
      edit: text,
      number: (row, column) => headed && row === 0 ? null : number(text(row, column)),
      look: (row, column) => {
        if (headed && row === 0) return fits[sourceOf(column)]?.number ? HEADER_NUMBER : HEADER;
        return number(text(row, column)) !== null ? NUMBER : settings.wrap ? WRAPPED : undefined;
      },
      source: sourceOf,
      rowNumber: (row) => recordAt(row) + 1,
      // From the first row under the header, which itself is -1.
      id: (row, column) => `${recordAt(row) - first}:${sourceOf(column)}`,
      title: (column) => columns[sourceOf(column)]?.name ?? "",
      width: (column) => widths[sourceOf(column)] ?? fits[sourceOf(column)]?.width ?? 88,
      fit: (column) => fits[sourceOf(column)]?.width ?? 88,
      height: (row) => heights?.get(order[row]) ?? HEIGHTS[settings.density],
      merges: [],
      readOnly: "Some quotes in this file do not match up. Fix them in Source to edit here.",
      write: parsed.malformed ? undefined : (cells) => change(writeCsvCells(sync.current.text, parsed,
        cells.map(({ row, column, text }) => ({ row: recordAt(row), column: sourceOf(column), value: text })))),
      revision,
    };
  }, [parsed, order, shown, columns, headed, settings.freeze, settings.wrap, settings.density, widths, fits, heights, truncated, arranged, change, revision]);

  const schema = `${settings.delimiter}:${parsed.delimiter}:${header}:${columnCount}`;
  const schemaRef = useRef(schema);
  useEffect(() => {
    if (schemaRef.current === schema) return;
    schemaRef.current = schema;
    setFilter(initialFilter);
    setSort(null);
    setSettings((current) => ({ ...current, hidden: [], widths: {} }));
  }, [schema]);
  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
      const entries = Object.entries(stored && typeof stored === "object" ? stored : {}).filter(([key]) => key !== path).slice(-29);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries([...entries, [path, settings]])));
    } catch { /* Storage may be unavailable in a restricted renderer. */ }
  }, [settings, path]);
  useEffect(() => {
    // A source edit can remove every column that was visible when last saved.
    if (columnCount && !shown.length) setSettings((current) => ({ ...current, hidden: [] }));
  }, [columnCount, shown]);

  // The table's rows: the file's own count, unless a filter narrows it to
  // what the preview holds (a file past CSV_ROW_LIMIT is loaded only in part).
  const matches = order.length - first;
  const sourceRows = Math.max(0, parsed.sourceRows - first);
  const tableRows = searching ? matches : sourceRows;
  // Read when the copy runs, so the menu's handle does not change at each render.
  const shownTable = useRef({ parsed, order, shown, columns, first, tableRows });
  shownTable.current = { parsed, order, shown, columns, first, tableRows };
  const csvView = useMemo<CsvViewHandle>(() => {
    const update = (patch: Partial<ViewSettings>) => setSettings((current) => ({ ...current, ...patch }));
    return {
      wrap: settings.wrap,
      rowNumbers: settings.rowNumbers,
      stripes: settings.stripes,
      freeze: settings.freeze,
      header: settings.header,
      density: settings.density,
      delimiter: settings.delimiter,
      detected: parsed.delimiter,
      columns: columns.map((column) => ({ ...column, letter: csvColumnLabel(column.index), shown: !settings.hidden.includes(column.index) })),
      editing,
      shownRows: tableRows,
      markdown: () => {
        const now = shownTable.current;
        return markdownTable(
          now.shown.map((index) => now.columns[index].name),
          now.order.slice(now.first).map((record) => now.shown.map((index) => now.parsed.rows[record][index] ?? "")),
          undefined,
          now.tableRows,
        );
      },
      toggle: (flag) => setSettings((current) => ({ ...current, [flag]: !current[flag] })),
      setDensity: (density) => update({ density }),
      setDelimiter: (delimiter) => update({ delimiter }),
      fitColumns: () => update({ widths: {} }),
      toggleColumn: (index) =>
        setSettings((current) => {
          if (current.hidden.includes(index)) return { ...current, hidden: current.hidden.filter((other) => other !== index) };
          // One column always shows.
          if (columns.every((column) => column.index === index || current.hidden.includes(column.index))) return current;
          return { ...current, hidden: [...current.hidden, index] };
        }),
      showAllColumns: () => update({ hidden: [] }),
      reset: () => {
        setSettings(defaults);
        setFilter(initialFilter);
        setSort(null);
      },
    };
  }, [settings, parsed.delimiter, columns, editing, tableRows]);
  usePublishViewerControl("csv", csvView);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    try { await onSave(); }
    catch (reason) { setSaveError(`Could not save: ${(reason as Error).message}`); }
    finally { setSaving(false); }
  };
  const latest = useRef({ save, travel });
  latest.current = { save, travel };
  // The cell being typed in is applied first.
  const settled = (run: () => void) => () => { if (gridRef.current?.commit() !== false) run(); };
  const unsaved = dirty && !autosaved || saveError !== null;
  const { undo, redo } = sync.current;
  usePublishViewerControl("control", useMemo(() => <EditTools
    save={unsaved ? settled(() => void latest.current.save()) : undefined}
    undo={undo.length ? settled(() => latest.current.travel("undo", "redo")) : null}
    redo={redo.length ? settled(() => latest.current.travel("redo", "undo")) : null}>
    <FilterButton open={filtering} active={searching} onToggle={() => setFiltering((now) => !now)} />
  </EditTools>, [unsaved, undo.length > 0, redo.length > 0, filtering, searching]));

  const menu = (axis: "row" | "column", from: number, to: number) => {
    const { malformed } = parsed;
    const count = to - from + 1;
    if (axis === "row") {
      const rows = order.slice(from, to + 1);
      if (malformed) return [];
      const insert = (at: number) => () => change(insertCsvRows(text, parsed, at, count));
      const many = count === 1 ? "row" : `${count} rows`;
      return [
        // In a sorted or filtered table "above" is not where the row would land in the file.
        ...(arranged || !rows.length ? [] : [
          { label: `Insert ${many} above`, run: insert(rows[0]) },
          { label: `Insert ${many} below`, run: insert(rows[rows.length - 1] + 1) },
        ]),
        ...(rows.length ? [{ label: `Delete ${rows.length === 1 ? "row" : `${rows.length.toLocaleString()} rows`}`, run: () => { change(deleteCsvRows(text, parsed, rows)); gridRef.current?.clearSelection(); } }] : []),
      ];
    }
    const picked = shown.slice(from, to + 1);
    if (!picked.length) return [];
    const many = picked.length === 1 ? "column" : `${picked.length} columns`;
    const all = picked.length === shown.length;
    return [
      ...(malformed || columnCount + picked.length > CSV_COLUMN_LIMIT ? [] : [
        { label: `Insert ${many} left`, run: () => change(changeCsvColumns(text, parsed, { column: picked[0], insert: picked.length })) },
        { label: `Insert ${many} right`, run: () => change(changeCsvColumns(text, parsed, { column: picked[picked.length - 1] + 1, insert: picked.length })) },
      ]),
      ...(malformed || all ? [] : [{ label: `Delete ${many}`, run: () => { change(changeCsvColumns(text, parsed, { remove: picked })); gridRef.current?.clearSelection(); } }]),
      ...(all ? [] : [{ label: `Hide ${many}`, run: () => { setSettings((current) => ({ ...current, hidden: [...current.hidden, ...picked] })); gridRef.current?.clearSelection(); } }]),
      ...(hidden.length ? [{ label: "Show all columns", run: () => setSettings((current) => ({ ...current, hidden: [] })) }] : []),
    ];
  };
  const values = useCallback((column: number) => order.slice(first).map((record) => parsed.rows[record]?.[column] ?? ""), [order, first, parsed]);
  const uneven = useMemo(() => !parsed.malformed && parsed.rows.some((row) => row.length !== parsed.rows[0].length), [parsed]);

  return (
    <SheetGrid gridRef={gridRef} model={model} background={background} label="table" gutter={settings.rowNumbers} stripes={settings.stripes}
      sort={sort} onSort={(column) => setSort(nextSort(sort, column))}
      onResize={(column, width) => setSettings((current) => ({ ...current, widths: { ...current.widths, [column]: width } }))}
      onUndo={() => travel("undo", "redo")} onRedo={() => travel("redo", "undo")} onSave={() => void save()} menu={menu} onEditing={setEditing}
      facts={[
        searching ? `${matches.toLocaleString()} of ${sheetFacts(sourceRows, parsed.sourceColumns)}` : sheetFacts(sourceRows, parsed.sourceColumns),
        hidden.length > 0 && `${hidden.length} hidden`, sort && "sorted here only", uneven && "rows of uneven length",
      ].filter(Boolean).join(" · ")}
      panel={<>
        {filtering && columnCount > 0 && <TableQuery key={schema} columns={columns.map((column) => column.name)} filter={filter}
          onChange={setFilter} total={records - first} matches={matches} values={values} />}
        {saveError && <div className="viewer-strip" role="alert">{saveError}</div>}
        {(parsed.malformed || truncated) && <div className="viewer-strip" role="status">
          {parsed.malformed ? "Some quotes in this file do not match up, so values may look out of place. Fix them in Source to edit here. " : ""}
          {truncated ? `Showing the first ${CSV_ROW_LIMIT.toLocaleString()} rows and ${CSV_COLUMN_LIMIT} columns. Sorting, filters and sums cover only these.` : ""}
        </div>}
      </>} />
  );
}
