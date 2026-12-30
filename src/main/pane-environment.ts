import { app } from "electron";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { vendorUpdaterEnv } from "./agent-cli-updates/launch-guard";
import { agentArgsDir } from "./agent-launch-integration";
import { mintPaneSocketCapability } from "./agent-socket-capabilities";
import { codaraHome } from "./codara-home";
import {
  restoreUserZdotdir,
  sanitizeAppImageChildEnv,
  sanitizeElectronViteDevEnv,
  sanitizeHostTerminalEnv,
  sanitizeNestedAgentEnv,
  sanitizeNpmRunScriptEnv,
} from "./env-sanitize";
import { getHookRpcEnvSafe } from "./hook-rpc";
import { isCodaraManagedCliPath } from "./orchestration/codara-managed-cli-roots";
import { paneHelperBinDir, withPaneHelperOnPath } from "./pane-helper";
import { injectEnrichedPath } from "./path-reconstruction";
import { unpackedPath } from "./session-loss-relaunch";

// The environment of a program that runs in a pane: a shell (pty-manager.ts)
// or an agent the chat engine starts without one (chat-engine/launch.ts).

const AGENT_SOCKET_ENV_KEYS = [
  "SPARK_AGENT_SOCKET",
  "SPARK_AGENT_TOKEN",
  "SPARK_AGENT_CAPABILITY",
] as const;

const PANE_SOCKET_ENV_KEYS = ["SPARK_PANE_SOCKET", "SPARK_PANE_TOKEN"] as const;

/** Studio's own environment without what belongs to whatever started Studio. */
export function inheritedPaneEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  // Strip inherited Claude Code nesting markers (CLAUDECODE, CLAUDE_CODE_*...)
  // BEFORE the caller's own layers, so callers that deliberately set a
  // CLAUDE_CODE_* var still win. When Codara is launched from inside a CC
  // session (how the dev instance starts), these leak into every child and
  // make any spawned `claude` CLI believe it's a nested child: CC 2.1.201
  // then writes NO session JSONL, killing the chat backends' transcript
  // tailing and timing out every turn. See env-sanitize.ts.
  sanitizeNestedAgentEnv(env);
  // A dev app (`npm run dev`), a Studio started from another Studio's pane and
  // any Studio started from a terminal carry their launcher's wiring and pane
  // address; the child must look like one of a fresh terminal of Codara's own.
  sanitizeElectronViteDevEnv(env);
  sanitizeNpmRunScriptEnv(env);
  restoreUserZdotdir(env);
  sanitizeHostTerminalEnv(env);
  // Replace the inherited (potentially sparse: Electron-from-Finder/Dock
  // strips a lot of user PATH entries) PATH with the enriched value built
  // at app startup from the user's login shell / Windows registry. The
  // cache is warmed in src/main/index.ts; on a cold call we just see the
  // process.env PATH fallback, which is no worse than today.
  injectEnrichedPath(env);
  // After a roll back, the tool's own updater stays off until a newer version is out.
  Object.assign(env, vendorUpdaterEnv());
  // After the PATH above: the enriched PATH keeps the process's own entries,
  // AppRun's mount among them. See env-sanitize.ts.
  sanitizeAppImageChildEnv(env);
  return env;
}

/**
 * Names the pane to Codara's hooks and MCP server, in place. `explicit` is
 * the caller's own environment, already in `env`; its values are kept.
 */
