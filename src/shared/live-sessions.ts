// Every agent session running in a terminal pane, across workspaces, for
// session.list_all (codara_session_list_all): what a caller reads before it
// names a session, for example the target of a relayed message. Built from the
// same per-pane activity and placement as the rail's Agents view
// (agent-board.ts), so a session reads here as it does in the rail. Pure, so
// scripts/test-live-sessions.cjs loads it without the app.

import { agentBoardLine, agentBoardRuntimeLabel, terminalAgentPlacement, type TerminalAgentActivity } from "./agent-board";
import { parseTabLink, tabLinkIn } from "./tab-links";
import type { RuntimeState } from "./types";

export type LiveSessionState = "working" | "needs_you" | "idle" | "done";

export interface LiveSession {
  /** The pane id: what session.relay takes as its target. */
  id: string;
  title: string;
  workspaceId: string;
  workspace: string;
  runtime: string;
  state: LiveSessionState;
  /** When the session entered its state, ISO 8601; null when unknown. */
  lastActivity: string | null;
}

export const LIVE_SESSION_LIST_LIMIT = 100;
const TITLE_MAX = 120;

const STATE_ORDER: Record<LiveSessionState, number> = { needs_you: 0, working: 1, done: 2, idle: 3 };

/** The rail's bucket, with a finished turn ("done") told apart from a quiet prompt. */
export function liveSessionState(state: RuntimeState): LiveSessionState {
  const bucket = terminalAgentPlacement(state).bucket;
  if (bucket === "needs-you") return "needs_you";
  if (bucket === "working") return "working";
  return state === "done" ? "done" : "idle";
}

/**
 * Sessions whose workspace still exists: needs_you first, then working, done
 * and idle, the latest activity first within each.
 */
export function buildLiveSessions(
  activity: readonly TerminalAgentActivity[],
  workspaces: readonly { id: string; name: string }[],
): LiveSession[] {
  const names = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
  const out: LiveSession[] = [];
  for (const entry of activity) {
    const workspace = names.get(entry.workspaceId);
    if (workspace === undefined) continue;
    out.push({
      id: entry.paneId,
      title: agentBoardLine(entry.tabTitle, TITLE_MAX) || agentBoardRuntimeLabel(entry.runtime),
      workspaceId: entry.workspaceId,
      workspace,
      runtime: entry.runtime,
      state: liveSessionState(entry.state),
      lastActivity: entry.stateSince > 0 ? new Date(entry.stateSince).toISOString() : null,
    });
  }
  out.sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      (b.lastActivity ?? "").localeCompare(a.lastActivity ?? "") ||
      a.id.localeCompare(b.id),
  );
  return out.slice(0, LIVE_SESSION_LIST_LIMIT);
}

/** A pane of an open tab, as the session tools resolve a tab link against it. */
export interface SessionTabPane {
  paneId: string;
  workspaceId: string;
  tabId: string;
  title: string;
  /** The agent running in it now; null for a shell or an agent that exited. */
  runtime: string | null;
}

/**
 * What a session tool's target names: a pane id to use as is (`plain`, also
 * for an id nobody knows, which the tool refuses its own way), the one agent
 * pane of the tab a codara://tab link or a tab id names, or why it names none.
 */
export type SessionTargetRef = { kind: "plain" } | { kind: "pane"; paneId: string } | { kind: "refused"; error: string };

const BARE_TAB_ID = /^[A-Za-z0-9_.:-]{1,120}$/;
const SESSION_LIST_HINT = "codara_session_list_all lists the live sessions";

/** An inbox link names exactly one agent, in the workspace the sender may write to. */
export function resolveInboxTab(
  link: string,
  workspaceId: string,
  activity: readonly Pick<TerminalAgentActivity, "workspaceId" | "tabId" | "paneId" | "tabTitle" | "runtime">[],
): string | undefined {
  if (!/^codara:/i.test(link.trim())) return undefined;
  const panes = activity.filter(pane => pane.workspaceId === workspaceId)
    .map(({ workspaceId, tabId, paneId, tabTitle, runtime }) => ({ workspaceId, tabId, paneId, title: tabTitle, runtime }));
  const target = resolveSessionTarget(link, panes);
  return target.kind === "pane" ? target.paneId : undefined;
}

function describePane(pane: SessionTabPane): string {
  const title = agentBoardLine(pane.title, 60);
  const runtime = pane.runtime ? agentBoardRuntimeLabel(pane.runtime as TerminalAgentActivity["runtime"]) : "no agent";
  return `${pane.paneId} (${runtime}${title ? `, "${title}"` : ""})`;
}

/**
 * The agent session a target names when it is a tab link or a tab id. A
 * guess from a shared id prefix can name the wrong session, so a tab with no
 * agent or several is refused with what it holds, never picked from.
 */
export function resolveSessionTarget(raw: string, panes: readonly SessionTabPane[]): SessionTargetRef {
  const text = raw.trim();
  let workspaceId: string | null = null;
  let tabId: string;
  const link = tabLinkIn(text);
  if (link || /^codara:/i.test(text)) {
    const ref = parseTabLink(link);
    if (!ref) return { kind: "refused", error: `that is not a codara://tab link Codara can read; copy the tab's link again, or ${SESSION_LIST_HINT}` };
    if (ref.kind === "group") {
      return { kind: "refused", error: `a group link names several tabs; pass one tab's codara://tab link, or a session id (${SESSION_LIST_HINT})` };
    }
    workspaceId = ref.workspaceId;
    tabId = ref.id;
    if (ref.paneId) panes = panes.filter((pane) => pane.paneId === ref.paneId);
  } else {
    if (panes.some((pane) => pane.paneId === text)) return { kind: "plain" };
    if (!BARE_TAB_ID.test(text) || !panes.some((pane) => pane.tabId === text)) return { kind: "plain" };
    tabId = text;
  }
  const inTab = panes.filter((pane) => pane.tabId === tabId && (workspaceId === null || pane.workspaceId === workspaceId));
  if (inTab.length === 0) return { kind: "refused", error: `no open tab has that link; it may have closed (${SESSION_LIST_HINT})` };
  const agents = inTab.filter((pane) => pane.runtime !== null);
  if (agents.length === 1) return { kind: "pane", paneId: agents[0].paneId };
  const held = inTab.map(describePane).join("; ");
  return {
    kind: "refused",
    error:
      agents.length === 0
        ? `no agent session runs in that tab, which holds: ${held}`
        : `that tab holds ${agents.length} agent sessions; pass the pane id of the one you mean: ${held}`,
  };
}
