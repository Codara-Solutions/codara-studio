// CLI worker launch commands. These strings are passed to a fresh PTY as an
// `autorun` so the shell auto-launches the worker once the prompt is ready.
// Kept in a tiny module so the pane-toolbar dropdown (TerminalStack) and the
// keybind handlers (App.tsx) share one source of truth.

import { validSessionModel } from "@shared/agent-sessions";

export const CLAUDE_LAUNCH_COMMAND = "claude --dangerously-skip-permissions";
export const CODEX_LAUNCH_COMMAND = "codex --yolo";
export const GROK_LAUNCH_COMMAND = "grok --yolo";
// Pi runs as the user installed it: their own `pi` in their own shell, with
// their own ~/.pi (logins, settings, extensions). No flags: their own Pi
// settings decide, and `pi --resume` inside the pane picks a past session.
// The pane keeps its shell integration (runtimeFromAgentSessionLaunchCommand
// does not claim `pi`): it is typed into an ordinary shell, whose prompt
// markers tell Codara when Pi exits.
export const PI_LAUNCH_COMMAND = "pi";
export const OMP_LAUNCH_COMMAND = "omp";
// Google's Antigravity CLI runs the same way: the user's own `agy` with their
// own Google sign-in, typed into an ordinary shell, Settings' startup flags
// added by the pane's `agy` function. Codara never runs it non-interactively.
export const ANTIGRAVITY_LAUNCH_COMMAND = "agy";

const LAUNCH_COMMANDS: Record<AgentSessionRuntime, string> = {
  claude: CLAUDE_LAUNCH_COMMAND, codex: CODEX_LAUNCH_COMMAND, grok: GROK_LAUNCH_COMMAND,
  pi: PI_LAUNCH_COMMAND, omp: OMP_LAUNCH_COMMAND, antigravity: ANTIGRAVITY_LAUNCH_COMMAND,
};

/** The command a new session of this agent starts with. */
export function agentLaunchCommand(runtime: AgentSessionRuntime): string {
  return LAUNCH_COMMANDS[runtime];
}

export const SESSION_LAUNCHERS = [
  ["claude", CLAUDE_LAUNCH_COMMAND],
  ["codex", CODEX_LAUNCH_COMMAND],
  ["grok", GROK_LAUNCH_COMMAND],
  ["pi", PI_LAUNCH_COMMAND],
  ["omp", OMP_LAUNCH_COMMAND],
  ["antigravity", ANTIGRAVITY_LAUNCH_COMMAND],
] as const;

// A new Antigravity pane's restore pointer has no conversation id: agy picks
// it, and `--continue` reopens its latest conversation. The pointer's id is
// this fixed word. A pane resumed from the session picker keeps the
// conversation's own id, which `--conversation` reopens.
export const ANTIGRAVITY_CONTINUE_SESSION_ID = "continue";

/**
 * The command that brings an Antigravity pane back. Only the pane main lets
 * claim it (one per app run, see src/main/antigravity-cli.ts) reopens agy's
 * latest conversation; any other starts a new one instead of a second copy.
 */
export function antigravityRestoreCommand(continues: boolean): { command: string; notice: string | null } {
  return continues
    ? { command: `${ANTIGRAVITY_LAUNCH_COMMAND} --continue`, notice: null }
    : {
        command: ANTIGRAVITY_LAUNCH_COMMAND,
        notice:
          "Another Antigravity tab has agy's latest conversation, so this one starts a new one. To reopen this tab's conversation, find it in Sessions.",
      };
}

/** The vendor's install command, for a machine without `agy`. */
export function antigravityInstallCommand(platform: string): string {
  return platform === "win32"
    ? "irm https://antigravity.google/cli/install.ps1 | iex"
    : "curl -fsSL https://antigravity.google/cli/install.sh | bash";
}

// Runtimes whose CLI sessions Codara can capture + restore across app restarts.
export type AgentSessionRuntime = "claude" | "codex" | "grok" | "pi" | "omp" | "antigravity";

