import { win32 } from "node:path";
import {
  AGENT_SESSION_BRIEF_MAX_CHARS, AGENT_SESSION_EFFORTS, AGENT_SESSION_RUNTIMES, type AgentSessionRuntime,
} from "@shared/agent-sessions";
import { agentSessionBriefPrompt, AGENT_SESSION_TITLE_MAX } from "./agent-sessions";
import { parseDelegatedStartup } from "./manual-agent-startup";
import { standingTerminalArgv } from "./orchestration/standing-terminals";

// The value lands in a shell line, quoted: a leading dash would still read as a flag.
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/+[\]-]{0,127}$/;

export interface AgentSessionStartRequest {
  brief: string;
  runtime: AgentSessionRuntime;
  model: string | null;
  effort: string | null;
  title: string;
}

/** The request, or why it is refused. */
export function parseAgentSessionStart(params: Record<string, unknown>): AgentSessionStartRequest | string {
  const { brief, runtime, model, effort, title } = params;
  if (typeof brief !== "string" || !brief.trim()) return "brief is required";
  if (brief.length > AGENT_SESSION_BRIEF_MAX_CHARS) {
    return `brief is limited to ${AGENT_SESSION_BRIEF_MAX_CHARS} characters; put the rest in a file and name it in the brief`;
  }
  if (brief.includes("\0")) return "brief cannot contain NUL characters";
  if (!AGENT_SESSION_RUNTIMES.includes(runtime as AgentSessionRuntime)) {
    return `runtime must be one of ${AGENT_SESSION_RUNTIMES.join(", ")}`;
  }
  if (model !== undefined && model !== null && (typeof model !== "string" || !SAFE_MODEL.test(model))) {
    return "model must be a plain model name";
  }
  if (typeof model === "string" && runtime !== "claude" && runtime !== "codex" && /[\[\]]/.test(model)) {
    return "model must be a plain model name";
  }
  if (
    effort !== undefined &&
    effort !== null &&
    !AGENT_SESSION_EFFORTS.includes(effort as (typeof AGENT_SESSION_EFFORTS)[number])
  ) {
    return `effort must be one of ${AGENT_SESSION_EFFORTS.join(", ")}`;
  }
  if (runtime === "grok" && (effort === "xhigh" || effort === "max")) {
    return "Grok accepts low, medium or high effort";
  }
  if (title !== undefined && title !== null && typeof title !== "string") return "title must be a string";
  const named = typeof title === "string" ? title.trim() : "";
  const firstLine = brief.trim().split("\n", 1)[0]?.trim() ?? "";
  return {
    brief,
    runtime: runtime as AgentSessionRuntime,
    model: typeof model === "string" ? model : null,
    effort: typeof effort === "string" ? effort : null,
    title: (named || firstLine).slice(0, AGENT_SESSION_TITLE_MAX),
  };
}

function shellQuote(value: string, platform: NodeJS.Platform): string {
  return platform === "win32"
    ? `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`
    : `'${value.replace(/'/g, "'\\''")}'`;
}

// Bare only where no shell reads anything into the word: zsh expands a
// leading `=` and globs `[`, PowerShell takes `@` and `,` as operators.
function shellWord(value: string, platform: NodeJS.Platform): string {
  return /^[A-Za-z0-9_./-][A-Za-z0-9_./:=+-]*$/.test(value) ? value : shellQuote(value, platform);
}

/**
 * The line typed into the new pane. A command substitution puts the brief in
 * as one argument however it is written, so the agent's first message is the
 * brief itself. PowerShell has no form that survives every quote in a native
 * argument, so there the agent is told to read the file.
 *
 * `launchArgs` is what Codara puts after the binary of every Claude or Codex
 * it starts (agent-launch-integration.ts: its hooks or notify program and the
 * codara-studio server), given the session's own flags. The pane runs this
 * line in a shell that loads no rc file, so no `claude` / `codex` wrapper adds
 * them, and pty-manager leaves a line with a substitution alone: without them
 * the session would get whichever server the user's own config names and
 * report nothing back.
 */
export function agentSessionCommand(input: {
  runtime: AgentSessionRuntime;
  model: string | null;
  effort: string | null;
  briefPath: string;
  codexTrust: string | null;
  compaction?: { codexTokenLimit?: number | null; claudeSettingsPath?: string | null };
  launchArgs?: (sessionArgs: readonly string[]) => readonly string[];
  platform?: NodeJS.Platform;
}): string {
  const platform = input.platform ?? process.platform;
  if (input.runtime !== "claude" && input.runtime !== "codex") {
    // The PTY parses these words and re-quotes them for the actual shell,
    // with its resolved binary, account and extensions. A substitution here
    // would bypass that path. Only the private file's name travels in argv.
    const { runtime, model, effort, briefPath } = input;
    const args = [runtime === "antigravity" ? "agy" : runtime];
    if (runtime === "grok") args.push("--session-id", win32.basename(briefPath, ".md").slice(3));
    if (model) args.push("--model", model);
    if (effort) args.push(runtime === "pi" ? "--thinking" : "--effort", effort);
    args.push(runtime === "antigravity" ? "-i" : "--", shellQuote(agentSessionBriefPrompt(briefPath), "linux"));
    const command = args.join(" ");
    const parsed = parseDelegatedStartup(command);
    if (!parsed || parsed.childArgv.at(-1) !== agentSessionBriefPrompt(briefPath)) {
      throw new Error("Cannot safely pass this session's brief to its CLI.");
    }
    return command;
  }
  const [binary, ...args] = standingTerminalArgv(
    input.runtime,
    input.model ?? undefined,
    input.effort ?? undefined,
    input.compaction,
  );
  // Nobody can answer Codex's trust prompt for an agent started this way.
  if (input.runtime === "codex" && input.codexTrust) args.push("-c", input.codexTrust);
  const injected = input.launchArgs?.(args) ?? [];
  const parts = [binary!, ...injected, ...args].map((arg) => shellWord(arg, platform));
  // After `--`, a brief that opens with a dash is still the brief.
  parts.push(
    "--",
    platform === "win32"
      ? shellQuote(agentSessionBriefPrompt(input.briefPath), platform)
      : `"$(cat ${shellQuote(input.briefPath, platform)})"`,
  );
  return parts.join(" ");
}

// Agents report to Codara through the wrappers these shells load. Anywhere else
// a session would run with no tools and nothing would come back.
const SHELLS_WITH_AGENT_REPORTS: ReadonlySet<string> = new Set(["bash", "zsh", "pwsh", "powershell"]);

export function agentSessionShellRefusal(family: string | null): string | null {
  if (family === null || SHELLS_WITH_AGENT_REPORTS.has(family)) return null;
  return `sessions need bash, zsh or PowerShell as the terminal shell; this one is ${family}`;
}