export function applyPaneIdentity(
  env: Record<string, string>,
  paneId: string,
  explicit: Record<string, string | undefined> = {},
): void {
  const isExplicit = (key: string) => Object.prototype.hasOwnProperty.call(explicit, key);
  // Older Codara builds selected accounts by exporting CODEX_HOME. OpenAI
  // treats that variable as the root for every Codex setting and session, so
  // carrying our retired selector into a new shell both split state and made
  // user-level keys appear project-local. Remove only Codara's known values;
  // an unrelated custom CODEX_HOME remains the user's choice.
  const inheritedCodexHome = env.CODEX_HOME?.trim();
  if (
    inheritedCodexHome &&
    (isCodaraManagedCliPath(inheritedCodexHome) ||
      resolve(inheritedCodexHome) === resolve(join(homedir(), ".codex")))
  ) {
    delete env.CODEX_HOME;
  }
  // Hook RPC env (big-bet "Hook contract for sub-agents to self-report").
  // Layered after the caller's values so the ones main process owns (URL,
  // token) can't be accidentally overridden: every worker pty sees the same
  // URL + token, and a per-pane SPARK_PANE_ID equal to the pty's session id.
  // getHookRpcEnvSafe returns null in headless eval mode or before
  // startHookRpc has run, in which case workers spawn without the env block
  // and the regex-tail fallback (big bet A) takes over.
  const hookEnv = getHookRpcEnvSafe(paneId);
  if (hookEnv) {
    env.SPARK_HOOK_URL = hookEnv.SPARK_HOOK_URL;
    env.SPARK_HOOK_TOKEN = hookEnv.SPARK_HOOK_TOKEN;
    env.SPARK_PANE_ID = hookEnv.SPARK_PANE_ID;
  }
  // Keep hook scripts and MCP children agreeing with THIS app about where
  // the home dir lives (hooks fall back to ~/.codarastudio when unset). An
  // inherited value is replaced, not kept: Studio launched from a Codara pane
  // of another instance would otherwise hand its panes the outer app's
  // pointer and roots. The follow flag is per pane and only a plain user
  // shell gets it (pty-manager.ts); an inherited one must not reach a frozen
  // native pane, whose prompt hook would otherwise move CLAUDE_CONFIG_DIR
  // away from the profile its lease names once the TUI exits.
  if (!isExplicit("SPARK_HOME_DIR")) env.SPARK_HOME_DIR = codaraHome();
  if (!isExplicit("SPARK_FOLLOW_ACTIVE_ACCOUNT")) delete env.SPARK_FOLLOW_ACTIVE_ACCOUNT;

  // Agent-socket handshake. A pane gets its own id but not the socket's root
  // token: every process in the pane (and everything those start) inherits
  // the environment, and the root token reaches every agent-socket method.
  // Tools that call back into Codara (the codara-studio MCP server, the cora
  // CLI) read the URL and token from the mode-600 agent-socket.json in the
  // Codara home instead. Inherited values go too, so a Studio started from
  // another Studio's pane cannot hand its panes the outer app's credentials.
  for (const key of AGENT_SOCKET_ENV_KEYS) {
    if (!isExplicit(key)) delete env[key];
  }
  // Lets the MCP server place the terminals an agent opens beside its own
  // pane (terminal.create callerPaneId).
  env.SPARK_AGENT_PANE_ID = paneId;
  // From a Studio started by an agent in another Studio's Chat.
  delete env.SPARK_IN_CHAT;
  // The pane's `claude` and `codex` shell functions read Codara's per-launch
  // flags from this folder, replacing one inherited from another Studio's
  // pane. Exported even while the boot pass is still writing the files: the
  // shell defines its functions only when the variable is set at its start.
  env.SPARK_AGENT_ARGS_DIR = agentArgsDir();
  if (process.platform !== "win32") {
    env.SPARK_PI_LAUNCHER = unpackedPath(join(app.getAppPath(), "out", "shell-integration", "pi-launch.cjs"));
  }
}

/**
 * The pane's own socket credential, scoped to opening terminals over this
 * pane or in a new tab beside it (`codara-pane`). Call after the account
 * selections, which rebuild the environment. An inherited pair names another
 * Studio's pane and never survives. Returns the call that revokes it.
 */
export function applyPaneSocketAccess(env: Record<string, string>, paneId: string, options?: { keepEarlier?: boolean }): (() => void) | undefined {
  for (const key of PANE_SOCKET_ENV_KEYS) delete env[key];
  const access = mintPaneSocketCapability(paneId, options);
  if (!access) return undefined;
  Object.assign(env, access.environment);
  withPaneHelperOnPath(env, paneHelperBinDir());
  return access.revoke;
}
