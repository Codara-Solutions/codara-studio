// What the Catch-up panel lists (DESIGN.md, "Catch-up panel"): the notes of
// the agent session in the focused pane, or, when that pane holds none,
// every session of the workspace. The open asks of the sessions it leaves
// out are counted for one quiet line, so nothing is hidden for good. Kept
// apart from React so scripts/test-catch-up-notes.cjs runs it without the app.

import { catchUpListedQuestions, type CatchUpLive, type CatchUpPane } from "@shared/catch-up";

export interface CatchUpScope {
  /** The focused pane's session, or null when every session is listed. */
  session: { paneId: string; name: string } | null;
  panes: CatchUpPane[];
  live: CatchUpLive[];
  /** The asks of the sessions not listed: their panes (asks only), their live prompts, and how many. */
  others: { panes: CatchUpPane[]; live: CatchUpLive[]; asks: number };
}

const paneKey = (paneId: string) => `pane:${paneId}`;

/**
 * The focused pane's session: `agentName` is its agent line's name, null
 * when the pane has none. A pane holds a session when it has an agent line
 * or notes of its own.
 */
export function catchUpScopeSession(
  panes: readonly CatchUpPane[],
  activePaneId: string | null,
  agentName: string | null,
): { paneId: string; name: string } | null {
  if (!activePaneId) return null;
  const own = panes.find((pane) => pane.paneId === activePaneId);
  if (!own && agentName === null) return null;
  return { paneId: activePaneId, name: agentName || own?.title || "Agent" };
}

/** What is listed for `session` (null: every session), and the asks of the sessions left out. */
export function catchUpScope(panes: readonly CatchUpPane[], live: readonly CatchUpLive[], session: { paneId: string; name: string } | null): CatchUpScope {
  if (!session) return { session: null, panes: [...panes], live: [...live], others: { panes: [], live: [], asks: 0 } };
  const key = paneKey(session.paneId);
  const otherPanes = panes
    .filter((pane) => pane.paneId !== session.paneId)
    .map((pane) => ({ ...pane, questions: catchUpListedQuestions(pane), finished: [], running: [], asked: [] }))
    .filter((pane) => pane.questions.length > 0);
  const otherLive = live.filter((entry) => entry.key !== key && entry.kind === "asking" && entry.target);
  return {
    session,
    panes: panes.filter((pane) => pane.paneId === session.paneId),
    live: live.filter((entry) => entry.key === key),
    others: {
      panes: otherPanes,
      live: otherLive,
      asks: otherPanes.reduce((sum, pane) => sum + pane.questions.length, 0) + otherLive.length,
    },
  };
}

export function catchUpOthersText(asks: number): string {
  return `${asks} ask${asks === 1 ? "" : "s"} in other sessions`;
}
