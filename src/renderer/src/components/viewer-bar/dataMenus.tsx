import type { ReactNode } from "react";
import type { CsvDelimiter } from "../file-preview/csv";
import type { Chord } from "../../shortcuts/chord";
import {
  copyMarkdownRow,
  FileTabViewerBar,
  fileShareRows,
  findRow,
  fullscreenRow,
  zoomChip,
  zoomRow,
  useFileTabBar,
  type FileTabBar,
} from "./fileTabBar";
import { WrapIcon } from "./icons";
import { backgroundRow } from "./fileMenus";
import { MARKDOWN_TABLE_ROW_LIMIT, markdownTableLimitValue } from "./markdownCopy";
import type { MenuItemRow, ViewMenuSpec } from "./menuModel";
import { useViewerControls, type ViewerControlsStore, type ViewerZoomHandle } from "./viewerControls";

// The View menus of the data viewers: a CSV or TSV table and a spreadsheet.
// The table's old View settings panel and its Fit columns button live here
// now, with the same settings and words; its search stays in the page. Each
// menu holds only what the viewer could already do.

export type CsvDensity = "compact" | "comfortable" | "spacious";
export type CsvFlag = "wrap" | "rowNumbers" | "stripes" | "freeze" | "header";

/** What the table hands up to the tab's bar: its view settings and how to change them. */
export interface CsvViewHandle {
  wrap: boolean;
  rowNumbers: boolean;
  stripes: boolean;
  freeze: boolean;
  header: boolean;
  density: CsvDensity;
  /** The separator chosen; "auto" reads it from the file. */
  delimiter: CsvDelimiter;
  /** The separator in use: the one read from the file while the choice is "auto". */
  detected: string;
  columns: { index: number; letter: string; name: string; shown: boolean }[];
  /** A cell is open for editing: how the file is read cannot change under it. */
  editing: boolean;
  /** Rows the table holds now: after a search, those it shows; else the file's, past the preview's limit too. */
  shownRows: number;
  /** The table as shown (its columns, search and sort), as Markdown. */
  markdown: () => string;
  toggle: (flag: CsvFlag) => void;
  setDensity: (density: CsvDensity) => void;
  setDelimiter: (delimiter: CsvDelimiter) => void;
  fitColumns: () => void;
  toggleColumn: (index: number) => void;
  showAllColumns: () => void;
  reset: () => void;
}

export const CSV_DENSITIES: { value: CsvDensity; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "comfortable", label: "Regular" },
  { value: "spacious", label: "Roomy" },
];

export const CSV_SEPARATORS: { value: CsvDelimiter; label: string; word: string }[] = [
  { value: "auto", label: "Auto-detect", word: "Auto" },
  { value: ",", label: "Comma (,)", word: "Comma" },
  { value: ";", label: "Semicolon (;)", word: "Semicolon" },
  { value: "\t", label: "Tab", word: "Tab" },
  { value: "|", label: "Pipe (|)", word: "Pipe" },
];

export interface CsvMenuInput {
  /** The table is on screen (Table), not the source (Source). */
  table: boolean;
  csv: CsvViewHandle | null;
  zoom: ViewerZoomHandle | null;
  tab: FileTabBar;
  /** Word wrap of the source and its keys: null while the table shows. */
  wrap: { on: boolean; chord?: Chord } | null;
  toggleWrap: () => void;
}