/** A past session to resume in a new terminal tab of its workspace. */
export interface AgentSessionResumeRequest {
  runtime: AgentSessionRuntime;
  /** The folder the session ran in; its resume must start there. */
  cwd: string;
  sessionId: string;
  transcriptPath?: string;
  nativeCodexProfileId?: string;
  nativeGrokProfileId?: string;
  /** Start a new session from this one's history instead of continuing it. */
  fork?: boolean;
  /** The tab's name, when the session has one the person gave it. */
  title?: string;
}

// Fresh Claude launch with a Codara-minted session id. Forcing `--session-id`
// makes the transcript path deterministic (~/.claude/projects/<enc-cwd>/<id>.jsonl)
// and lets a pane record its resume pointer synchronously at launch — no fragile
// post-hoc "newest .jsonl by mtime" discovery, which mis-binds when several Claude
// sessions share one cwd.
// Codex has no `--session-id`, so it keeps the bare command + disk discovery.
export function buildClaudeLaunch(): { command: string; sessionId: string } {
  const sessionId = crypto.randomUUID();
  return {
    command: `${CLAUDE_LAUNCH_COMMAND} --session-id ${sessionId}`,
    sessionId,
  };
}

// True when an autorun command launches a restorable agent CLI (claude/codex).
// Such panes spawn with SPARK_NO_SHELL_INTEGRATION=1 so pwsh can take the
// command over args (-NoProfile -NoExit -Command …) — see withStartupCommand
// in src/main/pty-manager.ts — which removes the 1500ms type-after-mount race.
export function runtimeFromAgentSessionLaunchCommand(
  command: string | undefined | null,
): AgentSessionRuntime | null {
  const cmd = command?.trim();
  if (!cmd) return null;
  if (cmd.startsWith(CLAUDE_LAUNCH_COMMAND) || cmd.startsWith("claude --permission-mode ")) return "claude";
  if (cmd.startsWith(CODEX_LAUNCH_COMMAND) || cmd.startsWith("codex --ask-for-approval ") || cmd.startsWith("codex resume ") || cmd.startsWith("codex fork ")) return "codex";
  if (cmd.startsWith(GROK_LAUNCH_COMMAND) || cmd.startsWith("grok --session-id ") || cmd.startsWith("grok --resume ") || cmd.startsWith("grok -r ")) {
    return "grok";
  }
  return null;
}

export function isAgentSessionLaunchCommand(command: string | undefined | null): boolean {
  return runtimeFromAgentSessionLaunchCommand(command) !== null;
}

// Resume-command builders — the autorun typed into a restored pane's fresh
// shell on reopen. These mirror the (main-side) provider `buildResumeArgs` in
// src/main/providers/{claude,codex}.ts (`-r <id>` / `resume <id>`), rendered as
// a single shell string because the terminal pane types one command, not argv.
export function buildClaudeResumeCommand(sessionId: string): string {
  return `${CLAUDE_LAUNCH_COMMAND} --resume ${sessionId}`;
}

export function buildCodexResumeCommand(sessionId: string): string {
  return `codex resume ${sessionId} --yolo`;
}

export function buildGrokLaunch(): { command: string; sessionId: string } {
  const sessionId = crypto.randomUUID();
  return {
    command: `${GROK_LAUNCH_COMMAND} --session-id ${sessionId}`,
    sessionId,
  };
}

export function buildGrokResumeCommand(sessionId: string): string {
  return `${GROK_LAUNCH_COMMAND} --resume ${sessionId}`;
}

// The command Pi itself prints when you quit it. Main attributes the id to
// the pane (pi-session-tracker.ts); nothing is forced at launch.
export function buildPiResumeCommand(sessionId: string): string {
  return `${PI_LAUNCH_COMMAND} --session ${sessionId}`;
}

export function buildAntigravityResumeCommand(sessionId: string): string {
  return sessionId === ANTIGRAVITY_CONTINUE_SESSION_ID
    ? `${ANTIGRAVITY_LAUNCH_COMMAND} --continue`
    : `${ANTIGRAVITY_LAUNCH_COMMAND} --conversation ${sessionId}`;
}

