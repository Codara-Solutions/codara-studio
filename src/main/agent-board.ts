// Main's side of the rail's Agents view: the terminal notifier's per-pane
// activity, completed with the CLI account each pane was started on and the
// title its agent program gave the conversation, and the coalesced "changed"
// ping (agent-board-signal.ts) sent to the window.
// Cora runs need nothing from here: the renderer already holds every run.

import type { TerminalAgentActivity } from "@shared/agent-board";
import type { IpcHandle } from "./ipc";
import { onAgentBoardChanged, signalAgentBoardChanged, subscribeAgentBoardChanged } from "./agent-board-signal";
import { latestSessionStart } from "./agent-session-registry";
import { createSessionTitleCache } from "./agent-session-titles";
import { readTranscriptTitles } from "./agent-sleep-summary";
import { activeWindow } from "./notify/deliver";
import * as pty from "./pty-manager";
import { terminalAgentActivitySnapshot } from "./terminal-agent-notify";

function accountProfileId(entry: TerminalAgentActivity): string | null {
  if (entry.runtime === "claude") return pty.nativeClaudeProfileId(entry.paneId) ?? null;
  if (entry.runtime === "codex") return pty.nativeCodexProfileId(entry.paneId) ?? null;
  if (entry.runtime === "grok") return pty.nativeGrokProfileId(entry.paneId) ?? null;
  return null;
}

function sessionStartOf(paneId: string, runtime: TerminalAgentActivity["runtime"]) {
  const start = latestSessionStart(paneId);
  return start && start.runtime === runtime ? start : null;
}

const sessionTitles = createSessionTitleCache({
  transcriptOf: (paneId, runtime) => sessionStartOf(paneId, runtime)?.transcriptPath ?? null,
  read: (path, runtime, previous) => readTranscriptTitles(path, runtime, previous),
  changed: signalAgentBoardChanged,
});

export function agentBoardActivity(): TerminalAgentActivity[] {
  const snapshot = terminalAgentActivitySnapshot();
  sessionTitles.noteActivity(snapshot);
  return snapshot.map((entry) => ({
    ...entry,
    accountProfileId: accountProfileId(entry),
    programTitle: sessionTitles.titleFor(entry.paneId, entry.runtime),
    conversationId: sessionStartOf(entry.paneId, entry.runtime)?.sessionId ?? null,
  }));
}

export function registerAgentBoardIpc(handle: IpcHandle): void {
  handle("agentBoard:activity", async () => agentBoardActivity());
  onAgentBoardChanged(() => {
    const win = activeWindow();
    if (!win || win.webContents.isDestroyed()) return;
    win.webContents.send("agent-board:changed");
  });
  // A turn that ends or a session that starts reaches the board as this
  // ping; the titles are read then, whether or not the view reads activity.
  subscribeAgentBoardChanged(() => sessionTitles.noteActivity(terminalAgentActivitySnapshot()));
}
