// Resolve only the panes involved in this call. In particular a command-line
// codara-tool invocation gets a new pid each time; its parent agent does not.
import { agentBoardActivity } from "./agent-board";
import { lastExplicitSwitch } from "./agent-session-registry";
import { isSessionPane } from "@shared/agent-sessions";
import { chatInPane, chatSession, openChats, sessionChatPlace } from "./chat-engine/studio-panes";
import { antigravityOpenConversations } from "./antigravity-presence";
import { agentProcessForPane, openRollouts, sessionFromOpenRollouts } from "./codex-session-tracker";
import {
  codaraGrokCliAccountRootDir, defaultPersonalGrokHomeDir, grokCliManagedProfilePaths, isGrokCliManagedProfileId,
} from "./orchestration/grok-cli-account-profiles";
import { activeGrokSessions } from "./orchestration/grok-sessions";
import { ompOpenFiles, ompOpenSession } from "./omp-session-tracker";
import { processesUnder, processChainIn, processStartMs } from "./owned-process-tree";
import { sessionPid } from "./pty-manager";
import type { InboxPane } from "./session-inbox";
import { terminalAgentAnswerEvidence, terminalPanePlacement } from "./terminal-agent-notify";

let refreshPi: (() => Promise<void>) | undefined;
export function setInboxPiRefresh(refresh: () => Promise<void>): void {
  refreshPi = refresh;
}

type Listed = Omit<InboxPane, "process" | "lastInput"> & { accountProfileId?: string | null };

/** The board's agents, and those a session runs with no tab, which the board does not list. */
function activity(): Listed[] {
  const board = agentBoardActivity();
  const shown = new Set(board.map((pane) => pane.paneId));
  return [...board, ...openChats().flatMap((chat) => {
    const place = chat.paneId && !shown.has(chat.paneId) ? sessionChatPlace(chat.paneId) : null;
    const since = Date.parse(chatSession(chat)?.timestamp ?? "");
    return place && since ? [{
      paneId: chat.paneId!, workspaceId: place.workspaceId, runtime: chat.runtime, sessionSince: since,
      conversationId: chat.nativeSessionId, conversationSince: null,
    }] : [];
  })];
}

export async function inboxPanes(
  paneIds: readonly string[],
  caller?: { paneId: string; pid: unknown },
  verifiedProcesses?: NonNullable<Awaited<ReturnType<typeof processesUnder>>>,
): Promise<InboxPane[]> {
  const wanted = new Set(paneIds);
  const panes = activity().filter((pane) => wanted.has(pane.paneId));
  const rootOf = (paneId: string) => chatInPane(paneId)?.pid ?? sessionPid(paneId);
  const roots = new Map(panes.map(({ paneId }) => [paneId, rootOf(paneId)]));
  const pids = [...roots.values()].filter((pid): pid is number => pid !== null);
  if (!pids.length) return [];
  if (panes.some((pane) => pane.runtime === "pi")) await refreshPi?.();
  const processes = verifiedProcesses ?? await processesUnder(pids).catch(() => null);
  if (!processes) return [];
  const chain = typeof caller?.pid === "number" ? processChainIn(processes, caller.pid) : null;
  const live = panes.flatMap((pane) => {
    const root = roots.get(pane.paneId);
    // Studio started a chat's agent itself, with no shell above it.
    const agent = root && (chatInPane(pane.paneId) ? { pid: root, runtime: pane.runtime } : agentProcessForPane(root, processes));
    if (!agent || agent.runtime !== pane.runtime) return [];
    if (pane.paneId === caller?.paneId && !chain?.includes(agent.pid)) return [];
    const proc = processes.find((p) => p.pid === agent.pid);
    const start = proc && processStartMs(proc.startedAt);
    return start == null ? [] : [{ pane, pid: agent.pid, start }];
  });
  // The background Codex tracker backs off for a minute after a bind.
  // Read only these agents' open rollouts so /resume is effective now.
  const rollouts = await openRollouts(live.filter(({ pane }) => pane.runtime === "codex" && !chatInPane(pane.paneId)).map(({ pid }) => pid));
  const ompFiles = await ompOpenFiles(live.filter(({ pane }) => pane.runtime === "omp" && !chatInPane(pane.paneId)).map(({ pid }) => pid));
  const probed = await Promise.all(live.map(async ({ pane, pid, start }) => {
    if (chatInPane(pane.paneId)) return undefined;
    if (pane.runtime === "codex") {
      const rollout = await sessionFromOpenRollouts(rollouts?.get(pid) ?? []);
      return rollout ? [rollout.sessionId] : [];
    }
    if (pane.runtime === "omp") {
      const binding = await ompOpenSession(ompFiles?.get(pid) ?? []);
      return binding ? [binding.sessionId] : [];
    }
    if (pane.runtime === "antigravity") return antigravityOpenConversations(pid);
    if (pane.runtime === "grok") {
      const home = pane.accountProfileId && isGrokCliManagedProfileId(pane.accountProfileId)
        ? grokCliManagedProfilePaths(codaraGrokCliAccountRootDir(), pane.accountProfileId).homeDir
        : defaultPersonalGrokHomeDir();
      return activeGrokSessions(home, pid, start);
    }
    return undefined;
  }));
  const current = new Map(activity().map((pane) => [pane.paneId, pane]));
  return live.flatMap(({ pane, pid, start }, index) => {
    const { paneId, workspaceId, runtime, sessionSince } = pane;
    const now = current.get(paneId);
    const evidence = isSessionPane(paneId) && !terminalPanePlacement(paneId) ? { running: true, lastUserInputAt: sessionSince } : terminalAgentAnswerEvidence(paneId);
    if (!evidence?.running || rootOf(paneId) !== roots.get(paneId) ||
        now?.sessionSince !== sessionSince || now.runtime !== runtime || now.workspaceId !== workspaceId) return [];
    const chat = chatInPane(paneId);
    if (chat) {
      return [{ paneId, workspaceId, runtime, sessionSince, process: pid + "@" + start, lastInput: evidence.lastUserInputAt,
        conversationId: chat.nativeSessionId, conversationSince: null, named: true as const }];
    }
    const direct = probed[index];
    if (direct && direct.length > 1) return [];
    return [{
      paneId, workspaceId, runtime, sessionSince, process: pid + "@" + start, lastInput: evidence.lastUserInputAt,
      conversationId: direct === undefined ? now.conversationId : direct?.[0] ?? null,
      conversationSince: runtime === "claude" ? lastExplicitSwitch(paneId) ?? now.conversationSince
        : runtime === "pi" ? now.conversationSince : null,
    }];
  });
}
