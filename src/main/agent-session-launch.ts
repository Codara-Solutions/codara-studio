import { win32 } from "node:path";
import catalog from "../../cli/harness/models.json";
import { resolvePiModel } from "@shared/automation-harness";
import { CORA_WORKER_MODEL_CHOICES, runtimeForWorkerModelId } from "@shared/worker-model-roster";
import {
  AGENT_SESSION_BRIEF_MAX_CHARS, AGENT_SESSION_EFFORTS, AGENT_SESSION_RUNTIMES, validSessionModel, type AgentSessionRuntime,
} from "@shared/agent-sessions";
import { permissionFlags, type AgentPermission } from "@shared/agent-permission";
import { agentSessionBriefPrompt, AGENT_SESSION_TITLE_MAX } from "./agent-sessions";
import { parseDelegatedStartup } from "./manual-agent-startup";
import { standingTerminalArgv } from "./orchestration/standing-terminals";

export interface AgentSessionStartRequest {
  brief: string;
  runtime: AgentSessionRuntime;
  model: string | null;
  effort: string | null;
  title: string;
}

const aliases = new Map(Object.entries(catalog.aliases));

export function sessionRuntimeForModel(model: unknown): AgentSessionRuntime | undefined {
  if (typeof model !== "string") return;
  const id = aliases.get(model)?.id ?? model;
  if (/^(?:claude-|haiku$|opusplan$|(?:opus|sonnet|haiku|fable)\[1m\]$)/.test(id)) return "claude";
  if (/^gpt-/.test(id)) return "codex";
  if (/^grok-/.test(id)) return "grok";
  if (/^gemini-/.test(id)) return "antigravity";
  if (id.includes("/")) return "pi";
}

function sessionModelId(runtime: unknown, model: string): string {
  if (runtime === "claude") return model.replace(/^(claude-[a-z]+-\d+)\.(\d+)(?=\[1m\]$|$)/, "$1-$2");
  const alias = aliases.get(model);
  return runtime === "codex" && alias?.provider === "openai-codex" ? alias.id : model;
}

// Keep Claude's moving CLI aliases intact. A model released after this
// build is also valid when the runtime's local or provider catalog lists it.
export async function sessionModelRefusal(
  request: AgentSessionStartRequest,
  discover: (runtime: AgentSessionRuntime) => Promise<string[]>,
): Promise<string | null> {
  const { runtime, model } = request;
  if (!model) return null;
  const known = new Set<string>();
  const base = runtime === "claude" ? model.replace(/\[1m\]$/, "") : model;
  // Pi and OMP read a trailing thinking level off the model value.
  const bare = runtime === "pi" || runtime === "omp" ? model.replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/, "") : base;
  if (runtime === "claude" || runtime === "codex") {
    const provider = runtime === "claude" ? "anthropic" : "openai-codex";
    for (const row of catalog.models[provider]) known.add(row.id);
    if (runtime === "claude") {
      for (const name of ["haiku", "opusplan"]) known.add(name);
      for (const [name, alias] of aliases) if (alias.provider === provider) known.add(name);
    }
  }
  for (const id of CORA_WORKER_MODEL_CHOICES) {
    if (runtimeForWorkerModelId(id) === runtime) known.add(id);
  }
  if (known.has(base)) return null;
  for (const id of await discover(runtime).catch(() => [])) known.add(id);
  if (known.has(base) || known.has(bare)) return null;
  if (runtime === "pi" && !bare.includes("/")) {
    const models = [...known].map(id => ({ id, provider: id.split("/")[0] }));
    const match = resolvePiModel(models, bare);
    if (match && validSessionModel(runtime, match.id + model.slice(bare.length))) {
      request.model = match.id + model.slice(bare.length);
      return null;
    }
  }
  // Its list has every model once per level, and the level can be given apart.
  if (runtime === "antigravity" && known.has(`${model}-${request.effort ?? "high"}`)) {
    request.model = `${model}-${request.effort ?? "high"}`;
    return null;
  }
  const examples = [...known].slice(0, 20).join(", ");
  return `Unknown ${runtime} model "${model}". ` +
    (examples ? `Valid IDs include ${examples}. ` : "No model list is available. ") +
    "Omit model to use the CLI default.";
}

