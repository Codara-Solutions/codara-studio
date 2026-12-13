import type { PaneChatFile } from "./pane-chat-files";
import type { PublicAgentRuntime } from "./agent-patterns";
import type { AgentSessionRuntime, AgentSessionStatus } from "./agent-sessions";
import type { SessionTranscriptMessage } from "./session-search";
import type { RuntimeState } from "./types";

export interface PaneChatTarget {
  paneId: string;
  runtime: PublicAgentRuntime;
  sessionId: string | null;
  revision?: number;
}

export interface PaneChatChild {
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
}

export interface PaneChatDelegate {
  target: PaneChatTarget;
  /** A conversation-scoped inbox address obtained when opening the form. */
  identity: string;
  runtime: AgentSessionRuntime;
  model?: string;
  brief: string;
}

export interface PaneChatStep {
  id: string;
  kind: "command" | "read" | "edit" | "search" | "tool";
  title: string;
  detail?: string;
  output?: string;
  at?: number;
  durationMs?: number;
  /** An unmatched call is only running while its pane is busy. */
  status: "running" | "done" | "error" | "unknown";
  /** Index of the most recent visible message when this call started. */
  after?: number;
}

export interface PaneChatTurn {
  /** Index of the user message in this revision of messages. */
  index: number;
  steps: PaneChatStep[];
  files?: PaneChatFile[];
}

export interface PaneChatSnapshot {
  messages: SessionTranscriptMessage[];
  /** Sent with messages, omitted when the renderer already has this revision. */
  turns?: PaneChatTurn[];
  /** Equal to the requested revision when the renderer already has these messages. */
  revision?: number;
  state: RuntimeState;
  /** Codex alone can restore the native attachment along with its caption. */
  lastPromptHasImage?: boolean;
  activity: string | null;
  turnStartedAt?: number;
  /** The exact PTY, foreground process and session observed together. */
  identity: string | null;
  refusal: string | null;
  /** After the user interacts with a native picker, Chat must not append to a restored draft. */
  rewindInput?: number;
}

export type PaneChatAction = PaneChatTarget & { identity: string } & (
  | { kind: "send"; text: string; images?: Uint8Array[] }
  | { kind: "command"; text: string }
  | { kind: "stop" }
  /** Confirm the latest Codex prompt in Chat, or open the CLI's native picker. */
  | { kind: "rewind"; revision: number }
  | { kind: "finish-rewind"; input: number }
);