export function csvViewMenu({ table, csv, zoom, tab, wrap, toggleWrap }: CsvMenuInput): ViewMenuSpec {
  const share = fileShareRows(tab);
  if (!table || !csv) {
    return {
      view: wrap
        ? [{ id: "wrap", icon: <WrapIcon />, label: "Word wrap", chord: wrap.chord, checked: wrap.on, onSelect: toggleWrap }]
        : [],
      share,
      tools: [findRow(tab.find)],
    };
  }
  const flag = (id: CsvFlag, icon: ReactNode, label: string, disabled = false): MenuItemRow => ({
    id,
    icon,
    label,
    checked: csv[id],
    disabled,
    keepOpen: true,
    onSelect: () => csv.toggle(id),
  });
  const shown = csv.columns.filter((column) => column.shown).length;
  // Once a separator is picked, the one in use is that pick, not what Auto would find.
  const detected =
    csv.delimiter === "auto" ? CSV_SEPARATORS.find((option) => option.value === csv.detected)?.word.toLowerCase() : undefined;
  const data: MenuItemRow[] = [
    flag("header", <HeaderIcon />, "First row is a header", csv.editing),
    {
      id: "separator",
      icon: <SeparatorIcon />,
      label: "Separator",
      value: CSV_SEPARATORS.find((option) => option.value === csv.delimiter)?.word,
      disabled: csv.editing,
      options: CSV_SEPARATORS.map((option) => ({
        id: option.label,
        label: option.label,
        hint: option.value === "auto" ? detected : undefined,
        selected: option.value === csv.delimiter,
        onSelect: () => csv.setDelimiter(option.value),
      })),
    },
  ];
  if (csv.columns.length > 0) {
    data.push({
      id: "columns",
      icon: <ColumnsIcon />,
      label: "Columns",
      value: `${shown} of ${csv.columns.length}`,
      disabled: csv.editing,
      multiple: true,
      options: csv.columns.map((column) => ({
        id: String(column.index),
        label: column.name,
        hint: column.letter,
        selected: column.shown,
        // One column always shows.
        disabled: column.shown && shown === 1,
        onSelect: () => csv.toggleColumn(column.index),
      })),
    });
  }
  if (shown < csv.columns.length) {
    data.push({ id: "show-columns", icon: <ColumnsIcon />, label: "Show all columns", disabled: csv.editing, onSelect: csv.showAllColumns });
  }
  return {
    zoom: zoomRow(zoom),
    view: [
      flag("wrap", <WrapIcon />, "Wrap cell text"),
      flag("rowNumbers", <RowNumbersIcon />, "Row numbers"),
      flag("stripes", <StripesIcon />, "Alternating row colors"),
      flag("freeze", <FreezeIcon />, "Freeze first column"),
      {
        id: "density",
        icon: <DensityIcon />,
        label: "Row density",
        value: CSV_DENSITIES.find((option) => option.value === csv.density)?.label,
        options: CSV_DENSITIES.map((option) => ({
          id: option.value,
          label: option.label,
          selected: option.value === csv.density,
          onSelect: () => csv.setDensity(option.value),
        })),
      },
      { id: "fit-columns", icon: <FitColumnsIcon />, label: "Fit columns", onSelect: csv.fitColumns },
      backgroundRow(tab.background),
      fullscreenRow(tab.fullscreen, tab.toggleFullscreen),
    ],
    extra: { title: "Data", rows: data },
    share: [copyTableRow(csv.shownRows, () => tab.copyText(csv.markdown()), csv.columns.length === 0), ...share],
    tools: [
      findRow(tab.find),
      { id: "reset", icon: <ResetIcon />, label: "Reset view settings", disabled: csv.editing, onSelect: csv.reset },
    ],
    note: "Background applies to all Markdown and table previews. Other view settings are saved for this file.",
  };
}

/** The bar of a CSV or TSV tab: Table / Source, then the zoom chip and View. */
export function CsvBar({
  tab,
  controls,
  table,
  control,
  wrap,
  toggleWrap,
}: {
  tab: FileTabBar;
  controls: ViewerControlsStore;
  table: boolean;
  control: ReactNode;
  wrap: CsvMenuInput["wrap"];
  toggleWrap: () => void;
}) {
  const published = useViewerControls(controls);
  const zoom = published.zoom ?? null;
  const csv = published.csv ?? null;
  const shownZoom = table ? zoom : null;
  return (
    <FileTabViewerBar
      tab={tab}
      control={control}
      chip={zoomChip(shownZoom)}
      menu={csvViewMenu({ table, csv, zoom: shownZoom, tab, wrap: table ? null : wrap, toggleWrap })}
    />
  );
}

/**
 * Copy as Markdown table. A table longer than a copy holds says so on the row
 * before it runs, and the copy ends with a line naming the rows it holds.
 */
function copyTableRow(rows: number, copy: () => void, disabled = false): MenuItemRow {
  const value = markdownTableLimitValue(rows);
  return {
    ...copyMarkdownRow("copy-markdown-table", "Copy as Markdown table", copy),
    value,
    title: value
      ? `The table has ${rows.toLocaleString("en-US")} rows: the first ${MARKDOWN_TABLE_ROW_LIMIT.toLocaleString("en-US")} are copied`
      : "The rows and columns shown, as a Markdown table",
    disabled,
  };
}

/** What a sheet hands its menu: the freeze of its first row and its cells as Markdown. */
export interface SheetTableHandle {
  freezeTopRow: boolean;
  toggleFreezeTopRow: () => void;
  /** Rows under the first, which is the table's header: the sheet's own, loaded or not. */
  rows: number;
  markdown: () => string;
}

export interface SheetMenuInput {
  zoom: ViewerZoomHandle | null;
  tab: FileTabBar;
  /** Null while the sheet is loading, empty or failed. */
  table: SheetTableHandle | null;
}

export function sheetViewMenu({ zoom, tab, table }: SheetMenuInput): ViewMenuSpec {
  const view: MenuItemRow[] = [];
  if (table) {
    view.push({
      id: "freeze-top-row",
      icon: <FreezeIcon />,
      label: "Freeze top row",
      title: "The first row stays in view while the rest scrolls",
      checked: table.freezeTopRow,
      keepOpen: true,
      onSelect: table.toggleFreezeTopRow,
    });
    view.push(backgroundRow(tab.background));
  }
  view.push(fullscreenRow(tab.fullscreen, tab.toggleFullscreen));
  const share: MenuItemRow[] = table ? [copyTableRow(table.rows, () => tab.copyText(table.markdown()))] : [];
  share.push(...fileShareRows(tab));
  return {
    zoom: zoomRow(zoom),
    view,
    share,
    tools: [findRow(tab.find)],
  };
}

