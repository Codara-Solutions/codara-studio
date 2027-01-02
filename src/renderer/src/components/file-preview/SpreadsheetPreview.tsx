import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SqlitePreview } from "@shared/preview-kind";
import { csvColumnLabel } from "./csv";
import { initialFilter, isFiltering, nextSort, queryRows, type RowSort } from "./queryRows";
import SheetGrid, { fitWidth, wrappedHeight, type GridCellLook, type GridModel, type SheetGridHandle } from "./SheetGrid";
import TableQuery, { FilterButton } from "./TableQuery";
import {
  cellText, editText, MAX_COLUMNS, MAX_ROWS, openWorkbook, typedValue,
  type CellEdit, type CellLook, type Sheet, type SheetCell, type SheetEdits, type Workbook,
} from "./xlsx";
import { DiskConflict, EditTools } from "../viewer-bar/EditTools";
import { usePublishViewerControl } from "../viewer-bar/viewerControls";
import { SheetBar, sheetFacts, type SheetTableHandle } from "../viewer-bar/dataMenus";
import { useFileTabBar } from "../viewer-bar/fileTabBar";
import { markdownTable } from "../viewer-bar/markdownCopy";
import { useViewerMemory } from "../viewerMemory";

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const ROW_HEIGHT = 26;
const PLAIN: CellLook = { css: {}, code: "General", wrap: false };
const NAMES: GridCellLook = { css: { fontWeight: 600, backgroundColor: "var(--grid-gutter)" } };

interface Opened { book: Workbook | null; sheets: string[]; sheet: Sheet; database: SqlitePreview | null }
/** One undo step: each changed cell of a sheet, before and after. */
interface Step { sheet: number; cells: [string, CellEdit | undefined, CellEdit | undefined][] }

/**
 * Workbooks left with unsaved edits, by path. A workspace switch or a closed
 * tab unmounts the viewer; its edits are there when the file shows again.
 */
const drafts = new Map<string, {
  opened: Opened; active: number; edits: Map<number, SheetEdits>;
  history: { steps: Step[]; at: number; saved: number }; mtime: number; formulas: boolean;
}>();

function databaseSheet(database: SqlitePreview): Sheet {
  return {
    rows: database.rows.map((row) => row.map((value): SheetCell | undefined =>
      value === null || value === undefined ? undefined : { value: typeof value === "bigint" ? String(value) : value as SheetCell["value"], style: 0 })),
    rowCount: database.rows.length, columnCount: database.rows[0].length, truncated: false,
    widths: new Map(), heights: new Map(), merges: [], frozenRows: 1, frozenColumns: 0,
    readOnly: "Databases are read-only here.", locked: () => null, drawings: false,
  };
}

