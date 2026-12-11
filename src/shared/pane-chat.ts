import type { PublicAgentRuntime } from "./agent-patterns";
import type { SessionTranscriptMessage } from "./session-search";
import type { RuntimeState } from "./types";

export interface PaneChatTarget {
  paneId: string;
  runtime: PublicAgentRuntime;
  sessionId: string | null;
}

export interface PaneChatSnapshot {
  messages: SessionTranscriptMessage[];
  state: RuntimeState;
  activity: string | null;
  /** The exact PTY, foreground process and session observed together. */
  identity: string | null;
  refusal: string | null;
}

export type PaneChatAction = PaneChatTarget & { identity: string } & (
  | { kind: "send"; text: string }
  | { kind: "stop" }
);