/** The agent whose past sessions a worker launch command offers first, or null for a shell. */
export function workerSessionsRuntime(command: string | undefined | null): AgentSessionRuntime | null {
  if (command?.trim() === OMP_LAUNCH_COMMAND) return "omp";
  if (command?.trim() === PI_LAUNCH_COMMAND) return "pi";
  return runtimeFromAgentSessionLaunchCommand(command);
}

// Forks keep the source transcript as it is. Claude and Grok take the new id
// up front; Codex mints its own, which disk discovery finds as for a fresh
// launch, and Pi too (`pi --fork <id>` copies the session into the current
// folder; pi-session-tracker.ts attributes the new id to the pane).
export function buildAgentForkCommand(
  runtime: AgentSessionRuntime,
  sessionId: string,
): { command: string; sessionId: string | null } | null {
  if (runtime === "claude" || runtime === "grok") {
    const forkId = crypto.randomUUID();
    const launch = runtime === "claude" ? CLAUDE_LAUNCH_COMMAND : GROK_LAUNCH_COMMAND;
    return { command: `${launch} --resume ${sessionId} --fork-session --session-id ${forkId}`, sessionId: forkId };
  }
  if (runtime === "omp") return { command: `${OMP_LAUNCH_COMMAND} --fork ${sessionId}`, sessionId: null };
  if (runtime === "pi") return { command: `${PI_LAUNCH_COMMAND} --fork ${sessionId}`, sessionId: null };
  return runtime === "codex" ? { command: `codex fork ${sessionId} --yolo`, sessionId: null } : null;
}

export function buildAgentResumeCommand(session: {
  runtime: AgentSessionRuntime;
  sessionId: string;
}): string {
  if (session.runtime === "claude") return buildClaudeResumeCommand(session.sessionId);
  if (session.runtime === "grok") return buildGrokResumeCommand(session.sessionId);
  if (session.runtime === "omp") return `${OMP_LAUNCH_COMMAND} --resume ${session.sessionId}`;
  if (session.runtime === "pi") return buildPiResumeCommand(session.sessionId);
  if (session.runtime === "antigravity") return buildAntigravityResumeCommand(session.sessionId);
  return buildCodexResumeCommand(session.sessionId);
}

// The modes `claude --permission-mode` takes. Chat's other agents have no
// matching flag, or name their modes differently.
const CLAUDE_PERMISSION_MODES: ReadonlySet<string> = new Set(["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"]);

/**
 * A launch or resume command with what the session was set to in Chat. A chat
 * that asked before acting must not reach the terminal with permissions
 * skipped. A value no CLI flag can carry is left out, never approximated.
 */
export function withChatSettings(
  command: string,
  runtime: AgentSessionRuntime,
  settings: { model?: string; effort?: string; permissionMode?: string } | undefined,
  asksFirst = false,
): string {
  let line = command;
  const mode = settings?.permissionMode;
  if (runtime === "claude") {
    const own = mode && CLAUDE_PERMISSION_MODES.has(mode) && mode !== "bypassPermissions" ? mode : asksFirst ? "default" : null;
    if (own) line = line.replace("--dangerously-skip-permissions", `--permission-mode ${own}`);
  } else if (asksFirst && runtime === "codex") {
    line = line.replace("--yolo", "--ask-for-approval on-request --sandbox workspace-write");
  } else if (asksFirst && runtime === "grok") {
    line = line.replace(" --yolo", "");
    if (!/ --(?:resume|session-id) /.test(line)) line += ` --session-id ${crypto.randomUUID()}`;
  }
  const model = settings?.model;
  if (model && validSessionModel(runtime, model)) {
    line += ` ${runtime === "codex" ? "-m" : "--model"} ${/^[\w./:@-]+$/.test(model) ? model : `'${model}'`}`;
  }
  const effort = settings?.effort;
  if (effort && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(effort)) {
    line += runtime === "codex" ? ` -c model_reasoning_effort=${effort}`
      : ` ${runtime === "pi" || runtime === "omp" ? "--thinking" : "--effort"} ${effort}`;
  }
  return line;
}
