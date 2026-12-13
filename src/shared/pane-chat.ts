import type { PublicAgentRuntime } from "./agent-patterns";
import type { SessionTranscriptMessage } from "./session-search";
import type { RuntimeState } from "./types";

export interface PaneChatTarget {
  paneId: string;
  runtime: PublicAgentRuntime;
  sessionId: string | null;
  revision?: number;
}

export interface PaneChatSnapshot {
  messages: SessionTranscriptMessage[];
  /** Equal to the requested revision when the renderer already has these messages. */
  revision?: number;
  state: RuntimeState;
  activity: string | null;
  /** The exact PTY, foreground process and session observed together. */
  identity: string | null;
  refusal: string | null;
}

export type PaneChatAction = PaneChatTarget & { identity: string } & (
  | { kind: "send"; text: string }
  | { kind: "command"; text: string }
  | { kind: "stop" }
  /** Confirm the latest Codex prompt in Chat, or open Claude's native picker. */
  | { kind: "rewind"; revision: number }
);
