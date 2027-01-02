import { promises as fs } from "node:fs";
import { delimiter, dirname } from "node:path";
import type { ChatOpenRequest } from "@shared/chat-engine";
import { isRemotePath, parseRemotePath } from "@shared/remote";
import type { Workspace } from "@shared/types";
import { beginToolLaunch } from "../agent-cli-updates/launch-guard";
import {
  claudeLaunchArgs, codexLaunchArgs, integrationFilesReady, plainAgentLaunchArgs, writeOmpIntegration, writePiIntegration,
} from "../agent-launch-integration";
import { resolveBinary } from "../binary-resolver";
import { buildClaudeCliProfileEnvironment, withClaudeAccountDialogOff } from "../orchestration/claude-cli-profile-environment";
import { buildCodexCliSharedEnvironment } from "../orchestration/codex-cli-profile-execution";
import { buildGrokCliProfileEnvironment } from "../orchestration/grok-cli-profile-execution";
import {
  acquireNativeClaudeProfileLease, notifyNativeClaudeProfileLeaseReleased, resolveFrozenNativeClaudeProfile,
} from "../orchestration/native-claude-profile-runtime";
import {
  acquireNativeCodexProfileLease, notifyNativeCodexProfileLeaseReleased, resolveFrozenNativeCodexProfile,
} from "../orchestration/native-codex-profile-runtime";
import {
  acquireNativeGrokProfileLease, notifyNativeGrokProfileLeaseReleased, resolveFrozenNativeGrokProfile, resolveNewNativeGrokProfile,
} from "../orchestration/native-grok-profile-runtime";
import { antigravityChatServer, CHAT_ENV } from "../mcp-installer";
import { assertManualAgentLaunchAllowed, workspaceProjectPolicyModeForTerminalCwd } from "../orchestration/project-policy";
import { applyPaneIdentity, applyPaneSocketAccess, inheritedPaneEnvironment } from "../pane-environment";
import { claudeSkipAccountPrompt, loadPreferences } from "../preferences-store";
import { loadState } from "../storage";
import { COMPACT_NOW } from "./auto-compact";
import { AGENT_COMMANDS, AGENT_NAMES, ChatEngineError, type ChatMcpServer } from "./driver";
import type { ChatLaunch } from "./engine";
import { isOwnFolder, requireAntigravityTrust, requireClaudeTrust, requireMachineFolder, requireOwnFolder } from "./launch-trust";
import { machineOutput, type AgentMachine } from "./machine";

interface Account {
  env: NodeJS.ProcessEnv;
  args: string[];
  mcpServer?: ChatMcpServer;
  accountProfileId?: string;
}

/**
 * What a terminal pane gets when Studio starts an agent in it (pty-manager.ts),
 * for an agent started without a shell: the user's own binary, the pane's
 * account, and Studio's flags for its MCP server and hooks.
 */
