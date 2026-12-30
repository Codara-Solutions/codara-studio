import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { AGENT_SESSION_RUNTIMES, type AgentSessionRuntime } from "@shared/agent-sessions";
import type { ChatOpenRequest } from "@shared/chat-engine";
import type { ComputerAgent } from "@shared/computers";
import { forgetResolvedBinary, resolveBinary } from "../../binary-resolver";
import { AGENT_COMMANDS, AGENT_NAMES, ChatEngineError } from "../../chat-engine/driver";
import type { ChatLaunch } from "../../chat-engine/engine";
import { sanitizeHostTerminalEnv, sanitizeNestedAgentEnv, sanitizeNpmRunScriptEnv } from "../../env-sanitize";
import { injectEnrichedPath, refreshEnrichedPath } from "../../path-reconstruction";

// An agent on a server uses its own install, sign-in and settings, as when the
// user runs it there by hand. Studio's accounts, tools and hooks are not here.

/** Named like nesting markers, but they are how the user signs Claude Code in. */
const CLAUDE_SIGN_IN = ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

function agentEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === "string" && !/^(?:SPARK|CODARA)_/.test(key)) env[key] = value;
  const signIn = env.CLAUDECODE ? [] : CLAUDE_SIGN_IN.flatMap((key) => (env[key] ? [[key, env[key]]] : []));
  sanitizeNestedAgentEnv(env);
  sanitizeNpmRunScriptEnv(env);
  sanitizeHostTerminalEnv(env);
  injectEnrichedPath(env);
  return { ...env, ...Object.fromEntries(signIn) };
}

/** The folder is one of the server's, which its user chose: the caller checks that. */
export async function prepareServerLaunch({ runtime, cwd }: ChatOpenRequest): Promise<ChatLaunch> {
  if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new ChatEngineError("This chat's folder no longer exists.");
  const command = AGENT_COMMANDS[runtime];
  const binary = await resolveBinary(command);
  if (!binary) throw new ChatEngineError(`${AGENT_NAMES[runtime]} (${command}) is not installed on that computer.`);
  const env = agentEnvironment();
  // An npm shim may need the node next to it.
  env.PATH = [dirname(binary), env.PATH].filter(Boolean).join(delimiter);
  return { binary, env, launchArgs: [], release() {} };
}

/** Where each agent keeps its sign-in, and the variables that replace it. The others keep it where nobody can tell. */
function signInOf(runtime: AgentSessionRuntime): { file: string; keys: string[] } | null {
  const at = (variable: string, folder: string) => process.env[variable]?.trim() || join(homedir(), folder);
  switch (runtime) {
    // On a Mac it is in the keychain.
    case "claude": return process.platform === "darwin" ? null
      : { file: join(at("CLAUDE_CONFIG_DIR", ".claude"), ".credentials.json"), keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", ...CLAUDE_SIGN_IN] };
    case "codex": return { file: join(at("CODEX_HOME", ".codex"), "auth.json"), keys: ["OPENAI_API_KEY", "CODEX_API_KEY"] };
    case "grok": return { file: join(at("GROK_HOME", ".grok"), "auth.json"), keys: ["XAI_API_KEY"] };
    default: return null;
  }
}

async function problemOf(runtime: AgentSessionRuntime): Promise<string | undefined> {
  const signIn = signInOf(runtime);
  if (!signIn || signIn.keys.some((key) => process.env[key]) || await access(signIn.file).then(() => true, () => false)) return undefined;
  return `No sign-in found. Run “${AGENT_COMMANDS[runtime]}” on that computer once.`;
}

/** The agents installed here. One that was missing before is looked for again. */
export async function installedAgents(): Promise<ComputerAgent[]> {
  const look = async () => (await Promise.all(AGENT_SESSION_RUNTIMES.map(async (runtime): Promise<ComputerAgent[]> => {
    const command = AGENT_COMMANDS[runtime];
    const found = await resolveBinary(command).catch(() => null);
    if (!found) {
      forgetResolvedBinary(command);
      return [];
    }
    const problem = await problemOf(runtime);
    return [{ runtime, ...(problem ? { problem } : {}) }];
  }))).flat();
  const found = await look();
  if (found.length) return found;
  await refreshEnrichedPath();
  return look();
}