// A workbook opens, changes and saves on its own bytes: edits stay in memory
// until the person saves, and saving patches only the cells they changed.
export default function SpreadsheetPreview({ path, mtimeMs, sqlite = false, onDirtyChange, onSaved }: {
  path: string;
  mtimeMs: number;
  sqlite?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (path: string) => void;
}) {
  const background = useFileTabBar()?.background.value ?? "theme";
  const memory = useViewerMemory();
  const [draft] = useState(() => drafts.get(path));
  const [opened, setOpened] = useState<Opened | null>(draft?.opened ?? null);
  const [active, setActive] = useState(draft?.active ?? 0);
  const [pickedTable, setPickedTable] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [loads, setLoads] = useState(0);
  const [filtering, setFiltering] = useState(false);
  const [filter, setFilter] = useState(initialFilter);
  const [sort, setSort] = useState<RowSort>(null);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [freezeChoice, setFreezeChoice] = useState(() => memory?.read()?.freezeTopRow);
  const [edits, setEdits] = useState<Map<number, SheetEdits>>(draft?.edits ?? new Map());
  const [history, setHistory] = useState(draft?.history ?? { steps: [] as Step[], at: 0, saved: 0 });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<"modified" | "deleted" | null>(null);
  const [formulas, setFormulas] = useState(draft?.formulas ?? false);
  const [told, setTold] = useState(false);
  const gridRef = useRef<SheetGridHandle>(null);
  const loadedMtime = useRef<number | null>(draft?.mtime ?? null);
  const dirty = history.at !== history.saved;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const callbacks = useRef({ onDirtyChange, onSaved });
  callbacks.current = { onDirtyChange, onSaved };
  useEffect(() => { callbacks.current.onDirtyChange?.(dirty); }, [dirty]);

  const leaving = useRef<() => void>(() => undefined);
  leaving.current = () => {
    if (dirty && opened && loadedMtime.current !== null) drafts.set(path, { opened, active, edits, history, mtime: loadedMtime.current, formulas });
    else drafts.delete(path);
  };
  useEffect(() => () => leaving.current(), []);

  const reload = () => {
    loadedMtime.current = null;
    setConflict(null);
    setLoads((count) => count + 1);
  };

  useEffect(() => {
    // Our own save also moves the file's time.
    if (!sqlite && loadedMtime.current === mtimeMs) return;
    // Not known yet, right after a mount.
    if (!mtimeMs && loadedMtime.current !== null) return;
    // Only the person's own Reload clears the loaded time, to drop their edits.
    const discard = loadedMtime.current === null;
    const keepEdits = () => {
      if (discard || !dirtyRef.current) return false;
      setConflict("modified");
      return true;
    };
    if (keepEdits()) return;
    let cancelled = false;
    void (async () => {
      try {
        let next: Opened;
        if (sqlite) {
          const database = await window.spark.fs.sqlitePreview(path, pickedTable);
          next = { book: null, sheets: database.tables, sheet: databaseSheet(database), database };
          if (!cancelled) setActive(database.active);
        } else {
          const stat = await window.spark.fs.statFile(path);
          if (stat.size > MAX_FILE_BYTES) throw new Error("This workbook is larger than 64 MB. Open it in Excel.");
          const book = await openWorkbook(await window.spark.fs.readFileBytes(path));
          const index = Math.min(active, book.sheets.length - 1);
          next = { book, sheets: book.sheets, sheet: await book.load(index), database: null };
          const calculated = await book.hasFormulas();
          // An edit made while the file was read again stays.
          if (cancelled || keepEdits()) return;
          loadedMtime.current = stat.mtimeMs;
          setActive(index);
          setFormulas(calculated);
        }
        if (cancelled) return;
        setOpened(next);
        setNotice(null);
        setEdits(new Map());
        setHistory({ steps: [], at: 0, saved: 0 });
        setFilter(initialFilter);
        setSort(null);
        setError(null);
      } catch (reason) {
        if (cancelled || keepEdits()) return;
        setOpened(null);
        setHistory({ steps: [], at: 0, saved: 0 });
        setError((reason as Error)?.message ?? String(reason));
      }
    })();
    return () => { cancelled = true; };
  }, [path, mtimeMs, sqlite, pickedTable, loads]);

  const pick = async (index: number) => {
    if (!opened || index === active || gridRef.current?.commit() === false) return;
    if (opened.database) return setPickedTable(opened.sheets[index]);
    try {
      const sheet = await opened.book!.load(index);
      gridRef.current?.clearSelection();
      setOpened({ ...opened, sheet });
      setActive(index);
      setFilter(initialFilter);
      setSort(null);
      setNotice(null);
    } catch (reason) { setNotice((reason as Error).message); }
  };

  const sheet = opened?.sheet ?? null;
  const ready = sheet !== null && error === null;
  const book = opened?.book ?? null;
  const own = edits.get(active);
  const cellAt = useCallback((row: number, column: number): SheetCell | undefined =>
    own?.get(`${row}:${column}`) ?? sheet?.rows[row]?.[column], [sheet, own]);
  const look = book?.look ?? (() => PLAIN);
  const date1904 = book?.date1904 ?? false;
  const textAt = (row: number, column: number) => cellText(cellAt(row, column), look, date1904);
  const extent = useMemo(() => {
    let rows = Math.min(sheet?.rowCount ?? 0, MAX_ROWS), columns = Math.min(sheet?.columnCount ?? 0, MAX_COLUMNS);
    for (const [key, edit] of own ?? []) {
      if (edit.value === null) continue;
      const [row, column] = key.split(":").map(Number);
      rows = Math.max(rows, row + 1);
      columns = Math.max(columns, column + 1);
    }
    return { rows, columns };
  }, [sheet, own]);
  const frozen = freezeChoice === undefined || sqlite ? sheet?.frozenRows ?? 0 : freezeChoice ? Math.max(1, sheet?.frozenRows ?? 0) : 0;
  // Row one names the columns, as it does in Copy as Markdown, and stays on top of a sort.
  const heading = Math.min(extent.rows, Math.max(1, frozen));
  const searching = isFiltering(filter);
  const arranged = searching || sort !== null;
  const order = useMemo(() => {
    const all = Array.from({ length: extent.rows }, (_, row) => row);
    if (!arranged) return all;
    const plain = (row: number, column: number) => {
      const value = cellAt(row, column)?.value;
      return typeof value === "number" ? String(value) : textAt(row, column);
    };
    const matches = queryRows(all.slice(heading), /[<>≤≥]/.test(filter.condition) ? plain : textAt, filter, null, extent.columns);
    return [...all.slice(0, heading), ...queryRows(matches, plain, initialFilter, sort)];
  }, [sheet, extent.rows, extent.columns, heading, filter, sort]);

  const fits = useMemo(() => Array.from({ length: extent.columns }, (_, column) =>
    fitWidth(Array.from({ length: Math.min(extent.rows, 120) }, (_, row) => textAt(row, column) + (sqlite && row === 0 ? "mm" : "")))), [sheet, extent.columns]);
  const looks = useMemo(() => new Map<number, GridCellLook>(), [book]);

  const model = useMemo<GridModel | null>(() => {
    if (!sheet) return null;
    const rowAt = (row: number) => order[row] ?? extent.rows + row - order.length;
    const width = (column: number) => widths[`${active}:${column}`] ?? sheet.widths.get(column) ?? sheet.defaultWidth ?? (sheet.widths.size ? 72 : fits[column] ?? 88);
    const covered = (row: number, column: number) => sheet.merges.some((range) => row >= range.row && row < range.row + range.rows
      && column >= range.column && column < range.column + range.columns && (row !== range.row || column !== range.column));
    const heights = new Map<number, number>();
    const cellLook = (row: number, column: number): GridCellLook | undefined => {
      if (sqlite && row === 0) return NAMES;
      const cell = cellAt(rowAt(row), column);
      if (!cell) return undefined;
      const kind = typeof cell.value === "number" ? 0 : typeof cell.value === "boolean" || ("error" in cell && cell.error) ? 1 : 2;
      const key = cell.style * 3 + kind;
      let known = looks.get(key);
      if (!known) {
        const style = look(cell.style);
        looks.set(key, known = { css: style.css, align: style.align ?? (["right", "center", undefined] as const)[kind], wrap: style.wrap, general: kind === 0 && style.code === "General" });
      }
      return known;
    };
    return {
      rows: order.length,
      columns: extent.columns,
      headRows: frozen,
      headColumns: sheet.frozenColumns,
      grows: !sheet.readOnly && !sheet.truncated && !arranged,
      text: (row, column) => textAt(rowAt(row), column),
      edit: (row, column) => editText(cellAt(rowAt(row), column), look, date1904),
      number: (row, column) => {
        const value = cellAt(rowAt(row), column)?.value;
        return typeof value === "number" ? value : null;
      },
      look: cellLook,
      source: (column) => column,
      rowNumber: (row) => sqlite ? rowAt(row) || "" : rowAt(row) + 1,
      id: (row, column) => `${rowAt(row)}:${column}`,
      title: (column) => textAt(0, column) || `Column ${csvColumnLabel(column)}`,
      width,
      fit: (column) => fits[column] ?? 88,
      height: (row) => {
        const source = rowAt(row);
        // A filter shows every match, hidden rows too.
        const set = sheet.heights.get(source);
        if (set !== undefined && (set || !arranged)) return set;
        let height = heights.get(source);
        if (height === undefined) {
          height = ROW_HEIGHT;
          for (let column = 0; column < (sheet.rows[source]?.length ?? 0); column++) {
            const cell = cellAt(source, column);
            if (cell && typeof cell.value === "string" && cell.value.length > 6 && look(cell.style).wrap) height = wrappedHeight(cell.value, width(column), height);
          }
          heights.set(source, height);
        }
        return height;
      },
      merges: arranged ? [] : sheet.merges,
      readOnly: sheet.readOnly ?? undefined,
      locked: (row, column) => sheet.locked(rowAt(row), column)
        ?? (column >= MAX_COLUMNS ? `Only the first ${MAX_COLUMNS} columns can be edited here.` : covered(rowAt(row), column) ? "This cell is part of a merged cell." : null),
      write: sheet.readOnly ? undefined : (cells) => {
        const step: Step = { sheet: active, cells: [] };
        const next = new Map(own);
        for (const { row, column, text } of cells) {
          const at = rowAt(row);
          const key = `${at}:${column}`;
          const original = sheet.rows[at]?.[column];
          const above = [cellAt(at - 1, column)?.style, cellAt(at - 2, column)?.style];
          // A new cell under two alike goes on in their format, as in Excel.
          const style = cellAt(at, column)?.style ?? (above[0] !== undefined && above[0] === above[1] ? above[0] : 0);
          const value = typedValue(text, look(style).code, date1904);
          const same = original ? original.formula === undefined && original.value === value : value === null;
          const before = next.get(key);
          if (same) next.delete(key); else next.set(key, { value, style });
          step.cells.push([key, before, next.get(key)]);
        }
        if (step.cells.every(([, before, after]) => before === after)) return;
        setEdits((all) => new Map(all).set(active, next));
        setHistory(({ steps, at, saved }) => ({ steps: [...steps.slice(0, at), step], at: at + 1, saved: saved > at ? -1 : saved }));
      },
      revision: opened,
    };
  }, [sheet, order, extent, own, widths, fits, frozen, arranged, active]);

  const travel = (back: boolean) => {
    const step = history.steps[back ? history.at - 1 : history.at];
    if (!step) return;
    if (step.sheet !== active) void pick(step.sheet);
    setEdits((all) => {
      const next = new Map(all.get(step.sheet));
      for (const [key, before, after] of back ? [...step.cells].reverse() : step.cells) {
        const edit = back ? before : after;
        if (edit) next.set(key, edit); else next.delete(key);
      }
      return new Map(all).set(step.sheet, next);
    });
    setHistory({ ...history, at: history.at + (back ? -1 : 1) });
  };

  const latest = useRef({ edits, history, saving, travel });
  latest.current = { edits, history, saving, travel };
  const save = async (force = false) => {
    // The cell being typed in was applied just now; its state lands first.
    await new Promise((resolve) => setTimeout(resolve));
    const { edits, history, saving } = latest.current;
    if (!book || saving || (history.at === history.saved && !force)) return;
    // Read once: a reload while the workbook is packed clears or moves it, and
    // the write could then not notice a newer file.
    const expected = loadedMtime.current;
    if (!force && expected === null) {
      setNotice("Not saved: the file is being reloaded without your edits.");
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const bytes = await book.save(edits);
      const result = await window.spark.fs.writeBytes(path, bytes, force ? undefined : { expectedMtimeMs: expected ?? undefined });
      if (result.kind === "conflict") {
        setConflict(result.reason);
        return;
      }
      loadedMtime.current = result.mtimeMs;
      setConflict(null);
      setHistory((now) => ({ ...now, saved: now.steps[history.at - 1] === history.steps[history.at - 1] ? history.at : -1 }));
      callbacks.current.onSaved?.(path);
    } catch (reason) {
      setNotice(`Could not save: ${(reason as Error).message}`);
    } finally { setSaving(false); }
  };

  // The cell being typed in is applied first, and its state lands before the step.
  const settled = (run: () => void) => () => { if (gridRef.current?.commit() !== false) setTimeout(run); };
  const saveRef = useRef(save);
  saveRef.current = save;
  const [canUndo, canRedo] = [history.at > 0, history.at < history.steps.length];
  usePublishViewerControl("control", useMemo(() => ready ? <EditTools
    save={dirty ? settled(() => void saveRef.current()) : undefined}
    undo={sqlite ? undefined : canUndo ? settled(() => latest.current.travel(true)) : null}
    redo={sqlite ? undefined : canRedo ? settled(() => latest.current.travel(false)) : null}>
    <FilterButton open={filtering} active={searching} onToggle={() => setFiltering((now) => !now)} />
  </EditTools> : undefined, [ready, dirty, sqlite, canUndo, canRedo, filtering, searching]));

  const shown = useRef({ order, extent, textAt });
  shown.current = { order, extent, textAt };
  const facts = sheet ? sheetFacts(sheet.truncated ? sheet.rowCount : extent.rows - (sqlite ? 1 : 0), Math.max(extent.columns, sheet.columnCount)) : "";
  const tableRows = searching ? order.length - 1 : Math.max(sheet?.rowCount ?? 0, extent.rows) - 1;
  const table = useMemo<SheetTableHandle | null>(() => sheet && extent.rows > 0 ? {
    freezeTopRow: frozen > 0,
    toggleFreezeTopRow: () => {
      setFreezeChoice(!(frozen > 0));
      memory?.save({ freezeTopRow: !(frozen > 0) });
    },
    rows: tableRows,
    markdown: () => {
      const { order, extent, textAt } = shown.current;
      const cells = (row: number) => Array.from({ length: extent.columns }, (_, column) => textAt(row, column));
      // The first row is the header; a blank one is named by its column letter.
      return markdownTable(cells(order[0]).map((name, column) => name.trim() || csvColumnLabel(column)), order.slice(1).map(cells), undefined, tableRows);
    },
  } : null, [sheet, extent.rows > 0, frozen, tableRows, memory]);
  const values = useCallback((column: number) => order.slice(heading).map((row) => {
    const value = cellAt(row, column)?.value;
    return typeof value === "number" ? String(value) : textAt(row, column);
  }), [order, heading, cellAt]);

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0, minHeight: 0 }}>
      <SheetBar table={table} />
      {error ? (
        <div className="grid-message" role="alert">
          <strong>{sqlite ? "This database could not be opened" : "This workbook could not be opened"}</strong>
          <span>{error}</span>
          {pickedTable !== undefined && <button type="button" className="spark-btn" onClick={() => setPickedTable(undefined)}>Return to first table</button>}
        </div>
      ) : !model || !sheet || !opened ? <div className="grid-message">Reading cells…</div> : (
        <SheetGrid gridRef={gridRef} model={model} place={`${loads}:${active}`} background={background} label="spreadsheet"
          sort={sort} onSort={(column) => setSort(nextSort(sort, column))}
          onResize={(column, width) => setWidths((current) => ({ ...current, [`${active}:${column}`]: width }))}
          onUndo={() => travel(true)} onRedo={() => travel(false)} onSave={() => void save()}
          facts={[searching ? `${(order.length - heading).toLocaleString()} of ${facts}` : facts, sort && "sorted here only", sheet.readOnly && !sqlite && "read-only", sheet.drawings && "charts and pictures are kept but not shown"].filter(Boolean).join(" · ")}
          status={opened.sheets.length > 1 && <div className="grid-tabs" role="tablist" aria-label={sqlite ? "Tables" : "Sheets"}>
            {opened.sheets.map((name, index) => <button key={index} type="button" role="tab" aria-selected={index === active} onClick={() => void pick(index)}>{name}</button>)}
          </div>}
          panel={<>
            {filtering && extent.columns > 0 && <TableQuery key={`${active}:${loads}`}
              columns={Array.from({ length: extent.columns }, (_, column) => textAt(heading - 1, column) || `Column ${csvColumnLabel(column)}`)}
              filter={filter} onChange={setFilter} total={extent.rows - heading} matches={order.length - heading} values={values} />}
            {conflict && <DiskConflict gone={conflict === "deleted"} onReload={reload} onKeep={() => void save(true)} />}
            {notice && <div className="viewer-strip" role="alert">{notice}</div>}
            {formulas && !told && history.steps.length > 0 && <div className="viewer-strip" role="status">
              <span>This workbook has formulas. Studio shows their last results; they update when you open the file in Excel.</span>
              <button type="button" className="spark-btn" onClick={() => setTold(true)}>OK</button></div>}
            {sheet.truncated && <div className="viewer-strip" role="status">Showing the first {MAX_ROWS.toLocaleString()} rows and {MAX_COLUMNS} columns. Sorting, filters and sums cover only these.</div>}
            {opened.database?.checkpoint && <div className="viewer-strip" role="status">Showing the last saved checkpoint. Newer writes still in the log are not included.</div>}
            {opened.database?.limited && <div className="viewer-strip" role="status">Only part of this table is loaded. Sorting, filters and sums cover these rows.</div>}
          </>} />
      )}
    </div>
  );
}
