import { forwardRef, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import readExcelFile, { type SheetData } from "read-excel-file/browser";
import type { SqlitePreview } from "@shared/preview-kind";
import TableQuery from "./TableQuery";
import { initialFilter, isFiltering, nextSort, queryRows, type RowSort } from "./queryRows";
import { DEFAULT_PREFERENCES } from "@shared/types";
import {
  TableVirtuoso,
  type IndexLocationWithAlign,
  type TableComponents,
  type TableVirtuosoHandle,
} from "react-virtuoso";
import FindBar from "../find/FindBar";
import { useGridFind, type GridSource } from "../find/useGridFind";
import { useViewerZoom } from "../zoom/useViewerZoom";
import { SheetBar, sheetFacts, type SheetTableHandle } from "../viewer-bar/dataMenus";
import { markdownTable } from "../viewer-bar/markdownCopy";
import type { ViewerZoomHandle } from "../viewer-bar/viewerControls";
import { useViewerMemory } from "../viewerMemory";
import { useFileTabBar } from "../viewer-bar/fileTabBar";
import { CloseIcon } from "../icons";
import ColumnResize from "./ColumnResize";
import "./reader.css";
import "./spreadsheet.css";

interface Props {
  path: string;
  mtimeMs: number;
  sqlite?: boolean;
}

interface SheetView {
  name: string;
  rows: SheetData;
  sourceRows: number;
  sourceColumns: number;
}

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_VISIBLE_ROWS = 10_000;
const MAX_VISIBLE_COLUMNS = 256;
const DEFAULT_WIDTH = 144;
const ROW_NUMBER_WIDTH = 48;
const ROW_HEIGHT = 36;

// OOXML spreadsheets can contain hundreds of thousands of rows. Only visible
// rows are mounted, so scrolling remains light even when the workbook is not.
// Parsing is performed by read-excel-file's browser worker and this entire
// component is lazy-loaded by FilePreview, keeping Excel code off startup.
export default function SpreadsheetPreview({
  path,
  mtimeMs,
  sqlite = false,
}: Props) {
  const [sheets, setSheets] = useState<SheetView[]>([]);
  const [database, setDatabase] = useState<SqlitePreview | null>(null);
  const [pickedTable, setPickedTable] = useState<string>();
  const [filter, setFilter] = useState(initialFilter);
  const [sort, setSort] = useState<RowSort>(null);
  const [activeSheet, setActiveSheet] = useState(0);
  const background = useFileTabBar()?.background.value ?? DEFAULT_PREFERENCES.readerBackground;
  const [widths, setWidths] = useState<Record<number, Record<number, number>>>({});
  const [selection, setSelection] = useState<{ row: number; column: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSheets([]);
    setDatabase(null);
    setFilter(initialFilter);
    setSort(null);
    setActiveSheet(0);
    setWidths({});
    setSelection(null);
    setLoading(true);
    setError(null);

    void (async () => {
      try {
        if (sqlite) {
          const preview = await window.spark.fs.sqlitePreview(path, pickedTable);
          if (!cancelled) setDatabase(preview);
          return;
        }
        const stat = await window.spark.fs.statFile(path);
        if (stat.size > MAX_FILE_BYTES) {
          throw new Error(
            `This workbook is ${formatBytes(stat.size)}. Preview is limited to ${formatBytes(MAX_FILE_BYTES)} to protect app memory.`,
          );
        }
        const bytes = await window.spark.fs.readFileBytes(path);
        // The browser reader transfers its input to a worker. Give it an exact
        // standalone buffer so the IPC-backed Uint8Array cannot be detached.
        const buffer = bytes.slice().buffer as ArrayBuffer;
        const workbook = await readExcelFile(buffer);
        if (cancelled) return;
        setSheets(
          workbook.map(({ sheet, data }) => {
            const sourceColumns = data.reduce((max, row) => Math.max(max, row.length), 0);
            return {
              name: sheet,
              rows: data
                .slice(0, MAX_VISIBLE_ROWS)
                .map((row) => row.slice(0, MAX_VISIBLE_COLUMNS)),
              sourceRows: data.length,
              sourceColumns,
            };
          }),
        );
      } catch (reason: unknown) {
        if (!cancelled) setError((reason as Error)?.message ?? String(reason));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [path, mtimeMs, sqlite, pickedTable]);

  const source = useMemo<SheetView | null>(() => database ? {
    name: database.tables[database.active],
    rows: database.rows,
    sourceRows: database.rows.length,
    sourceColumns: database.rows[0].length,
  } : sheets[activeSheet] ?? null, [sheets, activeSheet, database]);
  // Row one supplies the column names, as it does in Copy as Markdown.
  // Keep the original row numbers for addresses after sorting or filtering.
  const sourceIndexes = useMemo(() => new Map(source?.rows.map((row, i) => [row, i])), [source]);
  const sheet = useMemo(() => {
    if (!source || !source.rows.length || (!sort && !isFiltering(filter))) return source;
    const matches = queryRows(source.rows.slice(1), (row, column) => formatCell(row[column]), filter, sort);
    return { ...source, rows: [source.rows[0], ...matches], sourceRows: isFiltering(filter) ? matches.length + 1 : source.sourceRows };
  }, [source, filter, sort]);
  const values = useCallback((column: number) => sheet?.rows.slice(1).map(row => formatCell(row[column])) ?? [], [sheet]);
  const sourceIndex = (row: number) => sheet ? sourceIndexes.get(sheet.rows[row]) ?? row : row;
  const visibleColumns = Math.min(sheet?.sourceColumns ?? 0, MAX_VISIBLE_COLUMNS);
  const columnIndexes = useMemo(
    () => Array.from({ length: visibleColumns }, (_, index) => index),
    [visibleColumns],
  );
  const truncated =
    source !== null &&
    (source.sourceRows > MAX_VISIBLE_ROWS || source.sourceColumns > MAX_VISIBLE_COLUMNS);

  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const valueRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<TableVirtuosoHandle>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const findGrid = useMemo<GridSource | null>(
    () =>
      sheet && sheet.rows.length > 0 && visibleColumns > 0
        ? {
            rows: sheet.rows.length,
            columns: visibleColumns,
            text: (row, column) => formatCell(sheet.rows[row][column]),
            cellId: (row, column) => `${sourceIndex(row)}:${column}`,
          }
        : null,
    [sheet, visibleColumns],
  );
  const find = useGridFind({
    anchorCell: () => selection,
    hostRef: rootRef,
    scrollerRef,
    grid: loading || error ? null : findGrid,
    // A frozen first row is in the header, so the list starts at the second.
    scrollToRow: (row) => tableRef.current?.scrollToIndex({ index: Math.max(0, row - (frozen ? 1 : 0)), align: "center" }),
    label: "Find in spreadsheet",
  });

  // The grid is virtualized at a fixed row height, so zoom scales the cells'
  // sizes and text rather than the rendered rows. The list does not take a
  // new fixed row height, so it remounts at each zoom, starting at the row
  // that was under the pointer (or the middle, for a key) and keeping it there.
  const { zoom, apply, focus } = useViewerZoom({
    rootRef,
    scrollerRef,
    min: 0.5,
    max: 3,
    enabled: !loading && !error && !!sheet,
    keepPoint: false,
  });
  const cells = useMemo(() => scaledCells(zoom), [zoom]);
  const widthFor = (column: number) => widths[activeSheet]?.[column] ?? DEFAULT_WIDTH;
  const columnWidths = columnIndexes.map(column => Math.round(widthFor(column) * zoom));
  const tableWidth = columnWidths.reduce((sum, width) => sum + width, Math.round(ROW_NUMBER_WIDTH * zoom));
  const zoomHandle = useMemo<ViewerZoomHandle | null>(
    () => (!loading && !error && sheet ? { level: zoom, apply, focus } : null),
    [loading, error, sheet, zoom, apply, focus],
  );
  // Freeze top row: the sheet's first row moves from the list into the fixed
  // header, under the column letters, so it stays while the rest scrolls.
  // Kept on the tab, as the zoom is.
  const memory = useViewerMemory();
  const [freezeTopRow, setFreezeTopRow] = useState(() => memory?.read()?.freezeTopRow ?? false);
  const frozen = freezeTopRow && !!sheet && sheet.rows.length > 0;
  const listRows = useMemo(() => (sheet ? (frozen ? sheet.rows.slice(1) : sheet.rows) : []), [sheet, frozen]);
  const shownRef = useRef({ sheet, visibleColumns });
  shownRef.current = { sheet, visibleColumns };
  const tableHandle = useMemo<SheetTableHandle | null>(
    () =>
      !loading && !error && sheet && sheet.rows.length > 0 && visibleColumns > 0
        ? {
            freezeTopRow,
            toggleFreezeTopRow: () => {
              setFreezeTopRow(!freezeTopRow);
              memory?.save({ freezeTopRow: !freezeTopRow });
            },
            // The sheet's own count: past MAX_VISIBLE_ROWS only the first rows are loaded.
            rows: sheet.sourceRows - 1,
            markdown: () => {
              const { sheet: shown, visibleColumns: width } = shownRef.current;
              if (!shown) return "";
              const cellsOf = (row: SheetData[number] | undefined) =>
                Array.from({ length: width }, (_, column) => formatCell(row?.[column]));
              // The first row is the header; a blank one is named by its column letter.
              const header = cellsOf(shown.rows[0]).map((name, column) => name.trim() || columnLabel(column));
              return markdownTable(header, shown.rows.slice(1).map(cellsOf), undefined, shown.sourceRows - 1);
            },
          }
        : null,
    [loading, error, sheet, visibleColumns, freezeTopRow, memory],
  );

  const pointer = useRef<{ x: number; y: number } | null>(null);
  const placed = useRef<{
    zoom: number;
    sheet: number;
    frozen: boolean;
    start: IndexLocationWithAlign | number;
    left: number | null;
    focus: boolean;
  }>({ zoom, sheet: activeSheet, frozen, start: 0, left: null, focus: false });
  if (placed.current.sheet !== activeSheet) {
    placed.current = { zoom, sheet: activeSheet, frozen, start: 0, left: null, focus: false };
  } else if (placed.current.zoom !== zoom) {
    // Read in render, from the list still on screen at the old zoom.
    const scroller = scrollerRef.current;
    const before = scaledCells(placed.current.zoom);
    const headerRows = frozen ? 2 : 1;
    let start: IndexLocationWithAlign | number = 0;
    let left: number | null = null;
    if (scroller) {
      const box = scroller.getBoundingClientRect();
      const at = pointer.current;
      const y = at && at.y >= box.top && at.y <= box.bottom ? at.y - box.top : scroller.clientHeight / 2;
      const row = (scroller.scrollTop + y - headerRows * before.rowHeight) / before.rowHeight;
      const top = row * cells.rowHeight - (y - headerRows * cells.rowHeight);
      if (top > 0) {
        const index = Math.floor(top / cells.rowHeight);
        start = { index, align: "start", offset: top - index * cells.rowHeight };
      }
      left = scroller.scrollLeft * (zoom / placed.current.zoom);
    }
    placed.current = {
      zoom,
      sheet: activeSheet,
      frozen,
      start,
      left,
      focus: !!rootRef.current?.contains(document.activeElement),
    };
  } else if (placed.current.frozen !== frozen) {
    // The list remounts without (or with) the first row: the row at the top
    // stays there, one index up (or down).
    const scroller = scrollerRef.current;
    const top = scroller ? Math.floor(scroller.scrollTop / cells.rowHeight) : 0;
    placed.current = {
      zoom,
      sheet: activeSheet,
      frozen,
      // At the very top, the top is where it stays: the first row is in view either way.
      start: top > 0 ? Math.max(0, top + (frozen ? -1 : 1)) : 0,
      left: scroller ? scroller.scrollLeft : null,
      focus: !!rootRef.current?.contains(document.activeElement),
    };
  }
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const { left, focus } = placed.current;
    // The focused cell went with the old list; the keys stay with the sheet.
    if (focus && !rootRef.current?.contains(document.activeElement)) rootRef.current?.focus({ preventScroll: true });
    if (scroller && left !== null) scroller.scrollLeft = left;
  }, [zoom, frozen]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !selection) return;
    const { row, column } = selection;
    // Both axes have a fixed leading edge. Account for the frozen row once.
    const left = columnWidths.slice(0, column).reduce((sum, width) => sum + width, 0);
    const available = scroller.clientWidth - Math.round(ROW_NUMBER_WIDTH * zoom);
    const reveal = (offset: number, start: number, size: number, space: number) =>
      Math.min(start, Math.max(offset, start + size - space));
    scroller.scrollLeft = reveal(scroller.scrollLeft, left, columnWidths[column], available);
    if (!frozen || row > 0) {
      const start = (row - (frozen ? 1 : 0)) * cells.rowHeight;
      const revealRow = () => {
        const height = scroller.clientHeight - (frozen ? 2 : 1) * cells.rowHeight;
        scroller.scrollTop = reveal(scroller.scrollTop, start, cells.rowHeight, height);
      };
      // After zoom remounts the list, arrow keys can arrive before it has
      // any scroll range. Wait only for the first rows so manual scrolling
      // stays independent of the selection.
      const body = scroller.querySelector("tbody");
      if (!body || body.querySelector("[data-cell]")) return revealRow();
      const observer = new MutationObserver(() => {
        if (!body.querySelector("[data-cell]")) return;
        observer.disconnect();
        revealRow();
      });
      observer.observe(body, { childList: true });
      return () => observer.disconnect();
    }
  }, [selection]);

  return (
    <div ref={rootRef} tabIndex={-1} style={{ ...hostStyle, outline: "none" }} onKeyDown={find.onKeyDown}>
      <SheetBar
        left={database ? `SQLite · ${sheetFacts(database.rows.length - 1, database.rows[0].length)}`
          : sqlite ? "SQLite" : loading ? "Loading workbook…" : source ? sheetFacts(source.sourceRows, source.sourceColumns) : "Workbook"}
        sqlite={sqlite}
        sheets={database?.tables ?? sheets.map((candidate) => candidate.name)}
        active={database?.active ?? activeSheet}
        onPick={index => {
          setSelection(null);
          setFilter(initialFilter);
          setSort(null);
          if (database) setPickedTable(database.tables[index]);
          else setActiveSheet(index);
        }}
        zoom={zoomHandle}
        table={tableHandle}
      />

      {loading ? (
        <PreviewMessage label={sqlite ? "SQLite" : "Spreadsheet"} detail="Reading cells…" />
      ) : error ? (
        <>
          <PreviewMessage label={sqlite ? "SQLite preview" : "Spreadsheet error"} detail={error} danger />
          {pickedTable !== undefined && <button onClick={() => setPickedTable(undefined)}>Return to first table</button>}
        </>
      ) : !sheet || sheet.sourceRows === 0 || sheet.sourceColumns === 0 ? (
        <PreviewMessage label="Empty sheet" detail="This sheet has no cells to display." />
      ) : (
        <>
          {database?.checkpoint && <div style={limitNotice}>Showing the last SQLite checkpoint. More recent writes in the log are excluded.</div>}
          {database?.limited && <div style={limitNotice}>Partial preview. Queries cover the loaded rows and stored columns only.</div>}
          {truncated && (
            <div style={limitNotice}>
              Showing the first {Math.min(source.sourceRows, MAX_VISIBLE_ROWS).toLocaleString()} rows
              and {Math.min(sheet.sourceColumns, MAX_VISIBLE_COLUMNS).toLocaleString()} columns.
            </div>
          )}
          <TableQuery key={sheet.name}
            columns={columnIndexes.map(column => formatCell(sheet.rows[0][column]) || `Column ${columnLabel(column)}`)}
            filter={filter} onChange={next => { setSelection(null); setFilter(next); }}
            total={(source?.rows.length ?? 1) - 1} matches={sheet.rows.length - 1} values={values} />
          <div
            className="sheet-reader codara-find-host"
            ref={gridRef}
            data-reader-background={background}
            role="group"
            tabIndex={0}
            aria-label="Spreadsheet. Use arrow keys to select cells and Enter to read the full value."
            onClick={event => {
              if (event.target instanceof HTMLElement && event.target.matches("td[data-cell]")) {
                event.currentTarget.focus({ preventScroll: true });
              }
            }}
            onKeyDown={event => {
              if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
              if (event.key === "Enter" && valueRef.current) {
                event.preventDefault();
                valueRef.current.focus({ preventScroll: true });
                return;
              }
              let { row, column } = selection ?? { row: 0, column: 0 };
              if (event.key === "ArrowDown") row++;
              else if (event.key === "ArrowUp") row--;
              else if (event.key === "ArrowRight") column++;
              else if (event.key === "ArrowLeft") column--;
              else if (event.key !== "Enter") return;
              event.preventDefault();
              setSelection({
                row: Math.min(sheet.rows.length - 1, Math.max(0, row)),
                column: Math.min(visibleColumns - 1, Math.max(0, column)),
              });
            }}
            onPointerMove={(event) => {
              pointer.current = { x: event.clientX, y: event.clientY };
            }}
          >
            <TableVirtuoso
              ref={tableRef}
              scrollerRef={(element) => {
                scrollerRef.current = element instanceof HTMLElement ? element : null;
              }}
              key={`${activeSheet}@${cells.rowHeight}${frozen ? "@frozen" : ""}`}
              initialTopMostItemIndex={placed.current.start}
              data={listRows}
              components={tableComponents}
              fixedItemHeight={cells.rowHeight}
              fixedHeaderContent={() => (
                <>
                  <tr>
                    <th
                      style={{ ...cells.header, ...cells.rowNumber, top: 0, zIndex: 3 }}
                      aria-label="Row number"
                    />
                    {columnIndexes.map((column) => (
                      <th key={column} scope="col" style={{ ...cells.header, width: columnWidths[column] }}
                        aria-sort={sort?.column === column ? sort.direction === 1 ? "ascending" : "descending" : "none"}>
                        <button className="sheet-sort" aria-label={`Sort by ${formatCell(sheet.rows[0][column]) || columnLabel(column)}`}
                          title="Sort rows below the first row. Click three times to reset."
                          onClick={() => { setSelection(null); setSort(nextSort(sort, column)); }}>
                          {columnLabel(column)} {sort?.column === column ? sort.direction === 1 ? "↑" : "↓" : "↕"}
                        </button>
                        <ColumnResize
                          label={`column ${columnLabel(column)}`}
                          width={widthFor(column)}
                          defaultWidth={DEFAULT_WIDTH}
                          zoom={zoom}
                          onResize={width => setWidths(current => ({
                            ...current,
                            [activeSheet]: { ...current[activeSheet], [column]: width },
                          }))}
                        />
                      </th>
                    ))}
                  </tr>
                  {frozen && (
                    <tr data-frozen-row="">
                      <SheetRow index={0} row={sheet.rows[0]} columns={columnIndexes} cells={cells} frozen
                        selected={selection?.row === 0 ? selection.column : null} onSelect={setSelection} />
                    </tr>
                  )}
                </>
              )}
              itemContent={(rowIndex, row) => {
                const index = rowIndex + (frozen ? 1 : 0);
                return <SheetRow index={sourceIndex(index)} position={index} row={row} columns={columnIndexes} cells={cells}
                  selected={selection?.row === index ? selection.column : null} onSelect={setSelection} />;
              }}
              style={{ flex: 1, minHeight: 0, "--sheet-width": `${tableWidth}px` } as React.CSSProperties}
            />
            {selection && (
              <div className="sheet-inspector" style={{ fontSize: Math.max(12, Math.round(13 * zoom)) }}>
                <div className="sheet-readout" role="status" aria-atomic="true">
                  <strong>{columnLabel(selection.column)}{sourceIndex(selection.row) + 1}</strong>
                  <div
                    className="sheet-value"
                    ref={valueRef}
                    tabIndex={0}
                    key={`${selection.row}:${selection.column}`}
                    onKeyDown={event => {
                      if (event.key !== "Escape") return;
                      event.stopPropagation();
                      gridRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    {formatCell(sheet.rows[selection.row]?.[selection.column]) || <em>Empty cell</em>}
                  </div>
                </div>
                <button type="button" aria-label="Close cell inspector" onClick={() => {
                  gridRef.current?.focus({ preventScroll: true });
                  setSelection(null);
                }}>
                  <CloseIcon />
                </button>
              </div>
            )}
            {find.bar && <FindBar {...find.bar} />}
          </div>
        </>
      )}
    </div>
  );
}

/** One sheet row's cells; the frozen first row draws a firmer line under it. */
const SheetRow = memo(function SheetRow({
  index,
  position = index,
  row,
  columns,
  cells,
  frozen = false,
  selected,
  onSelect,
}: {
  index: number;
  position?: number;
  row: SheetData[number];
  columns: number[];
  cells: ReturnType<typeof scaledCells>;
  frozen?: boolean;
  selected: number | null;
  onSelect: (selection: { row: number; column: number }) => void;
}) {
  const edge: React.CSSProperties | undefined = frozen ? { borderBottom: "1px solid var(--rule)" } : undefined;
  return (
    <>
      <th scope="row" style={{ ...cells.rowNumber, ...edge }}>
        {index + 1}
      </th>
      {columns.map((column) => {
        const display = formatCell(row[column]);
        return (
          <td
            key={column}
            data-cell={`${index}:${column}`}
            className={selected === column ? "sheet-selected" : undefined}
            data-striped={position % 2 === 1 || undefined}
            onClick={() => onSelect({ row: position, column })}
            style={{ ...cells.data, ...edge }}
            title={display}
          >
            {display}
          </td>
        );
      })}
    </>
  );
});

const SpreadsheetTable = forwardRef<
  HTMLTableElement,
  React.ComponentPropsWithoutRef<"table">
>(function SpreadsheetTable({ style, ...props }, ref) {
  return (
    <table
      {...props}
      ref={ref}
      style={{
        ...style,
        width: "var(--sheet-width)",
        borderCollapse: "separate",
        borderSpacing: 0,
        tableLayout: "fixed",
      }}
    />
  );
});

const tableComponents: TableComponents<SheetData[number]> = {
  Table: SpreadsheetTable,
};

function PreviewMessage({
  label,
  detail,
  danger = false,
}: {
  label: string;
  detail: string;
  danger?: boolean;
}) {
  return (
    <div style={{ margin: "auto", maxWidth: 520, padding: 24, textAlign: "center", fontSize: 12 }}>
      <div
        className="spark-eyebrow"
        style={{ marginBottom: 7, color: danger ? "var(--danger)" : "var(--muted)" }}
      >
        {label}
      </div>
      <div style={{ color: danger ? "var(--danger)" : "var(--ink-dim)", lineHeight: 1.55 }}>
        {detail}
      </div>
    </div>
  );
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    const hasTime = value.getHours() !== 0 || value.getMinutes() !== 0 || value.getSeconds() !== 0;
    return hasTime ? value.toLocaleString() : value.toLocaleDateString();
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(value);
}

function columnLabel(index: number): string {
  let label = "";
  for (let current = index + 1; current > 0; current = Math.floor((current - 1) / 26)) {
    label = String.fromCharCode(65 + ((current - 1) % 26)) + label;
  }
  return label;
}

function formatBytes(value: number): string {
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

const hostStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  background: "var(--bg)",
};

const limitNotice: React.CSSProperties = {
  flex: "0 0 auto",
  padding: "5px 12px",
  color: "var(--warn)",
  background: "color-mix(in oklch, var(--warn) 8%, var(--panel))",
  borderBottom: "1px solid var(--rule-soft)",
  fontSize: 11,
  textAlign: "center",
};

const headerCell: React.CSSProperties = {
  position: "sticky",
  top: 0,
  zIndex: 2,
  boxSizing: "border-box",
  height: ROW_HEIGHT,
  padding: "0 9px",
  color: "var(--muted)",
  background: "var(--panel-2)",
  borderRight: "1px solid var(--rule-soft)",
  borderBottom: "1px solid var(--rule)",
  fontFamily: "var(--font-mono)",
  fontSize: 10,
  fontWeight: 600,
  textAlign: "center",
};

const rowNumberCell: React.CSSProperties = {
  position: "sticky",
  left: 0,
  zIndex: 1,
  boxSizing: "border-box",
  width: ROW_NUMBER_WIDTH,
  minWidth: ROW_NUMBER_WIDTH,
  height: ROW_HEIGHT,
  padding: "0 8px",
  color: "var(--muted)",
  background: "var(--panel-2)",
  borderRight: "1px solid var(--rule)",
  borderBottom: "1px solid var(--rule-soft)",
  fontFamily: "var(--font-mono)",
  fontSize: 10,
  fontWeight: 500,
  textAlign: "right",
};

const dataCell: React.CSSProperties = {
  boxSizing: "border-box",
  height: ROW_HEIGHT,
  padding: "0 12px",
  overflow: "hidden",
  color: "var(--ink)",
  borderRight: "1px solid var(--reader-column-rule)",
  borderBottom: "1px solid var(--rule-soft)",
  fontSize: 13,
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

function scaledCells(zoom: number) {
  // Whole pixels, so every row is exactly the height the list was told.
  const px = (value: number) => Math.round(value * zoom);
  const scale = (style: React.CSSProperties): React.CSSProperties => {
    const out: React.CSSProperties = { ...style };
    for (const key of ["width", "minWidth", "maxWidth", "height", "fontSize"] as const) {
      const value = style[key];
      if (typeof value === "number") out[key] = px(value);
    }
    if (typeof style.padding === "string") {
      out.padding = style.padding.replace(/(\d+(?:\.\d+)?)px/g, (_, n: string) => `${px(Number(n))}px`);
    }
    return out;
  };
  return {
    rowHeight: px(ROW_HEIGHT),
    header: scale(headerCell),
    rowNumber: scale(rowNumberCell),
    data: { ...scale(dataCell), lineHeight: `${px(ROW_HEIGHT) - 1}px` },
  };
}
