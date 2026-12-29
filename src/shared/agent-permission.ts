// What an agent may do without asking, carried from Chat to a terminal: when a
// chat moves there, and to every agent a chat starts.

import type { AgentSessionRuntime } from "./agent-sessions";
import type { ChatSnapshot } from "./chat-engine";

/**
 * What a session that comes from Chat may do without asking. It stays with the
 * pane (TerminalLeaf.agentPermission), so every start of its terminal keeps
 * it: a wake, a relaunch and a restart after a crash, not only the first.
 */
export interface AgentPermission {
  runtime: AgentSessionRuntime;
  /** The mode's id in Chat; absent when the agent named none. */
  mode?: string;
  /** The mode asks before it acts, so skipping permissions would widen it. */
  asksFirst?: boolean;
}

const CLAUDE_MODES: ReadonlySet<string> = new Set(["default", "acceptEdits", "plan", "auto", "dontAsk"]);
const ANTIGRAVITY_MODES: ReadonlySet<string> = new Set(["accept-edits", "auto", "plan"]);

/**
 * The flags that keep a permission in the terminal, in place of the
 * skip-permissions flag of Studio's own launches. Null means this agent's CLI
 * has none, and the user must accept that before the session moves. A mode this
 * build does not know gets the tightest flags, never the usual ones.
 */
export function permissionFlags({ runtime, mode, asksFirst }: AgentPermission): string | null {
  if (runtime === "claude") {
    if (mode && CLAUDE_MODES.has(mode)) return `--permission-mode ${mode}`;
    return asksFirst ? `--permission-mode ${mode ? "plan" : "default"}` : "--dangerously-skip-permissions";
  }
  if (runtime === "codex") {
    // The user's own config.toml decides.
    if (mode === "custom") return "";
    if (mode === "auto" || mode === "auto-review" || (!mode && asksFirst)) return "--ask-for-approval on-request --sandbox workspace-write";
    return mode === "read-only" || mode === "plan" || asksFirst ? "--ask-for-approval on-request --sandbox read-only" : "--yolo";
  }
  if (runtime === "grok") {
    if (mode === "default" || mode === "plan") return `--permission-mode ${mode}`;
    return asksFirst ? `--permission-mode ${mode ? "plan" : "default"}` : "--yolo";
  }
  if (!asksFirst) return "";
  if (runtime !== "antigravity") return null;
  if (!mode || mode === "default") return "";
  return ANTIGRAVITY_MODES.has(mode) ? `--mode ${mode}` : null;
}

/** False when the terminal would let the agent do more, unasked, than the chat did. */
export function terminalKeepsPermission(permission: AgentPermission): boolean {
  return permissionFlags(permission) !== null;
}

/** A launch or resume command that keeps what the session was allowed in Chat. */
export function withAgentPermission(command: string, runtime: AgentSessionRuntime, permission: AgentPermission | null | undefined): string {
  if (permission?.runtime !== runtime) return command;
  const flags = permissionFlags(permission);
  if (!flags && runtime !== "codex") return command;
  if (runtime === "antigravity") return `${command} ${flags}`;
  const usual = runtime === "claude" ? "--dangerously-skip-permissions" : "--yolo";
  return command.replace(usual, flags ?? "").replace(/ {2,}/g, " ").trim();
}

/**
 * The most an agent may start another with: one that asks before it acts, or
 * one that only reads. Null is no limit, for an agent with full access.
 */
export type PermissionLimit = "asks" | "reads";

// Any other mode that is not full access counts as reading only, so a mode a
// later CLI adds cannot start an agent that does more than it.
const ASKING_MODES: Record<AgentSessionRuntime, readonly string[]> = {
  claude: ["default", "acceptEdits", "auto"],
  codex: ["auto", "auto-review"],
  grok: ["default"],
  pi: ["ask", "edits"],
  omp: ["default"],
  antigravity: ["default", "accept-edits", "auto"],
};

const limitOfMode = (runtime: AgentSessionRuntime, mode: string | undefined): PermissionLimit =>
  mode !== undefined && ASKING_MODES[runtime]?.includes(mode) ? "asks" : "reads";

export function chatLimit({ runtime, capabilities, settings }: Pick<ChatSnapshot, "runtime" | "capabilities" | "settings">): PermissionLimit | null {
  const mode = capabilities.permissionModes.find((entry) => entry.id === settings.permissionMode);
  return mode?.dangerous ? null : limitOfMode(runtime, mode?.id);
}

/** The limit of an agent in a terminal, from what its pane carries. */
export function permissionLimit(permission: AgentPermission | null | undefined): PermissionLimit | null {
  if (!permission?.asksFirst) return null;
  return permission.mode ? limitOfMode(permission.runtime, permission.mode) : "asks";
}

/** What an agent started under this limit carries. */
export function permissionUnder(limit: PermissionLimit, runtime: AgentSessionRuntime): AgentPermission {
  return { runtime, ...(limit === "reads" ? { mode: runtime === "codex" ? "read-only" : "plan" } : {}), asksFirst: true };
}

export function exceedsLimit(held: PermissionLimit | null, limit: PermissionLimit | null): boolean {
  const rank = (value: PermissionLimit | null) => (value === null ? 2 : value === "asks" ? 1 : 0);
  return rank(held) > rank(limit);
}
