// What a person set in a file tab's viewer: Preview or Edit (Table or Source
// for a CSV), the zoom, the code editor's text size, where each surface was
// scrolled, and a sheet's frozen top row. It rides on the editor tab itself
// (EditorTab.view), so it lives as long as the tab: through tab and workspace
// switches, which unmount the viewer, and through a restart, since the tab
// layout is persisted.

export type EditorViewMode = "edit" | "preview";
export type EditorViewSurface = "edit" | "preview";

export interface EditorViewScroll {
  top: number;
  left: number;
  /** The scroller's content size when saved: equal sizes restore exactly, others by proportion. */
  height: number;
  width: number;
}

export interface EditorViewZoom {
  zoom: number;
  /** Following the viewer's fit level rather than a fixed zoom. */
  fitted: boolean;
  /** Fitted to the whole page (a PDF's or a Word document's Whole page) rather than its width. */
  page?: boolean;
}

export interface EditorViewState {
  /** The file it was set for: a reused preview tab showing another file starts fresh. */
  path: string;
  mode?: EditorViewMode;
  zoom?: EditorViewZoom;
  /** The code editor's text size, as a factor of its 13 px. */
  editorZoom?: number;
  /** The Markdown preview shows its outline (the headings) beside the text. */
  outline?: boolean;
  scroll?: Partial<Record<EditorViewSurface, EditorViewScroll>>;
  /** A spreadsheet's first row stays in view (its View menu's Freeze top row). */
  freezeTopRow?: boolean;
}

export type EditorViewPatch = Partial<Omit<EditorViewState, "path" | "scroll">> & {
  scroll?: Partial<Record<EditorViewSurface, EditorViewScroll>>;
};

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function sanitizeScroll(value: unknown): EditorViewScroll | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { top, left, height, width } = value as Record<string, unknown>;
  if (![top, left, height, width].every((n) => finite(n) && n >= 0)) return undefined;
  return { top: top as number, left: left as number, height: height as number, width: width as number };
}

// The tab layout comes back from localStorage, which anyone can edit: only a
// well-formed record is kept, field by field.
export function sanitizeEditorView(value: unknown): EditorViewState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.path !== "string" || !raw.path) return undefined;
  const view: EditorViewState = { path: raw.path };
  if (raw.mode === "edit" || raw.mode === "preview") view.mode = raw.mode;
  const zoom = raw.zoom as Record<string, unknown> | undefined;
  if (zoom && typeof zoom === "object" && finite(zoom.zoom) && zoom.zoom > 0 && typeof zoom.fitted === "boolean") {
    view.zoom = { zoom: zoom.zoom, fitted: zoom.fitted, ...(zoom.page === true ? { page: true } : {}) };
  }
  if (finite(raw.editorZoom) && raw.editorZoom > 0) view.editorZoom = raw.editorZoom;
  if (raw.outline === true) view.outline = true;
  if (typeof raw.freezeTopRow === "boolean") view.freezeTopRow = raw.freezeTopRow;
  const scroll = raw.scroll as Record<string, unknown> | undefined;
  if (scroll && typeof scroll === "object") {
    const edit = sanitizeScroll(scroll.edit);
    const preview = sanitizeScroll(scroll.preview);
    if (edit || preview) view.scroll = { ...(edit ? { edit } : {}), ...(preview ? { preview } : {}) };
  }
  return view;
}

/** The record for `path` (or none, when it was set for another file). */
export function editorViewFor(view: EditorViewState | undefined, path: string): EditorViewState | undefined {
  return view && view.path === path ? view : undefined;
}

function sameScroll(a: EditorViewScroll | undefined, b: EditorViewScroll | undefined): boolean {
  return a === b || (!!a && !!b && a.top === b.top && a.left === b.left && a.height === b.height && a.width === b.width);
}

/**
 * `current` with `patch` applied for `path`; `current` itself when nothing
 * changes, so a repeated save does not re-render the tab strip.
 */
export function mergeEditorView(
  current: EditorViewState | undefined,
  path: string,
  patch: EditorViewPatch,
): EditorViewState {
  const base: EditorViewState = editorViewFor(current, path) ?? { path };
  const mode = patch.mode ?? base.mode;
  const zoom = patch.zoom ?? base.zoom;
  const editorZoom = patch.editorZoom ?? base.editorZoom;
  const outline = patch.outline ?? base.outline;
  const scroll = patch.scroll ? { ...base.scroll, ...patch.scroll } : base.scroll;
  const freezeTopRow = patch.freezeTopRow ?? base.freezeTopRow;
  const unchanged =
    base === current &&
    mode === base.mode &&
    freezeTopRow === base.freezeTopRow &&
    (zoom === base.zoom ||
      (!!zoom && !!base.zoom && zoom.zoom === base.zoom.zoom && zoom.fitted === base.zoom.fitted && !zoom.page === !base.zoom.page)) &&
    editorZoom === base.editorZoom &&
    !!outline === !!base.outline &&
    sameScroll(scroll?.edit, base.scroll?.edit) &&
    sameScroll(scroll?.preview, base.scroll?.preview);
  if (unchanged) return base;
  return {
    path,
    ...(mode ? { mode } : {}),
    ...(zoom ? { zoom } : {}),
    ...(editorZoom ? { editorZoom } : {}),
    ...(outline ? { outline } : {}),
    ...(scroll ? { scroll } : {}),
    ...(freezeTopRow !== undefined ? { freezeTopRow } : {}),
  };
}

// A scroll waits in its pane while the person reads, because each write to
// the tab list re-renders the app and saves the layout again. The quit and
// sleep saves write the layout at once, from the tab list, without waiting
// for a render: they take what is still waiting first.
const held = new Set<() => void>();

/** `flush` writes a pane's waiting view to its tab; returns the release. */
export function holdEditorView(flush: () => void): () => void {
  held.add(flush);
  return () => {
    held.delete(flush);
  };
}

export function flushHeldEditorViews(): void {
  for (const flush of Array.from(held)) flush();
}
