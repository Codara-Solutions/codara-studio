import type { PaneChatFile } from "./pane-chat-files";
import type { PublicAgentRuntime } from "./agent-patterns";
import type { AgentSessionRuntime, AgentSessionStatus } from "./agent-sessions";
import type { SessionTranscriptMessage } from "./session-search";
import type { AgentEffortLevel, RuntimeState } from "./types";

export const REMOTE_DELIVERY_UNKNOWN = "Delivery is unconfirmed. Check Terminal before repeating the message.";

export interface PaneChatTarget {
  paneId: string;
  remote?: boolean;
  runtime: PublicAgentRuntime;
  sessionId: string | null;
  /** The saved session folder of a sleeping pane, which has no PTY to ask. */
  savedCwd?: string;
  revision?: number;
  incremental?: boolean;
  /** Opaque cursor issued for this revision. Omit for the live tail. */
  before?: number;
  /** The closed subagent menu needs only titles and statuses. */
  summaries?: boolean;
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
  effort?: AgentEffortLevel;
  brief: string;
}

export const COMPACTING_CONTEXT = "Compacting context";

export interface PaneChatStep {
  id: string;
  kind: "command" | "read" | "edit" | "search" | "tool" | "compact";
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
  earlier?: number;
  /** Prepend this slice of the requested revision before the new messages. */
  reuse?: { start: number; count: number };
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
  /** A CLI menu is open behind Chat. Chat can close it. */
  menu?: boolean;
}

/** Reuse only the live tail the request named, never a browsed page. */
export function mergePaneChat(
  prior: PaneChatSnapshot | null, next: PaneChatSnapshot | null,
): PaneChatSnapshot | null {
  if (!prior || !next || next.revision === undefined) return next;
  if (next.reuse) {
    const { start, count } = next.reuse;
    return { ...next, reuse: undefined, messages: prior.messages.slice(start, start + count).concat(next.messages) };
  }
  if (next.revision !== prior.revision) return next;
  if (next.state === prior.state && next.identity === prior.identity && next.rewindInput === prior.rewindInput && next.menu === prior.menu &&
      next.lastPromptHasImage === prior.lastPromptHasImage && next.refusal === prior.refusal &&
      next.turnStartedAt === prior.turnStartedAt && next.activity === prior.activity) return prior;
  return { ...next, messages: prior.messages, turns: prior.turns, earlier: prior.earlier };
}

export type PaneChatAction = PaneChatTarget & { identity: string } & (
  | { kind: "send"; text: string; images?: Uint8Array[]; imageOffsets?: number[] }
  | { kind: "command"; text: string }
  | { kind: "stop" }
  /** Confirm the latest Codex prompt in Chat, or open the CLI's native picker. */
  | { kind: "rewind"; revision: number }
  | { kind: "finish-rewind"; input: number }
  /** Close the CLI menu that holds the prompt, without choosing anything. */
  | { kind: "close-menu" }
);
