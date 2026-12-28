import { useSyncExternalStore } from "react";
import type { PaneAgentChild, PaneAgentTarget } from "@shared/pane-agent";
import { openSubagent } from "../../lib/subagentPanels";

// The subagents each shown pane last listed. Delegate reads them for its own
// menu; the Catch-up panel shows the same rows without a second poll.

const NONE: readonly PaneAgentChild[] = [];
const rows = new Map<string, readonly PaneAgentChild[]>();
const parents = new Map<string, PaneAgentTarget>();
const listeners = new Set<() => void>();

export function sameChildren(a: readonly PaneAgentChild[], b: readonly PaneAgentChild[]): boolean {
  return a === b || a.length === b.length && a.every((row, i) => {
    const next = b[i];
    return row.id === next.id && row.parent === next.parent && row.status === next.status && row.runtime === next.runtime && row.title === next.title &&
      row.summary === next.summary && row.tabId === next.tabId && row.workspace === next.workspace &&
      row.paneId === next.paneId && row.workspaceId === next.workspaceId && row.depth === next.depth && row.model === next.model &&
      row.startedAt === next.startedAt && row.endedAt === next.endedAt && row.panel === next.panel;
  });
}

export function publishPaneAgents(parent: PaneAgentTarget, next: readonly PaneAgentChild[]): void {
  const { paneId } = parent;
  if (next.length) parents.set(paneId, parent);
  else parents.delete(paneId);
  if (sameChildren(rows.get(paneId) ?? NONE, next)) return;
  if (next.length) rows.set(paneId, next);
  else rows.delete(paneId);
  for (const listener of listeners) listener();
}

export function usePaneAgents(paneId: string | null): readonly PaneAgentChild[] {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => (paneId && rows.get(paneId)) || NONE);
}

/** Shows a subagent without a tab in the panel beside the pane that listed it. */
export function openPaneAgent(paneId: string, id: string): void {
  const parent = parents.get(paneId);
  if (parent) openSubagent(parent, id);
}
