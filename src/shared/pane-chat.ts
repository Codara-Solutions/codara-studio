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
  status: AgentSessionStatus;
  summary: string;
  /** Only open a tab still present in the parent's workspace. */
  tabId?: string;
  workspace?: string;
}

export interface PaneChatSnapshot {
  messages: SessionTranscriptMessage[];
  /** Direct sessions can change while the parent's transcript stays still. */
  children?: PaneChatChild[];
  /** Equal to the requested revision when the renderer already has these messages. */
  revision?: number;
  state: RuntimeState;
  /** Codex alone can restore the native attachment along with its caption. */
  lastPromptHasImage?: boolean;
  activity: string | null;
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
