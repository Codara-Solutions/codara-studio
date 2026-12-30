import type { PublicAgentRuntime } from "./agent-patterns";
import { agentSessionLive, type AgentSessionRuntime, type AgentSessionStatus, type ChatChild } from "./agent-sessions";
import type { SessionTranscriptMessage } from "./session-search";
import type { RuntimeState } from "./types";

export interface PaneAgentTarget {
  paneId: string;
  runtime: PublicAgentRuntime;
  sessionId: string | null;
  /** False while the subagent menu is closed: only titles and statuses, and nothing that needs another look at a process. */
  summaries?: boolean;
}

export interface PaneAgentChild {
  id: string;
  runtime: AgentSessionRuntime;
  title: string;
  status: AgentSessionStatus | "available";
  summary: string;
  /** What it does now, while it works. */
  activity?: string;
  /** Navigation requires a matching live tab and workspace. */
  tabId?: string;
  paneId?: string;
  workspaceId?: string;
  workspace?: string;
  model?: string;
  effort?: string;
  startedAt?: number;
  endedAt?: number;
  depth?: number;
  parent?: boolean;
  /** It has no tab: a panel beside its parent shows it. */
  panel?: true;
  canStop?: true;
  /** Stopped before it answered. */
  stopped?: true;
}

/** Ended ones listed for one agent. Studio keeps 200 sessions in all, for 30 days. */
export const ENDED_AGENTS_MAX = 50;

export const agentAtWork = (row: PaneAgentChild): boolean => !row.parent && row.status !== "available" && agentSessionLive(row.status);

/** Those that finished, failed, were stopped or closed, newest first. */
export function endedAgents(rows: readonly PaneAgentChild[]): PaneAgentChild[] {
  const at = (row: PaneAgentChild): number => row.endedAt ?? row.startedAt ?? 0;
  return rows.filter((row) => !row.parent && !agentAtWork(row)).sort((a, b) => at(b) - at(a)).slice(0, ENDED_AGENTS_MAX);
}

/** A session as a row of the subagent list. */
export function sessionRow(child: ChatChild): PaneAgentChild {
  return {
    id: child.id, runtime: child.runtime, title: child.title, status: child.status, summary: child.status === "needs_you" ? child.detail ?? "" : "",
    startedAt: child.promptAt, ...(child.model ? { model: child.model } : {}), ...(child.effort ? { effort: child.effort } : {}), ...(child.endedAt ? { endedAt: child.endedAt } : {}),
    ...(child.workspace ? { workspace: child.workspace } : {}), ...(child.panel ? { panel: true } : {}), ...child.place,
    ...(child.canStop ? { canStop: true } : {}), ...(child.stopped ? { stopped: true } : {}),
    ...(child.status === "working" && child.activity ? { activity: child.activity } : {}),
  };
}

/** What an agent on another machine last said, for Catch-up. */
export interface RemoteAgentBrief {
  host: string;
  updated: number;
  stale: boolean;
  /** The end of its screen, when no transcript could be read. */
  output?: string;
  usage?: string;
  question?: string;
  state: RuntimeState;
  messages: SessionTranscriptMessage[];
}
