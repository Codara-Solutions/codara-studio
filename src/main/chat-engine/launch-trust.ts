import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ChatEngineRuntime } from "@shared/chat-engine";
import { isRemotePath } from "@shared/remote";
import type { Workspace } from "@shared/types";
import {
  claudeProjectKey, claudeTrustKeyForCwd, claudeTrustRoot, isClaudeFolderTrusted, isTooBroadToTrust, pretrustClaudeFolder,
} from "../claude-pretrust";
import { codaraHome } from "../codara-home";
import { writeFileAtomic } from "../fs-atomic";
import { AGENT_NAMES, FolderTrustError } from "./driver";

// A project's own settings can name programs to run: hooks, MCP servers,
// extensions. In a terminal an agent asks before it uses them in a new folder.
// Without one, each does something else, checked by scripts/smoke-chat-folder-trust.mjs:
//   Claude Code, Antigravity   run them unasked, so Chat reads their record of
//                              trusted folders first and asks without one
//   Oh My Pi                   never asks, in a terminal either
//   Codex, Grok, Pi            leave them out until the folder is trusted

// A terminal can ask, and here Chat asks instead (EngineChat.tsx). The answer
// is Studio's own record: the agent's files are the user's.

function untrusted(runtime: ChatEngineRuntime): FolderTrustError {
  return new FolderTrustError(`${AGENT_NAMES[runtime]} can read, edit and run files here, and a project can bring its own commands. ` +
    "Start only if you trust what is in this folder.");
}

const trustFile = () => join(codaraHome(), "chat-engine", "trusted-folders.json");
let saving: Promise<void> = Promise.resolve();

async function trustedFolders(): Promise<string[]> {
  try {
    const saved: unknown = JSON.parse(await fs.readFile(trustFile(), "utf8"));
    return Array.isArray(saved) ? saved.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    // None yet, or a file that cannot be read: ask again.
    return [];
  }
}

// A repository is trusted as a whole. The home folder, or one above it, only
// as itself: it holds folders nobody was asked about.
async function trustKey(cwd: string): Promise<string | null> {
  if (isRemotePath(cwd)) return cwd.replace(/\/+$/, "");
  const root = await claudeTrustRoot(cwd);
  if (!root) return null;
  return claudeProjectKey(await isTooBroadToTrust(root, homedir()) ? await fs.realpath(cwd) : root);
}

/** Only for the user's own answer in the window, never for an agent's request. */
export function trustFolder(cwd: string): Promise<void> {
  const save = saving.then(async () => {
    const key = await trustKey(cwd);
    if (!key) throw new Error("The folder no longer exists.");
    const folders = await trustedFolders();
    if (folders.includes(key)) return;
    const file = trustFile();
    await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, `${JSON.stringify([...folders, key], null, 2)}\n`, { mode: 0o600 });
  });
  saving = save.catch(() => undefined);
  return save;
}

async function isTrustedInChat(cwd: string): Promise<boolean> {
  const key = await trustKey(cwd);
  return key !== null && (await trustedFolders()).includes(key);
}

/** A workspace of the user's, or a worktree made from one: never pull request code, a nested repository or the home folder. */
export async function isOwnFolder(cwd: string, workspaces: readonly Workspace[]): Promise<boolean> {
  return (await claudeTrustKeyForCwd(cwd, workspaces)) !== null;
}

/** On another machine: the workspace itself, as the user added it. Anything below it or beside it is asked about. */
export async function requireMachineFolder(runtime: ChatEngineRuntime, cwd: string, workspaces: readonly Workspace[]): Promise<void> {
  const folder = cwd.replace(/\/+$/, "");
  if (workspaces.some((workspace) => workspace.cwd.replace(/\/+$/, "") === folder) || await isTrustedInChat(cwd)) return;
  throw untrusted(runtime);
}

export async function requireClaudeTrust(cwd: string, env: Record<string, string | undefined>): Promise<void> {
  await pretrustClaudeFolder(cwd, { env });
  if (await isClaudeFolderTrusted(cwd, env) || await isTrustedInChat(cwd)) return;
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
  if (Array.isArray(trusted) && trusted.includes(resolve(cwd))) return;
  if (!(await isTrustedInChat(cwd))) throw untrusted("antigravity");
}

export async function requireOwnFolder(runtime: ChatEngineRuntime, cwd: string, workspaces: readonly Workspace[]): Promise<void> {
  if (await isOwnFolder(cwd, workspaces) || await isTrustedInChat(cwd)) return;
  throw untrusted(runtime);
}
