import { isPastId, type ChatOpenRequest, type ChatEngineState, type ChatSettings } from "@shared/chat-engine";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { AGENT_SESSION_RUNTIMES, type AgentSessionRuntime } from "@shared/agent-sessions";
import { isRemotePath } from "@shared/remote";
import { isSafeSessionId } from "@shared/session-search";
import type { RuntimeState } from "@shared/types";
import {
  ANTIGRAVITY_CONTINUE_SESSION_ID, agentLaunchCommand, buildAgentResumeCommand, type AgentPermission,
} from "../workers/launch-commands";
import { createManualAgentLaunchWorker } from "./terminalAgentState";
import { agentBrandColor } from "../lib/agent-brand";
import type { TerminalAgentSession, TerminalLeaf, TerminalLeafEngineChat, TerminalLeafWorker, TerminalTab } from "./types";

// A pane's session in Chat (TerminalLeaf.engineChat), pure part: what a leaf
// holds on each side of a switch, and what the saved layout may bring back.

/** The pane shows Chat. In a handoff it still, or already, shows the terminal. */
export function showsEngineChat(leaf: Pick<TerminalLeaf, "engineChat">): boolean {
  return Boolean(leaf.engineChat && !leaf.engineChat.handoff);
}

/**
 * The conversation a pane comes back with when its agent does not run: asleep,
 * restored and not started yet, or a chat, whose agent may also run now. An
 * agent that ended in its terminal has none.
 */
export function restingAgent(leaf: TerminalLeaf): { runtime: AgentSessionRuntime; sessionId: string } | null {
  if (leaf.engineChat?.handoff) return null;
  const { engineChat, agentSession } = leaf;
  if (engineChat) return engineChat.nativeSessionId ? { runtime: engineChat.runtime, sessionId: engineChat.nativeSessionId } : null;
  if (isRemotePath(leaf.cwd)) return null;
  return agentSession?.sessionId && (leaf.hibernation || leaf.bootResume === true)
    ? { runtime: agentSession.runtime, sessionId: agentSession.sessionId } : null;
}

const ACCOUNT_ID = /^(?:personal|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);

