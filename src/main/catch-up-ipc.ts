// The Catch-up panel's wiring: the store (catch-up.ts) on the terminal
// notifier's report feed while the setting is on, its calls, and the
// "changed" ping when new highlights or reports arrive or the user acts.
// Got it also writes the session's record under workspace-data/<ws>/catch-up.
// Explain more sends one line to the agent (createAgentPaneDelivery), never a
// key that interrupts; codara_catch_up_read reads the caller's own notes.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { catchUpOpenQuestions, type CatchUpAgentRun, type CatchUpPane } from "@shared/catch-up";
import { catchUpExplainRefusal, catchUpExplainUndelivered } from "@shared/catch-up-notes";
import { studioTypedLine } from "@shared/studio-message";
import { codaraHome } from "./codara-home";
import { CATCH_UP_FILE, CatchUpStore, parseCatchUpNoteRefs, parseCatchUpSeen, type CatchUpExplainResult, type CatchUpStoreDeps } from "./catch-up";
import { logMain } from "./file-log";
import type { IpcHandle } from "./ipc";
import { AGENT_SESSION_QUIET_INPUT_MS } from "./agent-sessions";
import { subscribeSessionBinds } from "./agent-session-registry";
import { antigravityPaneConversation } from "./antigravity-cli";
import { chatInPane, sendToChat } from "./chat-engine/studio-panes";
import { leaveInPaneMailbox } from "./pane-mailbox-live";
import { createAgentPaneDelivery, createAgentPaneTyper } from "./ci-agent-nudge";
import { activeWindow } from "./notify/deliver";
import { provideCatchUpPin, provideCatchUpRead } from "./preview-tools/catch-up";
import * as pty from "./pty-manager";
import { loadPreferences, onPreferenceChange } from "./preferences-store";
import { noteTerminalUserInput, onTerminalAgentReport, onTerminalAgentTurnEnded, onTerminalPaneRemoved, terminalAgentHibernationEvidence, type TerminalNotifyPaneEntry } from "./terminal-agent-notify";
import { foregroundProcessGroup } from "./terminal-foreground";
import { workspaceDataDir, workspaceDataRoot } from "./workspace-data";
import { workspaceStatusService } from "./workspace-status/service";

let store: CatchUpStore | null = null;
let messages: CatchUpStoreDeps["messages"];

/** Reuse the same pane-verified, local transcript reader as chat. */
export function provideCatchUpMessages(reader: NonNullable<CatchUpStoreDeps["messages"]>): void {
  messages = reader;
}

export function syncCatchUpPanes(workspaceId: string, entries: readonly TerminalNotifyPaneEntry[]): void {
  store?.sync(workspaceId, entries);
}

/** The subagents of a conversation that ended, as Catch-up read them. */
export function catchUpAgentRuns(paneId: string, sessionId: string): CatchUpAgentRun[] {
  const pane = store?.list().find((entry) => entry.paneId === paneId);
  return pane?.sessionId === sessionId ? pane.agents ?? [] : [];
}

/** The panes whose last report left a question open, each with that question; none while the setting is off. */
export function openCatchUpQuestions(): Record<string, string> {
  return store ? catchUpOpenQuestions(store.list()) : {};
}

export function catchUpInboxCollected(...args: Parameters<CatchUpStore["inboxCollected"]>): void {
  store?.inboxCollected(...args);
}

export function catchUpInboxSent(...args: Parameters<CatchUpStore["inboxSent"]>): void {
  store?.inboxSent(...args);
}

const deliver = createAgentPaneDelivery({
  mailbox: leaveInPaneMailbox,
  type: createAgentPaneTyper({
    hasSession: pty.hasSession,
    shellPid: (paneId) => pty.hibernationSessionInfo(paneId)?.pid ?? null,
    foregroundGroup: (pid) => foregroundProcessGroup(pid),
    inject: (paneId, line, opts) => pty.inject(paneId, line, opts),
    noteSubmit: (paneId, line) => noteTerminalUserInput(paneId, undefined, line, undefined, true),
  }),
  log: (line) => logMain("catch-up", line),
});

/**
 * Explain more's line to the agent in `paneId` (catchUpExplainRefusal says
 * when not): a Claude Code session Studio launched reads it from its mailbox;
 * otherwise one paste and Enter, never a key that interrupts.
 */
async function explainInPane(paneId: string, line: string): Promise<string | null> {
  const chat = chatInPane(paneId);
  if (chat) {
    if (chat.current.state === "waiting") return "It is waiting on a question in its tab.";
    return sendToChat(chat, studioTypedLine(line), "studio");
  }
  if (pty.hibernationSessionInfo(paneId)?.remote) return "Ask the agent in Terminal on its machine.";
  const refusalNow = (): string | null =>
    catchUpExplainRefusal(terminalAgentHibernationEvidence(paneId), pty.hasSession(paneId), Date.now(), AGENT_SESSION_QUIET_INPUT_MS);
  const refusal = refusalNow();
  if (refusal) return refusal;
  const claude = terminalAgentHibernationEvidence(paneId)?.runtime === "claude";
  // Typed, a Claude draft left alone a while is stashed and comes back after.
  // Asked again before typing: an untaken mailbox message takes seconds.
  let unsure = false;
  const sent = await deliver(paneId, line, { claude, stashDraft: claude, wanted: () => refusalNow() === null, onUnsure: () => (unsure = true) });
  return sent ? null : catchUpExplainUndelivered(refusalNow(), unsure);
}

