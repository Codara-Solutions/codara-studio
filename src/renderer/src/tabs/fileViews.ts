import { isRemotePath } from "@shared/remote";
import type { MarkupOpenMode } from "@shared/types";
import { sanitizeEditorView, type EditorViewMode, type EditorViewState } from "./editorView";
import type { Tab } from "./types";

// What a person last set in a file's viewer (EditorTab.view), kept after its
// tab is gone, so the file opens again the way it was left: in a new tab, in
// another workspace, after a restart. Settings, Editor, "Remember the view per
// file" (rememberFileViews) turns it on and off.
//
// It lives in localStorage beside the tab layouts (useTabs), as one list for
// every workspace. A record is the tab's own record, kept through
// sanitizeEditorView, so a field a viewer adds there is remembered without a
// change here. It holds what the viewer shows (mode, zoom, scroll, toggles),
// never what the file holds.

export const FILE_VIEWS_STORAGE_KEY = "spark.fileViews";
/** Files remembered at most; the one set longest ago goes first. */
export const MAX_FILE_VIEWS = 500;

/**
 * One file's key. A file over SSH keeps its host in its path
 * (ssh://host/path), so it never shares a record with a local file at the
 * same path.
 */
export function fileViewKey(path: string): string {
  return isRemotePath(path) ? path : `file:${path}`;
}

/** Records as saved, set longest ago first; well-formed ones only, one per file, at most MAX_FILE_VIEWS. */
export function sanitizeFileViews(value: unknown): EditorViewState[] {
  const raw = value && typeof value === "object" ? (value as { files?: unknown }).files : undefined;
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, EditorViewState>();
  for (const entry of raw) {
    const view = sanitizeEditorView(entry);
    if (!view || isEmptyView(view)) continue;
    const key = fileViewKey(view.path);
    byKey.delete(key);
    byKey.set(key, view);
  }
  return Array.from(byKey.values()).slice(-MAX_FILE_VIEWS);
}

/** A record that sets nothing: only the path. */
function isEmptyView(view: EditorViewState): boolean {
  return Object.keys(view).every((key) => key === "path");
}

export function recallFileView(files: EditorViewState[], path: string): EditorViewState | undefined {
  const key = fileViewKey(path);
  for (let i = files.length - 1; i >= 0; i -= 1) {
    if (fileViewKey(files[i].path) === key) return files[i];
  }
  return undefined;
}

/**
 * `files` with `view` as the file's record, set last; the oldest drop past
 * MAX_FILE_VIEWS. A record that sets nothing removes the file's. `files`
 * itself when nothing changes.
 */
export function rememberFileView(files: EditorViewState[], value: EditorViewState): EditorViewState[] {
  const view = sanitizeEditorView(value);
  if (!view) return files;
  const key = fileViewKey(view.path);
  const last = files[files.length - 1];
  const empty = isEmptyView(view);
  if (!empty && last && fileViewKey(last.path) === key && JSON.stringify(last) === JSON.stringify(view)) return files;
  const rest = files.filter((file) => fileViewKey(file.path) !== key);
  if (empty) return rest.length === files.length ? files : rest;
  return [...rest, view].slice(-MAX_FILE_VIEWS);
}

/**
 * The views of the files whose editor tab is in `before` and no longer in
 * `after` (closed, or a preview tab taken over for another file). A pane
 * only sends a change when something moves, so a tab set before this
 * version, or while remembering was off, would otherwise close without its
 * view reaching the store.
 */
export function viewsLeaving(before: readonly Tab[], after: readonly Tab[]): EditorViewState[] {
  const stays = new Set(after.flatMap((tab) => (tab.kind === "editor" ? [`${tab.id}\n${tab.path}`] : [])));
  return before.flatMap((tab) =>
    tab.kind === "editor" && tab.view?.path === tab.path && !stays.has(`${tab.id}\n${tab.path}`)
      ? [tab.view]
      : [],
  );
}

export interface FileViewMemory {
  /** The file's record, when remembering is on. */
  recall: (path: string) => EditorViewState | undefined;
  /** Keeps `view` as its file's record, when remembering is on. */
  remember: (view: EditorViewState) => void;
  /** Drops every record (remembering was turned off). */
  forget: () => void;
}

type FileViewStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function createFileViewMemory(storage: FileViewStorage, enabled: () => boolean): FileViewMemory {
  const read = (): EditorViewState[] => {
    try {
      return sanitizeFileViews(JSON.parse(storage.getItem(FILE_VIEWS_STORAGE_KEY) ?? "null"));
    } catch {
      return [];
    }
  };
  return {
    recall: (path) => (enabled() ? recallFileView(read(), path) : undefined),
    remember: (view) => {
      if (!enabled()) return;
      const files = read();
      const next = rememberFileView(files, view);
      if (next === files) return;
      try {
        storage.setItem(FILE_VIEWS_STORAGE_KEY, JSON.stringify({ version: 1, files: next }));
      } catch {
        // A full storage keeps the records it has; the tab still keeps its own.
      }
    },
    forget: () => {
      try {
        storage.removeItem(FILE_VIEWS_STORAGE_KEY);
      } catch {
        // Nothing to forget.
      }
    },
  };
}

/**
 * The mode a file opens in when nothing was set for it: Markdown in Edit and
 * HTML or SVG in Preview ("auto", as before the setting), or the choice for
 * both. A CSV opens in its table either way.
 */
export function firstOpenMode(kind: "markdown" | "markup" | "csv" | "other", choice: MarkupOpenMode): EditorViewMode {
  if (kind === "csv") return "preview";
  if (kind === "other") return "edit";
  if (choice === "preview" || choice === "edit") return choice;
  return kind === "markup" ? "preview" : "edit";
}
