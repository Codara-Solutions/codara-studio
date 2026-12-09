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
        return held ? mergeTabView(saved, current, held) : saved;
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
