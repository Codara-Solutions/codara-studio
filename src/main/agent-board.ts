// Main's side of the rail's Agents view: the terminal notifier's per-pane
// activity, completed with the CLI account each pane was started on and the
// title its agent program gave the conversation, and the coalesced "changed"
// ping (agent-board-signal.ts) sent to the window.
// Cora runs need nothing from here: the renderer already holds every run.

import type { TerminalAgentActivity } from "@shared/agent-board";
import type { IpcHandle } from "./ipc";
import { onAgentBoardChanged, signalAgentBoardChanged, subscribeAgentBoardChanged } from "./agent-board-signal";
import { closableFinishedPanes } from "./agent-hibernation";
import { createPaneConversations } from "./agent-pane-conversation";
import { latestSessionStart, subscribeSessionBinds } from "./agent-session-registry";
import { createSessionTitleCache } from "./agent-session-titles";
import { readTranscriptTitles } from "./agent-sleep-summary";
import { chatInPane, onChatEvent, openChats } from "./chat-engine/studio-panes";
import { getTrustedMainWindow } from "./main-window-trust";
import { activeWindow } from "./notify/deliver";
import * as pty from "./pty-manager";
import { holdUntilRendererReady } from "./renderer-readiness";
import { followSettled, rememberSettled } from "./settled-agents";
import { terminalAgentActivitySnapshot } from "./terminal-agent-notify";

function accountProfileId(entry: TerminalAgentActivity): string | null {
  if (entry.runtime === "claude") return pty.nativeClaudeProfileId(entry.paneId) ?? null;
  if (entry.runtime === "codex") return pty.nativeCodexProfileId(entry.paneId) ?? null;
  if (entry.runtime === "grok") return pty.nativeGrokProfileId(entry.paneId) ?? null;
  return null;
}

const conversations = createPaneConversations(latestSessionStart);

const sessionTitles = createSessionTitleCache({
  transcriptOf: (pane) => conversations.of(pane)?.transcriptPath ?? null,
  read: (path, runtime, previous) => readTranscriptTitles(path, runtime, previous),
  changed: signalAgentBoardChanged,
});

function noteActivity(snapshot: TerminalAgentActivity[]): void {
  conversations.keep(new Set(snapshot.map((entry) => entry.paneId)));
  sessionTitles.noteActivity(snapshot);
}

export function agentBoardActivity(): TerminalAgentActivity[] {
  const snapshot = terminalAgentActivitySnapshot();
  noteActivity(snapshot);
  return snapshot.map((entry) => {
    const conversation = conversations.of(entry);
    const chat = chatInPane(entry.paneId);
    const title = chat?.current.title?.trim();
    return {
      ...entry,
      accountProfileId: chat ? chat.account ?? null : accountProfileId(entry),
      programTitle: sessionTitles.titleFor(entry) ?? (title ? { text: title, renamed: false } : null),
      conversationId: chat ? chat.nativeSessionId : conversation?.sessionId ?? null,
      conversationSince: conversation?.since ?? null,
    };
  });
}

async function tellWindow(paneId: string, settled: boolean): Promise<boolean> {
  // One that loads has no listener yet, and then sends the list it had.
  if (!getTrustedMainWindow() || !(await holdUntilRendererReady().then(() => true, () => false))) return false;
  const contents = getTrustedMainWindow()?.webContents;
  if (!contents || contents.isDestroyed()) return false;
  contents.send("agent-board:settle", { paneId, settled });
  return true;
}

let settle: ReturnType<typeof followSettled> | null = null;

/** False: no window is there to keep it. */
export const settleAgentFromPhone = async (paneId: string, settled: boolean): Promise<boolean> => (await settle?.(paneId, settled)) ?? false;

export function registerAgentBoardIpc(handle: IpcHandle): void {
  settle = followSettled({
    events: onChatEvent,
    paneOf: (chatId) => openChats().find((chat) => chat.id === chatId)?.paneId ?? null,
    tell: tellWindow,
  });
  handle("agentBoard:activity", async () => agentBoardActivity());
  handle("agentBoard:finishedPanes", async () => closableFinishedPanes());
  handle("agentBoard:settled", async (_e, paneIds: unknown) => rememberSettled(paneIds));
  onAgentBoardChanged(() => {
    const win = activeWindow();
    if (!win || win.webContents.isDestroyed()) return;
    win.webContents.send("agent-board:changed");
  });
  // A turn that ends or a session that starts reaches the board as this
  // ping; the titles are read then, whether or not the view reads activity.
  subscribeAgentBoardChanged(() => noteActivity(terminalAgentActivitySnapshot()));
  // A /clear or /resume between turns changes nothing else the board sees.
  subscribeSessionBinds(signalAgentBoardChanged);
}
