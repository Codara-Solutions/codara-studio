// What a person set in a file tab's viewer: Preview or Edit (Table or Source
// for a CSV), the zoom, an image's background or a player's speed and loop,
// and where each surface was scrolled. It rides on the
// editor tab itself (EditorTab.view), so it lives as long as the tab: through
// tab and workspace switches, which unmount the viewer, and through a restart,
// since the tab layout is persisted.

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
}

export type ImageBackground = "checker" | "light" | "dark";

/** The View rows of an image (its background) and of a player (its speed and loop). */
export interface EditorViewMedia {
  background?: ImageBackground;
  speed?: number;
  loop?: boolean;
}

/** The speeds a player may keep: what the player's own menu and the View menu offer. */
export const MIN_SPEED = 0.0625;
export const MAX_SPEED = 16;

export interface EditorViewState {
  /** The file it was set for: a reused preview tab showing another file starts fresh. */
  path: string;
  mode?: EditorViewMode;
  zoom?: EditorViewZoom;
  media?: EditorViewMedia;
  scroll?: Partial<Record<EditorViewSurface, EditorViewScroll>>;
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
    view.zoom = { zoom: zoom.zoom, fitted: zoom.fitted };
  }
  const media = sanitizeMedia(raw.media);
  if (media) view.media = media;
  const scroll = raw.scroll as Record<string, unknown> | undefined;
  if (scroll && typeof scroll === "object") {
    const edit = sanitizeScroll(scroll.edit);
    const preview = sanitizeScroll(scroll.preview);
    if (edit || preview) view.scroll = { ...(edit ? { edit } : {}), ...(preview ? { preview } : {}) };
  }
  return view;
}

function sanitizeMedia(value: unknown): EditorViewMedia | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const media: EditorViewMedia = {};
  if (raw.background === "checker" || raw.background === "light" || raw.background === "dark") media.background = raw.background;
  if (finite(raw.speed) && raw.speed >= MIN_SPEED && raw.speed <= MAX_SPEED) media.speed = raw.speed;
  if (typeof raw.loop === "boolean") media.loop = raw.loop;
  return Object.keys(media).length ? media : undefined;
}

/** The record for `path` (or none, when it was set for another file). */
export function editorViewFor(view: EditorViewState | undefined, path: string): EditorViewState | undefined {
  return view && view.path === path ? view : undefined;
}

function sameScroll(a: EditorViewScroll | undefined, b: EditorViewScroll | undefined): boolean {
  return a === b || (!!a && !!b && a.top === b.top && a.left === b.left && a.height === b.height && a.width === b.width);
}

function sameMedia(a: EditorViewMedia | undefined, b: EditorViewMedia | undefined): boolean {
  return a === b || (!!a && !!b && a.background === b.background && a.speed === b.speed && a.loop === b.loop);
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
  const media = patch.media ? { ...base.media, ...patch.media } : base.media;
  const scroll = patch.scroll ? { ...base.scroll, ...patch.scroll } : base.scroll;
  const unchanged =
    base === current &&
    mode === base.mode &&
    (zoom === base.zoom || (!!zoom && !!base.zoom && zoom.zoom === base.zoom.zoom && zoom.fitted === base.zoom.fitted)) &&
    sameMedia(media, base.media) &&
    sameScroll(scroll?.edit, base.scroll?.edit) &&
    sameScroll(scroll?.preview, base.scroll?.preview);
  if (unchanged) return base;
  return {
    path,
    ...(mode ? { mode } : {}),
    ...(zoom ? { zoom } : {}),
    ...(media ? { media } : {}),
    ...(scroll ? { scroll } : {}),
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
