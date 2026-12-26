import { latestSessionStart, subscribeSessionBinds } from "./agent-session-registry";
import { AgentSessions } from "./agent-sessions";
import { agentTerminals } from "./agent-terminal-lifecycle";
import { codaraHome } from "./codara-home";
import { onTerminalAgentTurnEnded, onTerminalAgentTurnStarted, onTerminalPaneRemoved, terminalAgentSessionLive } from "./terminal-agent-notify";

let current: AgentSessions | null = null;

/** The agent socket and Chat share one subscription to live turn and pane events. */
export function agentSessions(): AgentSessions {
  if (!current) {
    const store = new AgentSessions({
      dir: codaraHome(),
      live: terminalAgentSessionLive,
      binding: latestSessionStart,
      log: (message) => console.warn(`[agent-sessions] ${message}`),
    });
    subscribeSessionBinds((binding) => store.noteBinding(binding));
    onTerminalAgentTurnStarted((paneId, at, source) => store.noteTurnStart(paneId, at, source));
    onTerminalAgentTurnEnded((event) => store.noteTurnEnd(event));
    onTerminalPaneRemoved((paneId) => store.notePaneClosed(paneId));
    // A dev server started inside a session must not open it to other agents.
    agentTerminals.keepOwnerOf((paneId) => store.holdsPane(paneId));
    current = store;
  }
  return current;
}