function validSettings(value: unknown): ChatSettings | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { model, effort, fastMode, permissionMode } = value as Record<string, unknown>;
  const settings: ChatSettings = {
    ...(text(model, 200) ? { model } : {}),
    ...(text(effort, 64) ? { effort } : {}),
    ...(typeof fastMode === "boolean" ? { fastMode } : {}),
    ...(text(permissionMode, 64) ? { permissionMode } : {}),
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

/** The part that is saved. localStorage is user-editable, so anything else is dropped. */
export function savedEngineChat(value: unknown): TerminalLeafEngineChat | null {
  if (!value || typeof value !== "object") return null;
  const chat = value as Partial<TerminalLeafEngineChat>;
  if (!AGENT_SESSION_RUNTIMES.includes(chat.runtime!) || !text(chat.cwd, 8192)) return null;
  if (chat.nativeSessionId != null && !(text(chat.nativeSessionId, 256) && isSafeSessionId(chat.nativeSessionId))) return null;
  if (chat.accountProfileId !== undefined && !ACCOUNT_ID.test(String(chat.accountProfileId))) return null;
  const settings = validSettings(chat.settings);
  return {
    runtime: chat.runtime!,
    nativeSessionId: chat.nativeSessionId ?? null,
    cwd: chat.cwd,
    ...(chat.accountProfileId ? { accountProfileId: chat.accountProfileId } : {}),
    ...(settings ? { settings } : {}),
    ...(isPastId(chat.continues) ? { continues: chat.continues } : {}),
    ...(chat.untold === true ? { untold: true } : {}),
    ...(chat.asksFirst === true ? { asksFirst: true } : {}),
  };
}

/** What the terminal must keep of this chat's permission mode. */
export function chatPermission(chat: Pick<TerminalLeafEngineChat, "runtime" | "settings" | "asksFirst">): AgentPermission | undefined {
  const mode = chat.settings?.permissionMode;
  if (!mode && !chat.asksFirst) return undefined;
  return { runtime: chat.runtime, ...(mode ? { mode } : {}), ...(chat.asksFirst ? { asksFirst: true } : {}) };
}

/** From the saved layout. A damaged one asks first: dropping it would skip permissions. */
export function savedAgentPermission(value: unknown, runtime: AgentPermission["runtime"] | undefined): AgentPermission | undefined {
  if (value === undefined || value === null) return undefined;
  const { runtime: saved, mode, asksFirst } = (typeof value === "object" ? value : {}) as Partial<AgentPermission>;
  if (AGENT_SESSION_RUNTIMES.includes(saved!) && (mode === undefined || text(mode, 64)) && (asksFirst === undefined || asksFirst === true)) {
    return { runtime: saved!, ...(mode ? { mode } : {}), ...(asksFirst ? { asksFirst: true } : {}) };
  }
  return runtime ? { runtime, asksFirst: true } : undefined;
}

export function sessionAccount(session: Pick<TerminalAgentSession,
  "nativeClaudeProfileId" | "nativeCodexProfileId" | "nativeGrokProfileId"> | null | undefined, runtime: string): string | undefined {
  if (runtime === "claude") return session?.nativeClaudeProfileId;
  if (runtime === "codex") return session?.nativeCodexProfileId;
  return runtime === "grok" ? session?.nativeGrokProfileId : undefined;
}

export function sessionPointer(chat: TerminalLeafEngineChat, capturedAt: string): TerminalAgentSession | null {
  if (!chat.nativeSessionId) return null;
  const account = chat.accountProfileId;
  return {
    runtime: chat.runtime,
    sessionId: chat.nativeSessionId,
    cwd: chat.cwd,
    capturedAt,
    active: true,
    ...(account && chat.runtime === "claude" ? { nativeClaudeProfileId: account } : {}),
    ...(account && chat.runtime === "codex" ? { nativeCodexProfileId: account } : {}),
    ...(account && chat.runtime === "grok" ? { nativeGrokProfileId: account } : {}),
  };
}

export function chatOpenRequest(chat: TerminalLeafEngineChat, paneId: string, workspaceId: string | null | undefined): ChatOpenRequest {
  // A pane that asked first in its terminal must not start in Auto here.
  const asks = chat.runtime === "claude" && chat.asksFirst && !chat.nativeSessionId && !chat.settings?.permissionMode;
  return {
    runtime: chat.runtime,
    cwd: chat.cwd,
    paneId,
    ...(workspaceId ? { workspaceId } : {}),
    ...(chat.nativeSessionId ? { nativeSessionId: chat.nativeSessionId } : {}),
    ...(chat.settings || asks ? { settings: { ...chat.settings, ...(asks ? { permissionMode: "default" } : {}) } } : {}),
    ...(chat.accountProfileId ? { accountProfileId: chat.accountProfileId } : {}),
    ...(chat.continues ? { continues: chat.continues } : {}),
  };
}

/** A tab still named after its agent follows the change to another one. */
export function tabOfAgent<T extends Pick<TerminalTab, "title" | "color">>(tab: T, before: TerminalLeaf, after: TerminalLeaf): T {
  const from = before.engineChat?.runtime;
  const to = after.engineChat?.runtime;
  if (!from || !to || from === to) return tab;
  return {
    ...tab,
    ...(tab.title === AGENT_CLI_LABELS[from] ? { title: AGENT_CLI_LABELS[to] } : {}),
    ...(tab.color === agentBrandColor(from) ? { color: agentBrandColor(to) } : {}),
  };
}

/** The leaf once Chat owns the session: nothing left that could start its CLI. */
export function leafInChat(leaf: TerminalLeaf, chat: TerminalLeafEngineChat, worker: TerminalLeafWorker | null = null): TerminalLeaf {
  const {
    autorun: _autorun, agentSession: _agentSession, hibernation: _hibernation, bootResume: _bootResume,
    agentPermission: _agentPermission, restoreAsleep: _restoreAsleep, scrollback: _scrollback, delegated: _delegated,
    agentView: _agentView,
    nativeClaudeProfileId: _claude, nativeGrokProfileId: _grok, detectedUrl: _url, ...rest
  } = leaf;
  const { handoff: _handoff, ...engineChat } = chat;
  return { ...rest, cwd: leaf.cwd ?? chat.cwd, worker, engineChat };
}

/**
 * Whether this pane's agent may move to Chat. Panes that belong to someone
 * else (another machine, a phone, Cora, the agent that started them) are
 * driven through their terminal, so they stay there.
 */
export function mayOpenInChat(leaf: TerminalLeaf): boolean {
  return mayStartInChat(leaf) && !isRemotePath(leaf.cwd);
}

function mayStartInChat(leaf: TerminalLeaf): boolean {
  return !leaf.engineChat && !leaf.content &&
    !leaf.machineAttachment && !leaf.guestSession && !leaf.origin && !leaf.openedBy && !leaf.agentOwner &&
    !leaf.delegated && leaf.worker?.source !== "spark";
}

/**
 * A pane saved while its Chat was a view over the terminal, now that the
 * session to bring back is known (null: none). Without one it is a terminal.
 */
export function savedChatLeaf(leaf: TerminalLeaf, session: TerminalAgentSession | null | undefined): TerminalLeaf {
  if (!leaf.agentView) return leaf;
  const { agentView: _agentView, ...terminal } = leaf;
  if (!session?.sessionId || session.sessionId === ANTIGRAVITY_CONTINUE_SESSION_ID || !mayOpenInChat(leaf)) return terminal;
  const account = sessionAccount(session, session.runtime);
  const kept = leaf.agentPermission?.runtime === session.runtime ? leaf.agentPermission : null;
  const chat = savedEngineChat({
    runtime: session.runtime, nativeSessionId: session.sessionId, cwd: session.cwd ?? leaf.cwd,
    ...(account ? { accountProfileId: account } : {}),
    ...(kept?.mode ? { settings: { permissionMode: kept.mode } } : {}),
    ...(kept?.asksFirst ? { asksFirst: true } : {}),
  });
  return chat ? leafInChat(terminal, chat) : terminal;
}

/**
 * A launch in Chat view opens an engine chat instead of a terminal with the
 * agent typed into it. Only plain launches and resumes convert: a fork or a
 * command with its own flags means something only the CLI can do.
 */
export function engineChatLaunch(leaf: TerminalLeaf): TerminalLeaf {
  if (!mayStartInChat(leaf)) return leaf;
  const worker = leaf.worker;
  const runtime = worker?.source === "manual" ? worker.runtime : undefined;
  const cwd = leaf.agentSession?.cwd ?? leaf.cwd;
  if (!worker || !runtime || !cwd || (runtime === "antigravity" && isRemotePath(cwd))) return leaf;
  const session = leaf.agentSession?.sessionId ? leaf.agentSession : null;
  if (session && (session.runtime !== runtime || session.sessionId === ANTIGRAVITY_CONTINUE_SESSION_ID)) return leaf;
  if (leaf.autorun?.trim() !== (session ? buildAgentResumeCommand(session) : agentLaunchCommand(runtime))) return leaf;
  const account = sessionAccount(session, runtime) ?? sessionAccount(worker, runtime);
  return leafInChat(leaf, {
    runtime,
    nativeSessionId: session?.sessionId ?? null,
    cwd,
    ...(account ? { accountProfileId: account } : {}),
  }, chatWorker(runtime, leaf.paneId, "starting"));
}

const CHIP: Record<ChatEngineState, RuntimeState | null> = {
  starting: "launching", idle: "idle", working: "working", waiting: "blocked", closing: "idle", closed: null, failed: "error",
};

/** The chip an engine chat shows, in the words every agent surface already reads. */
export function chatWorker(runtime: TerminalLeafEngineChat["runtime"], paneId: string, state: ChatEngineState): TerminalLeafWorker | null {
  const runtimeState = CHIP[state];
  return runtimeState ? { ...createManualAgentLaunchWorker(runtime, paneId), runtimeState } : null;
}
