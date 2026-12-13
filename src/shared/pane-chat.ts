import type { PaneChatFile } from "./pane-chat-files";
import type { PublicAgentRuntime } from "./agent-patterns";
import type { AgentSessionRuntime, AgentSessionStatus } from "./agent-sessions";
import type { SessionTranscriptMessage } from "./session-search";
import type { RuntimeState } from "./types";

export const REMOTE_DELIVERY_UNKNOWN = "Delivery is unconfirmed. Check Terminal before repeating the message.";

export interface PaneChatTarget {
  paneId: string;
  remote?: boolean;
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
  /** Only open a tab still present in the parent's workspace. */
  tabId?: string;
  workspace?: string;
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
  remote?: {
    host: string;
    updated: number;
    stale: boolean;
    output?: string;
    usage?: string;
    question?: string;
    pending?: boolean;
    receipt?: string;
  };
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
