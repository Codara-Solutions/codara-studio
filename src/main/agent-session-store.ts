import { isSessionPane, type AgentSessionRecord } from "@shared/agent-sessions";
import type { SessionTranscriptMessage } from "@shared/session-search";
import { SessionChats } from "./agent-session-chats";
import { latestSessionStart, subscribeSessionBinds } from "./agent-session-registry";
import { AgentSessions } from "./agent-sessions";
import { agentTerminals } from "./agent-terminal-lifecycle";
import { codaraHome } from "./codara-home";
import {
  onTerminalAgentTurnEnded, onTerminalAgentTurnStarted, onTerminalPaneRemoved, terminalAgentSessionLive, terminalPanePlacement,
} from "./terminal-agent-notify";

/** From the agent's own file, else from the session index. Neither needs its process. */
async function readMessages({ id, runtime, nativeSessionId }: AgentSessionRecord): Promise<SessionTranscriptMessage[]> {
  if (!nativeSessionId) return [];
  const { paneTranscript } = await import("./pane-transcript-reader");
  const own = await paneTranscript(id, runtime, nativeSessionId, true);
  if (own?.messages.length) return own.messages;
  return (await (await import("./session-search/service")).sessionTranscript(`${runtime}:${nativeSessionId}`))?.messages ?? [];
}

let current: { sessions: AgentSessions; chats: SessionChats } | null = null;

function stores(): { sessions: AgentSessions; chats: SessionChats } {
  if (!current) {
    const store: AgentSessions = new AgentSessions({
      dir: codaraHome(),
      live: (paneId) => isSessionPane(paneId) ? chats.live(paneId) : terminalAgentSessionLive(paneId),
      binding: latestSessionStart,
      log: (message) => console.warn(`[agent-sessions] ${message}`),
    });
    const chats: SessionChats = new SessionChats({
      sessions: store,
      open: async (request) => (await import("./chat-engine/ipc")).openSessionChat(request),
      makeRoom: async (chat) => (await import("./chat-engine/ipc")).makeRoomInChat(chat),
      transcript: readMessages,
      inTab: (paneId) => terminalPanePlacement(paneId) !== null,
    });
    subscribeSessionBinds((binding) => store.noteBinding(binding));
    onTerminalAgentTurnStarted((...turn) => store.noteTurnStart(...turn));
    // A session's chat moved to a tab is still told by its engine.
    onTerminalAgentTurnEnded((event) => { if (!isSessionPane(event.paneId)) store.noteTurnEnd(event); });
    onTerminalPaneRemoved((paneId) => store.notePaneRemoved(paneId));
    // A dev server started inside a session must not open it to other agents.
    agentTerminals.keepOwnerOf((paneId) => store.holdsPane(paneId));
    current = { sessions: store, chats };
  }
  return current;
}

/** The agent socket and Chat share one subscription to live turn and pane events. */
export const agentSessions = (): AgentSessions => stores().sessions;

/** The chats of the sessions that have no tab. */
export const sessionChats = (): SessionChats => stores().chats;