// Older agents put launch justifications at the top of the assignment.
// Stop at the first task line so examples and instructions stay verbatim.
function agentAssignment(raw: string): string {
  const lines = raw.split("\n");
  let start = 0;
  while (start < lines.length && !lines[start].trim()) start++;
  if (!/^\s*tab-ok:/i.test(lines[start] ?? "")) return raw;
  while (start < lines.length && (!lines[start].trim() || /^\s*(?:tab|fable|effort)-ok:/i.test(lines[start]))) start++;
  return lines.slice(start).join("\n");
}

/** The request, or why it is refused. */
export function parseAgentSessionStart(params: Record<string, unknown>, fromUser = false): AgentSessionStartRequest | string {
  const { brief: raw, runtime, model, effort, title } = params;
  if (typeof raw !== "string" || !raw.trim()) return "brief is required";
  if (raw.length > AGENT_SESSION_BRIEF_MAX_CHARS) {
    return `brief is limited to ${AGENT_SESSION_BRIEF_MAX_CHARS} characters; put the rest in a file and name it in the brief`;
  }
  if (raw.includes("\0")) return "brief cannot contain NUL characters";
  const brief = fromUser ? raw : agentAssignment(raw);
  if (!brief) return "Put the task in brief and the tab justification in launchReason.";
  if (!AGENT_SESSION_RUNTIMES.includes(runtime as AgentSessionRuntime)) {
    return `runtime must be one of ${AGENT_SESSION_RUNTIMES.join(", ")}`;
  }
  if (model != null && (typeof model !== "string" || !validSessionModel(runtime as AgentSessionRuntime, model))) {
    return "model must be a plain model name";
  }
  const efforts: readonly string[] = runtime === "pi" || runtime === "omp" ? ["minimal", ...AGENT_SESSION_EFFORTS] : AGENT_SESSION_EFFORTS;
  if (effort != null && (typeof effort !== "string" || !efforts.includes(effort))) {
    return `effort must be one of ${efforts.join(", ")}`;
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
    model: typeof model === "string" ? sessionModelId(runtime, model) : null,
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
  /** The limit of the chat that starts it. Absent: Studio's usual launch. */
  permission?: AgentPermission;
  platform?: NodeJS.Platform;
}): string {
  const platform = input.platform ?? process.platform;
  const permission = input.permission ? (permissionFlags(input.permission) ?? "").split(" ").filter(Boolean) : null;
  if (input.runtime !== "claude" && input.runtime !== "codex") {
    // The PTY parses these words and re-quotes them for the actual shell,
    // with its resolved binary, account and extensions. A substitution here
    // would bypass that path. Only the private file's name travels in argv.
    const { runtime, model, effort, briefPath } = input;
    const args = [runtime === "antigravity" ? "agy" : runtime];
    if (runtime === "grok") args.push("--session-id", win32.basename(briefPath, ".md").slice(3));
    if (permission) args.push(...permission);
    if (model) args.push("--model", shellWord(model, "linux"));
    if (effort) args.push(runtime === "pi" || runtime === "omp" ? "--thinking" : "--effort", effort);
    args.push(runtime === "antigravity" ? "-i" : "--", shellQuote(agentSessionBriefPrompt(briefPath), "linux"));
    const command = args.join(" ");
    const parsed = parseDelegatedStartup(command);
    if (!parsed || parsed.childArgv.at(-1) !== agentSessionBriefPrompt(briefPath)) {
      throw new Error("Cannot safely pass this session's brief to its CLI.");
    }
    return command;
  }
  const [binary, ...usual] = standingTerminalArgv(
    input.runtime,
    input.model ?? undefined,
    input.effort ?? undefined,
    input.compaction,
  );
  const skips = usual.indexOf(input.runtime === "claude" ? "--dangerously-skip-permissions" : "--yolo");
  if (permission && skips === -1) throw new Error("Cannot limit what this session may do.");
  const args = permission ? usual.flatMap((arg, index) => (index === skips ? permission : [arg])) : usual;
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