export async function prepareChatLaunch(request: ChatOpenRequest, chatId: string): Promise<ChatLaunch> {
  const { runtime, cwd } = request;
  if (isRemotePath(cwd)) return prepareMachineLaunch(request);
  if (!(await fs.stat(cwd).catch(() => null))?.isDirectory()) {
    throw new ChatEngineError("This chat's folder no longer exists.");
  }
  // Main decides from its own workspace records, never from the request.
  const { workspaces } = await loadState();
  assertManualAgentLaunchAllowed(await workspaceProjectPolicyModeForTerminalCwd(cwd, workspaces));
  await integrationFilesReady();

  const releases: (() => void)[] = [];
  const release = () => {
    for (const undo of releases.splice(0).reverse()) {
      try {
        undo();
      } catch {
        // The rest must still be let go.
      }
    }
  };
  try {
    // Held for the whole chat: an update must not swap the binary under it.
    releases.push(beginToolLaunch(runtime));
    const command = AGENT_COMMANDS[runtime];
    const binary = await resolveBinary(command);
    if (!binary) throw new ChatEngineError(`Cannot find ${AGENT_NAMES[runtime]} (${command}). Install it, then open the chat again.`);

    const env = inheritedPaneEnvironment();
    // npm shims may need a sibling node binary even when argv[0] is absolute.
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? (process.platform === "win32" ? "Path" : "PATH");
    env[pathKey] = [dirname(binary), env[pathKey]].filter(Boolean).join(delimiter);
    if (request.paneId !== null) applyPaneIdentity(env, request.paneId);
    else for (const key of Object.keys(env)) if (/^SPARK_(?:PANE|HOOK|AGENT)_/.test(key)) delete env[key];

    Object.assign(env, CHAT_ENV);
    const account = await accountFor(request, env, workspaces, `chat:${chatId}`, releases);
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(account.env)) if (typeof value === "string") childEnv[key] = value;
    if (request.paneId !== null) {
      const revoke = applyPaneSocketAccess(childEnv, request.paneId, { keepEarlier: true });
      if (revoke) releases.push(revoke);
    }
    return { binary, env: childEnv, launchArgs: account.args, ...(account.mcpServer ? { mcpServer: account.mcpServer } : {}), accountProfileId: account.accountProfileId, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** An agent on an SSH machine uses its own install, sign-in and settings, as in a terminal there. Studio's accounts and tools are not on it. */
async function prepareMachineLaunch({ runtime, cwd }: ChatOpenRequest): Promise<ChatLaunch> {
  const there = parseRemotePath(cwd);
  const { workspaces } = await loadState();
  if (!there) throw new ChatEngineError("This chat's folder no longer exists.");
  // It signs in and keeps its conversations in ways only this computer can be asked about.
  if (runtime === "antigravity") throw new ChatEngineError("Antigravity runs in Chat on this computer only. Open it in Terminal instead.");
  assertManualAgentLaunchAllowed(await workspaceProjectPolicyModeForTerminalCwd(cwd, workspaces));
  await requireMachineFolder(runtime, cwd, workspaces);
  const [{ getConnection }, { SshMachine }] = await Promise.all([import("../remote/connections"), import("../remote/agent-machine")]);
  let machine: AgentMachine;
  try {
    const connection = await getConnection(there.hostId);
    // Only here: nothing a chat does later, its clean-up least of all, may connect again by itself.
    await connection.ensure();
    machine = new SshMachine(there.hostId, connection);
    await machine.run("exit 0");
  } catch {
    throw new ChatEngineError(`Could not connect to ${there.hostId}. Check the machine in Settings, Machines, then try again.`);
  }
  if (!(await machine.run('[ -d "$1" ]', [there.path]).then(() => true, () => false))) throw new ChatEngineError(`This chat's folder no longer exists on ${there.hostId}.`);
  const binary = AGENT_COMMANDS[runtime];
  if (await machineOutput(machine, { file: "sh", args: ["-c", 'command -v "$1"', "sh", binary] }, {}) === null) {
    throw new ChatEngineError(`${AGENT_NAMES[runtime]} (${binary}) is not installed on ${there.hostId}. Install it there, then open the chat again.`);
  }
  return { binary, env: {}, launchArgs: [], machine, cwd: there.path, release() {} };
}

async function accountFor(
  { runtime, cwd, accountProfileId, settings }: ChatOpenRequest, env: Record<string, string>, workspaces: readonly Workspace[],
  leaseOwner: string, releases: (() => void)[],
): Promise<Account> {
  switch (runtime) {
    case "codex": {
      const profile = await resolveFrozenNativeCodexProfile(accountProfileId);
      const release = await acquireNativeCodexProfileLease(profile.profileId, leaseOwner);
      releases.push(() => {
        release();
        notifyNativeCodexProfileLeaseReleased(profile.profileId);
      });
      return {
        env: buildCodexCliSharedEnvironment(env, profile.stateHome),
        args: codexLaunchArgs({ userArgs: [], chat: true, trustCwd: (await isOwnFolder(cwd, workspaces)) ? cwd : null }),
        accountProfileId: profile.profileId,
      };
    }
    case "claude": {
      const profile = await resolveFrozenNativeClaudeProfile(accountProfileId);
      const release = acquireNativeClaudeProfileLease(profile.profileId, leaseOwner);
      releases.push(() => {
        release();
        notifyNativeClaudeProfileLeaseReleased(profile.profileId);
      });
      const selected = buildClaudeCliProfileEnvironment(env, profile.env.CLAUDE_CONFIG_DIR ?? null);
      // After the account, which prepares the live slot this record goes into.
      await requireClaudeTrust(cwd, selected);
      return {
        env: profile.managed && (await claudeSkipAccountPrompt()) ? withClaudeAccountDialogOff(selected) : selected,
        args: claudeLaunchArgs({ userArgs: [], studioBinary: true }),
        accountProfileId: profile.profileId,
      };
    }
    case "grok": {
      const profile = accountProfileId === undefined
        ? await resolveNewNativeGrokProfile() : await resolveFrozenNativeGrokProfile(accountProfileId);
      if (!profile.env.GROK_HOME) throw new Error("Resolved native Grok profile has no GROK_HOME.");
      const release = acquireNativeGrokProfileLease(profile.profileId, leaseOwner);
      releases.push(() => {
        release();
        notifyNativeGrokProfileLeaseReleased(profile.profileId);
      });
      return {
        env: buildGrokCliProfileEnvironment(env, profile.env.GROK_HOME),
        args: plainAgentLaunchArgs("grok", { userArgs: [] }),
        accountProfileId: profile.profileId,
      };
    }
    case "pi": {
      const id = accountProfileId ?? (await loadPreferences()).piSessionProfileId ?? "";
      const extra = plainAgentLaunchArgs("pi", { userArgs: [] });
      if (extra.includes("--extension")) await writePiIntegration();
      // As in a Windows terminal, which cannot hold a Studio account's temporary login.
      if (process.platform === "win32") {
        const { PI_PROVIDERS_ONLY } = await import("@shared/pi-session-account");
        if (id && id !== PI_PROVIDERS_ONLY) throw new ChatEngineError("A Studio Pi account is not available in Chat on Windows.");
        return { env, args: extra };
      }
      const { piLaunchLogin } = await import("../pi-session-launch");
      const login = await piLaunchLogin(id, cwd, [], extra);
      if (login.release) releases.push(() => void login.release?.().catch(() => undefined));
      for (const key of login.unset) delete env[key];
      return { env: { ...env, ...login.set }, args: [...login.args, ...extra], ...(id ? { accountProfileId: id } : {}) };
    }
    case "omp": {
      await requireOwnFolder("omp", cwd, workspaces);
      const args = plainAgentLaunchArgs("omp", { userArgs: [] });
      if (args.includes("--extension")) await writeOmpIntegration();
      return { env, args };
    }
    case "antigravity": {
      await requireAntigravityTrust(cwd, env);
      const server = antigravityChatServer();
      // By itself it waits for about 510k. Its other models have smaller windows and keep their own limit.
      const own = env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? (/^(?!gemini)./i.test(settings?.model ?? "") ? null : String(COMPACT_NOW));
      if (own && (await loadPreferences()).compactLongChats !== false) env.AGY_CLI_AUTO_COMPACT_OVERRIDE = own;
      return { env, args: plainAgentLaunchArgs("antigravity", { userArgs: [] }), ...(server ? { mcpServer: server } : {}) };
    }
  }
}
