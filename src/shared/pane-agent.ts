import type { PublicAgentRuntime } from "./agent-patterns";
import type { AgentSessionRuntime, AgentSessionStatus } from "./agent-sessions";
import type { SessionTranscriptMessage } from "./session-search";
import type { AgentEffortLevel, RuntimeState } from "./types";

export interface PaneAgentTarget {
  paneId: string;
  runtime: PublicAgentRuntime;
  sessionId: string | null;
  /** The closed subagent menu needs only titles and statuses. */
  summaries?: boolean;
}

export interface PaneAgentChild {
  id: string;
  runtime: AgentSessionRuntime;
  title: string;
  status: AgentSessionStatus | "available";
  summary: string;
  /** Navigation requires a matching live tab and workspace. */
  tabId?: string;
  paneId?: string;
  workspaceId?: string;
  workspace?: string;
  model?: string;
  startedAt?: number;
  endedAt?: number;
  depth?: number;
  parent?: boolean;
  /** It has no tab: a panel beside its parent shows it. */
  panel?: true;
}

export interface PaneAgentDelegate {
  target: PaneAgentTarget;
  /** A conversation-scoped inbox address obtained when opening the form. */
  identity: string;
  runtime: AgentSessionRuntime;
  model?: string;
  effort?: AgentEffortLevel;
  brief: string;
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
