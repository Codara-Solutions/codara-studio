// Pure routing decisions for the workspace workbench: which tab is effectively
// active, and which top-strip pill should carry the highlight. Extracted from
// App.tsx so the two-chat routing rules are unit-testable
// (scripts/test-workbench-routing.cjs) without mounting the whole app.

import { buildDockIndex } from "./dock";
import type { Tab, TabId } from "./types";
import { isRunOwnedTab } from "./types";

// Keyboard cycling can reach another run's Runs canvas. Only its owning
// chat's inner strip should follow; browsers have independent workspace tabs.
export function runOwnedTabRunId(tab: Tab): string | null {
  if (tab.kind === "terminal" && tab.scope?.kind === "workers") return tab.scope.runId;
  if (tab.kind === "runs") return tab.runId;
  return null;
}

/**
 * The tab the workbench actually renders as active. The stored activeId wins
 * while it points at a visible tab; otherwise fall back to the first tab that
 * is not run-owned. Workers and Runs depend on their owning chat for
 * navigation, so promoting one whose chat is closed could strand the user.
 * Null means nothing eligible and the caller renders the empty workbench.
 */
export function resolveEffectiveActiveId(
  activeId: TabId | null,
  visibleTabs: readonly Tab[],
): TabId | null {
  if (activeId && visibleTabs.some((tab) => tab.id === activeId)) return activeId;
  return visibleTabs.find((tab) => !isRunOwnedTab(tab))?.id ?? null;
}

// A plan owns its workers. A docked page belongs to its host split.
// Neither gets a separate tab in the strip or a separate shortcut.
export function workspaceStripTabs(visibleTabs: Tab[], dockIndex = buildDockIndex(visibleTabs)): Tab[] {
  return visibleTabs.filter((tab) =>
    tab.kind !== "chat" && (tab.kind === "runs" || !isRunOwnedTab(tab)) && !dockIndex.has(tab.id),
  );
}

// Workers highlight the plan they belong to. A strip with chat tabs instead
// of plan tabs keeps the corresponding chat selected.
export function resolveTopStripActiveId(
  effectiveActiveId: TabId | null,
  visibleTabs: readonly Tab[],
  topStripTabs: readonly Tab[],
): TabId | null {
  if (!effectiveActiveId) return null;
  const active = visibleTabs.find((tab) => tab.id === effectiveActiveId);
  if (active && isRunOwnedTab(active)) {
    const owningRunId = runOwnedTabRunId(active);
    const plan = topStripTabs.find((tab) => tab.kind === "runs" && tab.runId === owningRunId);
    if (plan) return plan.id;
    const chatTab =
      (owningRunId
        ? topStripTabs.find((tab) => tab.kind === "chat" && tab.id === owningRunId)
        : undefined) ?? topStripTabs.find((tab) => tab.kind === "chat");
    return chatTab?.id ?? null;
  }
  return effectiveActiveId;
}

export function tabShortcutTarget(
  visibleTabs: Tab[],
  activeId: TabId | null,
  position: number | "next" | "previous",
): TabId | null {
  const strip = workspaceStripTabs(visibleTabs).filter((tab) => !tab.group?.collapsed);
  if (typeof position === "number") return strip[position - 1]?.id ?? null;
  const selected = resolveTopStripActiveId(activeId, visibleTabs, strip);
  const index = strip.findIndex((tab) => tab.id === selected);
  if (index < 0) return (position === "next" ? strip[0] : strip.at(-1))?.id ?? null;
  if (strip.length === 1) return null;
  const delta = position === "next" ? 1 : -1;
  return strip[(index + delta + strip.length) % strip.length].id;
}