export function catchUpInput(paneId: string, data: string): void {
  store?.input(paneId, data);
}

export function catchUpRevision(paneId: string): void {
  void store?.refresh(paneId);
}

/** The user closed a pane (pty:dispose). */
export function forgetCatchUpPane(paneId: string): void {
  store?.forget(paneId);
}

export function forgetCatchUpSession(runtime: string, id: string): void {
  store?.forgetSession(runtime, id);
}

export function registerCatchUpIpc(handle: IpcHandle): void {
  store = new CatchUpStore({
    file: join(codaraHome(), CATCH_UP_FILE),
    conversation: antigravityPaneConversation,
    messages: (paneId, runtime, sessionId) => messages?.(paneId, runtime, sessionId) ?? Promise.resolve(null),
    subscribe: (listener) => {
      const reports = onTerminalAgentReport(listener);
      const turns = onTerminalAgentTurnEnded(({ paneId, message }) => void store?.refresh(paneId, message));
      // Cold restore can publish the layout before the CLI binds its transcript.
      const binds = subscribeSessionBinds(({ paneId, active }) => { if (active) void store?.refresh(paneId); });
      const removed = onTerminalPaneRemoved(forgetCatchUpPane);
      const notes = workspaceStatusService().notes().onChange((key, note) => {
        if (key.startsWith("pane:") && note?.entry.note) store?.note(key.slice("pane:".length), note.workspaceId, note.entry.note, note.entry.updatedAt);
      });
      return () => { reports(); turns(); binds(); removed(); notes(); };
    },
    changed: (workspaceId) => {
      const win = activeWindow();
      if (!win || win.webContents.isDestroyed()) return;
      win.webContents.send("catch-up:changed", workspaceId);
    },
    recordDir: (workspaceId) => workspaceDataDir(workspaceId, "catch-up"),
    recordDirs: () => {
      try {
        return readdirSync(workspaceDataRoot(), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(workspaceDataRoot(), entry.name, "catch-up"));
      } catch {
        return [];
      }
    },
    explain: explainInPane,
    log: (line) => logMain("catch-up", line),
  });
  const live = store;
  handle("catchUp:resultFile", async (_event, workspaceId: unknown, cwd: unknown, name: unknown, preview: unknown, paneId?: unknown) =>
    (await import("./session-result-file-live")).readSessionResult(workspaceId, cwd, name, preview, paneId));
  provideCatchUpPin((...args) => live.pin(...args));
  provideCatchUpRead((paneId, sessionId) => live.readNotes(paneId, sessionId));
  void loadPreferences()
    .then((prefs) => live.setEnabled(prefs.catchUpPanel !== false))
    .catch(() => undefined);
  onPreferenceChange((key, prefs) => {
    if (key === "catchUpPanel") live.setEnabled(prefs.catchUpPanel !== false);
  });
  handle("catchUp:list", async (_event, workspaceId: unknown, paneId?: unknown): Promise<CatchUpPane[]> => {
    if (typeof workspaceId !== "string") return [];
    if (typeof paneId === "string") await live.refreshVisible(workspaceId, paneId);
    return live.list(workspaceId);
  });
  handle("catchUp:openQuestions", async (): Promise<Record<string, string>> => openCatchUpQuestions());
  handle("catchUp:gotIt", async (_event, input: unknown): Promise<CatchUpPane[]> => {
    const { workspaceId, seen } = (input ?? {}) as { workspaceId?: unknown; seen?: unknown };
    if (typeof workspaceId !== "string") return [];
    return live.gotIt(workspaceId, parseCatchUpSeen(seen));
  });
  // One note's own Got it: kept here, never sent to its agent.
  handle("catchUp:noteGotIt", async (_event, input: unknown): Promise<CatchUpPane[]> => {
    const { workspaceId, notes } = (input ?? {}) as { workspaceId?: unknown; notes?: unknown };
    if (typeof workspaceId !== "string") return [];
    return live.noteGotIt(workspaceId, parseCatchUpNoteRefs(notes));
  });
  handle("catchUp:explainMore", async (_event, input: unknown): Promise<CatchUpExplainResult> => {
    const { workspaceId, note } = (input ?? {}) as { workspaceId?: unknown; note?: unknown };
    const [ref] = parseCatchUpNoteRefs([note]);
    if (typeof workspaceId !== "string" || !ref) return { sent: false, reason: "That note is gone.", panes: [] };
    return live.explainMore(workspaceId, ref);
  });
}
