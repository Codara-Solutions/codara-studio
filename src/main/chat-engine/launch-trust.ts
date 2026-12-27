import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatEngineRuntime } from "@shared/chat-engine";
import type { Workspace } from "@shared/types";
import { claudeTrustKeyForCwd, isClaudeFolderTrusted, pretrustClaudeFolder } from "../claude-pretrust";
import { AGENT_NAMES, ChatEngineError } from "./driver";

// A project's own settings can name programs to run: hooks, MCP servers,
// extensions. In a terminal an agent asks before it uses them in a new folder.
// Without one, each does something else, checked by scripts/smoke-chat-folder-trust.mjs:
//   Claude Code, Antigravity   run them unasked, so Chat reads their record of
//                              trusted folders first and refuses without one
//   Oh My Pi                   never asks, in a terminal either
//   Codex, Grok, Pi            leave them out until the folder is trusted

function untrusted(runtime: ChatEngineRuntime): ChatEngineError {
  return new ChatEngineError(`${AGENT_NAMES[runtime]} does not know yet whether you trust this folder, and it can only ask in a terminal. ` +
    "Choose Open in Terminal, answer its question, then come back to Chat.");
}

/** A workspace of the user's, or a worktree made from one: never pull request code, a nested repository or the home folder. */
export async function isOwnFolder(cwd: string, workspaces: readonly Workspace[]): Promise<boolean> {
  return (await claudeTrustKeyForCwd(cwd, workspaces)) !== null;
}

export async function requireClaudeTrust(cwd: string, env: Record<string, string | undefined>): Promise<void> {
  await pretrustClaudeFolder(cwd, { env });
  if (await isClaudeFolderTrusted(cwd, env)) return;
  if (await fs.realpath(cwd) === await fs.realpath(homedir())) {
    throw new ChatEngineError("Claude Code asks every time before it works in your home folder, and it can only ask in a terminal. Choose Open in Terminal.");
  }
  throw untrusted("claude");
}

/** Antigravity trusts exactly the folders it lists, not what is below them. */
export async function requireAntigravityTrust(cwd: string, env: Record<string, string | undefined>): Promise<void> {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  let trusted: unknown;
  try {
    trusted = (JSON.parse(await fs.readFile(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8")) as { trustedWorkspaces?: unknown } | null)
      ?.trustedWorkspaces;
  } catch {
    // No settings, or none that can be read: nothing is trusted.
  }
  if (!Array.isArray(trusted) || !trusted.includes(resolve(cwd))) throw untrusted("antigravity");
}

export async function requireOwnFolder(runtime: ChatEngineRuntime, cwd: string, workspaces: readonly Workspace[]): Promise<void> {
  if (await isOwnFolder(cwd, workspaces)) return;
  throw new ChatEngineError(`${AGENT_NAMES[runtime]} runs a project's own extensions without asking, so Chat starts it only in your workspaces ` +
    "and their worktrees. Add this folder as a workspace, or choose Open in Terminal.");
}
