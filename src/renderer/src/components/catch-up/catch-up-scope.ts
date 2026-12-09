// Whose thread the Catch-up panel shows (DESIGN.md, "Catch-up panel"): the
// agent session in the focused pane, and nothing of any other. When the
// focused tab holds no agent (an editor, a browser, a shell), the agent pane
// focused last in this workspace stays shown, named in the header. Kept
// apart from React so scripts/test-catch-up-notes.cjs runs it without the app.

import type { CatchUpLive, CatchUpPane } from "@shared/catch-up";

export interface CatchUpScope {
  /** The pane shown, or null when no agent pane was focused yet. */
  session: { paneId: string; name: string; fallback: boolean } | null;
  pane: CatchUpPane | null;
  live: CatchUpLive[];
}

const paneKey = (paneId: string) => `pane:${paneId}`;

/** Whether a pane holds an agent session: it has notes of its own or an agent line. */
export function catchUpHoldsSession(panes: readonly CatchUpPane[], live: readonly { key: string }[], agentPanes: ReadonlySet<string>, paneId: string | null): boolean {
  if (!paneId) return false;
  return panes.some((pane) => pane.paneId === paneId) || agentPanes.has(paneId) || live.some((entry) => entry.key === paneKey(paneId));
}

/**
 * The pane the panel shows: the focused one when it holds a session, else
 * `remembered`, the agent pane focused last in this workspace, while it still
 * holds one. `names` gives an agent line's name by pane.
 */
export function catchUpScope(
  panes: readonly CatchUpPane[],
  live: readonly CatchUpLive[],
  focused: string | null,
  remembered: string | null,
  names: ReadonlyMap<string, string>,
): CatchUpScope {
  const agentPanes = new Set(names.keys());
  const holds = (paneId: string | null) => catchUpHoldsSession(panes, live, agentPanes, paneId);
  const paneId = holds(focused) ? focused : holds(remembered) ? remembered : null;
  if (!paneId) return { session: null, pane: null, live: [] };
  const pane = panes.find((entry) => entry.paneId === paneId) ?? null;
  return {
    session: { paneId, name: names.get(paneId) || pane?.title || "Agent", fallback: paneId !== focused },
    pane,
    live: live.filter((entry) => entry.key === paneKey(paneId)),
  };
}