/** "61 rows · 4 columns": what the sheet holds, on the bar's left. */
export function sheetFacts(rows: number, columns: number): string {
  const count = (value: number, word: string) => `${value.toLocaleString()} ${word}${value === 1 ? "" : "s"}`;
  return `${count(rows, "row")} · ${count(columns, "column")}`;
}

/**
 * The bar of a workbook tab: what the sheet holds, the sheet picker as its
 * own control, the zoom chip and View. Drawn only inside a file tab.
 */
export function SheetBar({
  left,
  sheets,
  sqlite,
  active,
  onPick,
  zoom,
  table,
}: {
  left: string;
  sheets: string[];
  sqlite?: boolean;
  active: number;
  onPick: (index: number) => void;
  zoom: ViewerZoomHandle | null;
  table: SheetTableHandle | null;
}) {
  const tab = useFileTabBar();
  if (!tab) return null;
  const control =
    sheets.length > 1 ? (
      <label className="viewer-bar__pick">
        <span>{sqlite ? "Table" : "Sheet"}</span>
        <select value={active} onChange={(event) => onPick(Number(event.target.value))} aria-label={sqlite ? "SQLite table" : "Spreadsheet sheet"}>
          {sheets.map((name, index) => (
            <option key={`${name}-${index}`} value={index}>
              {name}
            </option>
          ))}
        </select>
      </label>
    ) : sheets.length === 1 ? (
      <span className="viewer-bar__pick">
        <span>{sqlite ? "Table" : "Sheet"}</span>
        <span className="viewer-bar__pick-name">{sheets[0]}</span>
      </span>
    ) : null;
  return (
    <FileTabViewerBar
      tab={tab}
      left={<span className="viewer-bar__facts">{left}</span>}
      control={control}
      chip={zoomChip(zoom)}
      menu={sheetViewMenu({ zoom, tab, table })}
    />
  );
}

// The data rows' glyphs, as the design round drew them on the 14px grid with
// the 1.2 stroke of ../Preview/toolbar/icons.tsx.

function Glyph({ children, stroke = 1.2 }: { children: ReactNode; stroke?: number }) {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

function RowNumbersIcon() {
  return (
    <Glyph>
      <path d="M5.5 2.5 L4.5 11.5" />
      <path d="M9.5 2.5 L8.5 11.5" />
      <path d="M2.5 5.2 H11.8" />
      <path d="M2.2 8.8 H11.5" />
    </Glyph>
  );
}

function StripesIcon() {
  return (
    <Glyph>
      <rect x="2" y="2" width="10" height="10" rx="1" />
      <path d="M2 5.3 H12" />
      <path d="M2 8.7 H12" />
    </Glyph>
  );
}

function FreezeIcon() {
  return (
    <Glyph stroke={1.3}>
      <path d="M5 1.8h4M5.6 1.8v3.7L3.8 7.8h6.4L8.4 5.5V1.8M7 7.8v4.4" />
    </Glyph>
  );
}

function DensityIcon() {
  return (
    <Glyph>
      <path d="M2 3 H12" />
      <path d="M2 7 H12" />
      <path d="M2 11 H12" />
    </Glyph>
  );
}

function FitColumnsIcon() {
  return (
    <Glyph>
      <path d="M2 3 V11 M12 3 V11 M3.4 7 H10.6 M5 5.2 L3.4 7 L5 8.8 M9 5.2 L10.6 7 L9 8.8" />
    </Glyph>
  );
}

function HeaderIcon() {
  return (
    <Glyph>
      <rect x="2" y="2.5" width="10" height="9" rx="1" />
      <path d="M2 5.6 H12" />
      <path d="M2.6 3.1 H11.4 V5 H2.6 Z" fill="currentColor" stroke="none" opacity="0.45" />
    </Glyph>
  );
}

function SeparatorIcon() {
  return (
    <Glyph>
      <rect x="1.8" y="3.5" width="3.8" height="7" rx="0.6" />
      <rect x="8.4" y="3.5" width="3.8" height="7" rx="0.6" />
      <circle cx="7" cy="8.4" r="0.75" fill="currentColor" stroke="none" />
      <path d="M7.4 8.7 L6.6 10.4" />
    </Glyph>
  );
}

function ColumnsIcon() {
  return (
    <Glyph>
      <rect x="2" y="2" width="10" height="10" rx="1" />
      <path d="M5.3 2 V12" />
      <path d="M8.7 2 V12" />
    </Glyph>
  );
}

function ResetIcon() {
  return (
    <Glyph>
      <path d="M3 6.5h6.2A2.8 2.8 0 0 1 9.2 12H6" />
      <path d="M5.4 4 3 6.5 5.4 9" />
    </Glyph>
  );
}
