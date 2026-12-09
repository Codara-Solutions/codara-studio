import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ViewerMemory } from "../components/viewerMemory";
import { holdEditorView, sanitizeScroll, type EditorViewScroll, type EditorViewSurface } from "./editorView";

// What a person set in a diff, review, Automations or Usage tab: those stacks
// draw a tab only while its workspace is on screen, so a workspace switch
// unmounts it. As for a file tab (EditorTab.view, editorView.ts), the record
// rides on the tab itself, which useTabs keeps per workspace.
//
// `scope` names what the record was set for (the repository of a diff, the
// workspace of the Automations page): a surface showing something else, as
// during the render where the workspace changes before its tabs do, reads
// nothing and starts its own record.
export interface ScopedTabView {
  scope: string;
}

export type TabViewPatch<V extends ScopedTabView> = Partial<Omit<V, "scope">>;

/**
 * `current` with `patch` applied for `scope`; `current` itself when nothing
 * changes, so a repeated save does not re-render the tab strip.
 */
export function mergeTabView<V extends ScopedTabView>(current: V | undefined, scope: string, patch: TabViewPatch<V>): V {
  const base = current && current.scope === scope ? current : ({ scope } as V);
  const next = { ...base, ...patch, scope } as V;
  for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
    if (patch[key] === undefined) delete (next as Record<string, unknown>)[key as string];
  }
  return current && JSON.stringify(current) === JSON.stringify(next) ? current : next;
}

export interface TabViewMemory<V extends ScopedTabView> {
  /** The record for this scope, with what still waits here. */
  read: () => V | undefined;
  /** Kept here while the person works (a scroll, typed text), written when the tab is left. */
  hold: (patch: TabViewPatch<V>) => void;
  /** Written to the tab at once (a click). */
  write: (patch: TabViewPatch<V>) => void;
}

/**
 * The memory of one tab's surface. As in EditorPane, a held change is not
 * written while someone works, since each write re-renders the app and saves
 * the layout again: it goes to the tab when the surface is hidden or unmounts,
 * the window loses focus or is hidden, or the quit or sleep save takes it.
 */
export function useTabViewMemory<V extends ScopedTabView>({
  scope,
  view,
  save,
  active,
}: {
  scope: string;
  view: V | undefined;
  save: ((scope: string, patch: TabViewPatch<V>) => void) | undefined;
  active: boolean;
}): TabViewMemory<V> {
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const viewRef = useRef(view);
  viewRef.current = view;
  const saveRef = useRef(save);
  saveRef.current = save;
  const pending = useRef<{ scope: string; patch: TabViewPatch<V> } | null>(null);
  const flush = useCallback(() => {
    const held = pending.current;
    pending.current = null;
    if (held) saveRef.current?.(held.scope, held.patch);
  }, []);
  const memory = useMemo<TabViewMemory<V>>(() => {
    const hold = (patch: TabViewPatch<V>) => {
      const current = scopeRef.current;
      if (pending.current && pending.current.scope !== current) flush();
      pending.current = { scope: current, patch: { ...pending.current?.patch, ...patch } };
    };
    return {
      read: () => {
        const current = scopeRef.current;
        const saved = viewRef.current?.scope === current ? viewRef.current : undefined;
        const held = pending.current?.scope === current ? pending.current.patch : undefined;
        // A plain spread: this runs on every scroll event, and mergeTabView
        // compares whole records (a review tab holds up to 2000 folded paths).
        return held ? ({ ...saved, ...held, scope: current } as V) : saved;
      },
      hold,
      write: (patch) => {
        hold(patch);
        flush();
      },
    };
  }, [flush]);
  useEffect(() => {
    if (!active) flush();
  }, [active, flush]);
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("blur", flush);
    document.addEventListener("visibilitychange", onHidden);
    const release = holdEditorView(flush);
    return () => {
      window.removeEventListener("blur", flush);
      document.removeEventListener("visibilitychange", onHidden);
      release();
      flush();
    };
  }, [flush]);
  return memory;
}

export interface ScrollTabView extends ScopedTabView {
  scroll?: Partial<Record<EditorViewSurface, EditorViewScroll>>;
}

/** Folded files kept for a review, at most. */
export const MAX_COLLAPSED_FILES = 2000;

// A diff tab comes back from the saved layout, which anyone can edit: only a
// well-formed record is kept, field by field.
export function sanitizeDiffTabView(value: unknown): { scope: string; scroll?: { preview: EditorViewScroll }; collapsed?: string[] } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.scope !== "string" || !raw.scope) return undefined;
  const preview = sanitizeScroll((raw.scroll as Record<string, unknown> | undefined)?.preview);
  const collapsed = Array.isArray(raw.collapsed)
    ? raw.collapsed.filter((path): path is string => typeof path === "string").slice(0, MAX_COLLAPSED_FILES)
    : [];
  return {
    scope: raw.scope,
    ...(preview ? { scroll: { preview } } : {}),
    ...(collapsed.length ? { collapsed } : {}),
  };
}

/** The tab's scroll as a viewer memory, for useScrollMemory (viewerMemory.ts). */
export function useTabScrollMemory<V extends ScrollTabView>(memory: TabViewMemory<V>): ViewerMemory {
  return useMemo<ViewerMemory>(
    () => ({
      read: () => {
        const view = memory.read();
        return view?.scroll ? { path: view.scope, scroll: view.scroll } : undefined;
      },
      save: (patch) => {
        if (patch.scroll) memory.hold({ scroll: { ...memory.read()?.scroll, ...patch.scroll } } as TabViewPatch<V>);
      },
    }),
    [memory],
  );
}

// The Automations and Usage pages do not come back after a restart
// (loadPersisted drops their tabs), so their record is for this run only: a
// half-typed automation (a pasted token, a curl header) never reaches disk.
const RUN_ONLY_VIEW_KINDS: ReadonlySet<string> = new Set(["automations", "usage"]);

/** Whether a tab of this kind keeps its view in the saved layout. */
export function savesTabView(kind: string): boolean {
  return !RUN_ONLY_VIEW_KINDS.has(kind);
}

/** `tabs` as the saved layout holds them: no run-only view. `tabs` itself when none has one. */
export function withoutRunOnlyTabViews<T extends { kind: string }>(tabs: T[]): T[] {
  let changed = false;
  const next = tabs.map((tab) => {
    if (savesTabView(tab.kind) || !("view" in tab)) return tab;
    changed = true;
    const copy = { ...tab } as T & { view?: unknown };
    delete copy.view;
    return copy as T;
  });
  return changed ? next : tabs;
}

/** A diff as loaded, with the load it answers (see diffLoadKey). */
export interface LoadedDiff<D> {
  scope: string;
  key: string;
  diff: D;
}

/** What a diff load depends on: a change to any of them makes the diff on screen old. */
export function diffLoadKey(scope: string, gitVersion: number, untracked: boolean): string {
  return JSON.stringify([scope, gitVersion, untracked]);
}

/**
 * The diff to show for `scope`. A reload of the same diff keeps the old one on
 * screen (the place being read does not jump), but marked `refreshing`, so no
 * stage, unstage, discard or resolve acts on hunks that may no longer exist.
 * Another diff (file, side, repository) shows nothing until its own lands.
 */
export function shownDiff<D>(loaded: LoadedDiff<D> | null, scope: string, key: string): { diff: D | null; refreshing: boolean } {
  if (!loaded || loaded.scope !== scope) return { diff: null, refreshing: false };
  return { diff: loaded.diff, refreshing: loaded.key !== key };
}
