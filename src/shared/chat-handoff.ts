import type { AgentSessionRuntime } from "./agent-sessions";

// Moving a session between Chat and Terminal: one side closes, its process is
// confirmed gone, then the other side opens it. This is the terminal side's
// part of window.spark (src/main/chat-engine/handoff.ts); Chat's own part is
// chatEngine.close().

/** What closing the terminal would cut off. The user accepts each one by id. */
export type TerminalReleaseRisk = "background" | "scheduled" | "subagent" | "programs" | "typed-text" | "inbox" | "new-conversation";

export interface TerminalReleaseRequest {
  paneId: string;
  runtime: AgentSessionRuntime;
  /** check: only answer. interrupt: end the running turn. stop: quit the agent. */
  action: "check" | "interrupt" | "stop";
  /** The conversation the pane names (Antigravity proves it holds this one). */
  conversationId?: string;
  /** No saved conversation was found, so Chat would start a new one. */
  startsNew?: boolean;
  accepted?: TerminalReleaseRisk[];
}

export type TerminalReleaseResult =
  | { ok: true }
  | { ok: false; kind: "busy"; waitingForUser: boolean }
  | { ok: false; kind: "confirm"; risks: { id: TerminalReleaseRisk; text: string }[] }
  | { ok: false; kind: "refused"; error: string };

/** `agent` is null when the process list could not be read. */
export interface TerminalOwner {
  pty: boolean;
  agent: boolean | null;
}

/** window.spark.chatHandoff */
export interface ChatHandoffApi {
  releaseTerminal(request: TerminalReleaseRequest): Promise<TerminalReleaseResult>;
  terminalOwner(paneId: string, runtime: AgentSessionRuntime): Promise<TerminalOwner>;
}
