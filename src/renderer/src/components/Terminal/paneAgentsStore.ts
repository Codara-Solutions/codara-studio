import { useSyncExternalStore } from "react";
import type { PaneAgentChild, PaneAgentTarget } from "@shared/pane-agent";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { openSubagent } from "../../lib/subagentPanels";

// The subagents each shown pane last listed. Their
// menu shows them; the Catch-up panel shows the same rows without a second poll.

const NONE: readonly PaneAgentChild[] = [];
const rows = new Map<string, readonly PaneAgentChild[]>();
const parents = new Map<string, PaneAgentTarget>();
const listeners = new Set<() => void>();

export function sameChildren(a: readonly PaneAgentChild[], b: readonly PaneAgentChild[]): boolean {
  return a === b || a.length === b.length && a.every((row, i) => {
    const next = b[i];
    return row.id === next.id && row.parent === next.parent && row.status === next.status && row.runtime === next.runtime && row.title === next.title &&
      row.summary === next.summary && row.activity === next.activity && row.tabId === next.tabId && row.workspace === next.workspace &&
      row.paneId === next.paneId && row.workspaceId === next.workspaceId && row.depth === next.depth && row.model === next.model && row.effort === next.effort &&
      row.startedAt === next.startedAt && row.endedAt === next.endedAt && row.panel === next.panel &&
      row.canStop === next.canStop && row.stopped === next.stopped;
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
  if (parent) showPanel(parent, id);
}

const showPanel = (parent: PaneAgentTarget, id: string): void =>
  id.startsWith("native-") ? openSubagent(parent, id.slice(7), { native: true }) : openSubagent(parent, id);

/** Opens a listed subagent where it is: in the panel, or in its own tab. */
export function openAgentRow(parent: PaneAgentTarget, { id, panel, workspaceId, tabId, paneId }: PaneAgentChild): void {
  if (panel) showPanel(parent, id);
  else if (workspaceId && tabId && paneId) getAgentBoardSources().navigate?.({ type: "terminal", workspaceId, tabId, paneId });
}
