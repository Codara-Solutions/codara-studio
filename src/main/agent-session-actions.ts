import { agentSessionLive, sessionEngine, type AgentSessionRecord, type ChatChild, type ChatParent, type SessionChatOpening, type SessionReturn } from "@shared/agent-sessions";
import type { PermissionLimit } from "@shared/agent-permission";
import { agentSessions, sessionChats } from "./agent-session-store";
import { sessionBusy, sessionCapMessage, sessionControlRefusal } from "./agent-sessions";
import { terminalAgentHibernationEvidence, terminalPanePlacement } from "./terminal-agent-notify";

/** What the agent that started a session without a tab asks of it. Resolves to why not, or null. */
export async function sessionChatAction(action: string, record: AgentSessionRecord, input: {
  text: string; autoClose: boolean; limit(): Promise<PermissionLimit | null>; gone(): boolean; listen(): void;
}): Promise<string | null> {
  const sessions = agentSessions();
  const { status } = sessions.state(record);
  if (input.gone()) return "The caller disconnected.";
  // Its own turn has ended, so this one is the user's.
  if (record.turnEndedAt !== null && agentSessionLive(status)) return "The user is talking with it now. Try again when that turn ends.";
  if (status === "needs_you") return "It is waiting for the user, who answers in its panel.";
  if (action === "interrupt") return sessionChats().stop(record);
  if (action === "close" && input.autoClose && (record.chat?.userAt ?? 0) > record.startedAt) return "The user wrote to this session. It stays open.";
  if (action === "message" && status === "working") return sessionChats().steer(record, input.text, input.limit);
  if (agentSessionLive(status)) return sessionBusy(record);
  if (action === "close") return sessionChats().close(record);
  // The process it needs counts until the message is in.
  const release = sessions.reserve();
  if (!release) return sessionCapMessage();
  try {
    input.listen();
    return await sessionChats().message(record, input.text, input.limit);
  } finally {
    release();
  }
}

/** The user opens a session that has no tab. */
export async function openSessionForUser(sessionId: string): Promise<SessionChatOpening | string> {
  const sessions = agentSessions();
  await sessions.load();
  const record = sessions.get(sessionId);
  if (!record) return "This session is no longer saved.";
  const opening = sessionChats().opening(record);
  if (typeof opening === "string") return opening;
  const saved = await sessionChats().saved(record);
  return { title: record.title, opening, ...(saved ? { saved } : {}) };
}

/** The user puts a session's tab back beside the chat that started it. */
export async function returnSessionForUser(sessionId: string): Promise<SessionReturn | string> {
  const sessions = agentSessions();
  await sessions.load();
  const record = sessions.get(sessionId);
  if (!record?.chat || !record.parent) return "Studio does not know which chat started it.";
  // A parent without a tab is itself shown beside the one that started it.
  const passed = new Set<string>();
  for (let up: ChatParent | undefined = record.parent; up && !passed.has(up.paneId); up = sessions.get(up.paneId)?.parent) {
    passed.add(up.paneId);
    const place = terminalPanePlacement(up.paneId);
    if (!place) continue;
    if (terminalPanePlacement(sessionId)) sessions.keepWithoutTab(sessionId);
    return { parent: record.parent, place: { workspaceId: place.workspaceId, tabId: place.tabId, paneId: up.paneId } };
  }
  return "The chat that started it is closed.";
}

const CONTINUE = "The user stopped you by accident. Continue your task from the work you already did.";

/** The user sets a stopped session to work again. Its answer still goes to the agent that started it. */
export async function continueSessionForUser(parent: ChatParent, sessionId: string): Promise<string | null> {
  const sessions = agentSessions();
  await sessions.load();
  const record = sessions.startedBy(parent).find((entry) => entry.id === sessionId);
  if (!record?.chat) return "This chat did not start that session.";
  if (!record.stopped || agentSessionLive(sessions.state(record).status)) return "It is not stopped now.";
  const release = sessions.reserve();
  if (!release) return sessionCapMessage();
  try {
    // The user asks, so the limit of the chat that started it does not apply.
    return await sessionChats().message(record, CONTINUE, async () => null);
  } finally {
    release();
  }
}

// A CLI that asks something before its first turn reports nothing to Studio.
const SLOW_START_MS = 20_000;

/** What a chat shows of the sessions its agent started. Reads only what Studio already knows. */
export async function readChatChildren(parent: ChatParent): Promise<ChatChild[]> {
  const sessions = agentSessions();
  await sessions.load();
  return sessions.startedBy(parent).map((record) => {
    const { tool, finalMessage } = sessions.view(record);
    const { status, detail: said } = sessions.state(record);
    const detail = said ?? (status === "starting" && Date.now() - record.startedAt > SLOW_START_MS ? "Not started yet. It may be asking something in its tab." : undefined);
    const place = record.closedAt === null ? terminalPanePlacement(record.paneId) : null;
    const ended = status === "finished" || status === "failed" ? record.turnEndedAt : status === "closed" ? record.closedAt : null;
    return {
      id: record.id, runtime: record.runtime, ...sessionEngine(record), title: record.title, status,
      startedAt: record.startedAt, promptAt: record.promptAt,
      ...(detail ? { detail } : {}), ...(tool ? { activity: tool } : {}), ...(ended ? { endedAt: ended } : {}),
      ...(finalMessage ? { answer: finalMessage } : {}),
      ...(record.workspaceId !== record.callerWorkspaceId && record.workspaceName ? { workspace: record.workspaceName } : {}),
      ...(place && (record.chat || place.workspaceId === record.workspaceId && place.tabId === record.tabId)
        ? { place: { workspaceId: place.workspaceId, tabId: place.tabId, paneId: record.paneId } } : record.chat || record.closedAt !== null && record.nativeSessionId ? { panel: true as const } : {}),
      ...(record.stopped && (status === "finished" || status === "closed") ? { stopped: true as const } : {}),
      canStop: record.chat ? status === "working" || status === "needs_you" : !!place && sessionControlRefusal("interrupt", record, status, terminalAgentHibernationEvidence(record.paneId)) === null,
    };
  });
}
