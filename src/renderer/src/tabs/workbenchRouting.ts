// Pure routing decisions for the workspace workbench: which tab is effectively
// active, and which tabs the strip shows. Extracted from App.tsx so they are
// unit-testable (scripts/test-workbench-routing.cjs) without mounting the app.

import { buildDockIndex } from "./dock";
import type { Tab, TabId } from "./types";

// The run a worker terminal tab belongs to.
export function runOwnedTabRunId(tab: Tab): string | null {
  return tab.kind === "terminal" && tab.scope?.kind === "workers" ? tab.scope.runId : null;
}

/**
 * The tab the workbench actually renders as active. The stored activeId wins
 * while it points at a visible tab; otherwise fall back to the first tab.
 * Null means nothing eligible and the caller renders the empty workbench.
 */
export function resolveEffectiveActiveId(
  activeId: TabId | null,
  visibleTabs: readonly Tab[],
): TabId | null {
  if (activeId && visibleTabs.some((tab) => tab.id === activeId)) return activeId;
  return visibleTabs[0]?.id ?? null;
}

// A docked page belongs to its host split: it gets no tab in the strip and no
// shortcut of its own.
export function workspaceStripTabs(visibleTabs: Tab[], dockIndex = buildDockIndex(visibleTabs)): Tab[] {
  return visibleTabs.filter((tab) =>
    tab.kind !== "chat" && !dockIndex.has(tab.id),
  );
}

export function tabShortcutTarget(
  visibleTabs: Tab[],
  activeId: TabId | null,
  position: number | "next" | "previous",
): TabId | null {
  const strip = workspaceStripTabs(visibleTabs).filter((tab) => !tab.group?.collapsed);
  if (typeof position === "number") return strip[position - 1]?.id ?? null;
  const index = strip.findIndex((tab) => tab.id === activeId);
  if (index < 0) return (position === "next" ? strip[0] : strip.at(-1))?.id ?? null;
  if (strip.length === 1) return null;
  const delta = position === "next" ? 1 : -1;
  return strip[(index + delta + strip.length) % strip.length].id;
}
