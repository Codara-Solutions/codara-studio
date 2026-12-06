// The Catch-up panel's wiring: the store (catch-up.ts) on the terminal
// notifier's report feed while the setting is on, its calls, and the
// "changed" ping, which goes out only when a turn ended or Got it was pressed.
// Got it also writes the session's record under workspace-data/<ws>/catch-up.
// Explain more sends one line to the agent (createAgentPaneDelivery), never a
// key that interrupts; codara_catch_up_read reads the caller's own notes.

import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { catchUpOpenQuestions, type CatchUpPane } from "@shared/catch-up";
import { catchUpExplainRefusal, catchUpExplainUndelivered } from "@shared/catch-up-notes";
import { codaraHome } from "./codara-home";
import { CATCH_UP_FILE, CatchUpStore, parseCatchUpNoteRefs, parseCatchUpSeen, type CatchUpExplainResult } from "./catch-up";
import { logMain } from "./file-log";
import type { IpcHandle } from "./ipc";
import { AGENT_SESSION_QUIET_INPUT_MS } from "./agent-sessions";
import { leaveInPaneMailbox } from "./pane-mailbox-live";
import { createAgentPaneDelivery, createAgentPaneTyper } from "./ci-agent-nudge";
import { activeWindow } from "./notify/deliver";
import { provideCatchUpRead } from "./preview-tools/catch-up";
import * as pty from "./pty-manager";
import { loadPreferences, onPreferenceChange } from "./preferences-store";
import { noteTerminalUserInput, onTerminalAgentReport, terminalAgentHibernationEvidence } from "./terminal-agent-notify";
import { foregroundProcessGroup } from "./terminal-foreground";
import { workspaceDataDir, workspaceDataRoot } from "./workspace-data";

let store: CatchUpStore | null = null;

const deliver = createAgentPaneDelivery({
  mailbox: leaveInPaneMailbox,
  type: createAgentPaneTyper({
    hasSession: pty.hasSession,
    shellPid: (paneId) => pty.hibernationSessionInfo(paneId)?.pid ?? null,
    foregroundGroup: (pid) => foregroundProcessGroup(pid),
    inject: (paneId, line, opts) => pty.inject(paneId, line, opts),
    noteSubmit: (paneId) => noteTerminalUserInput(paneId),
  }),
  log: (line) => logMain("catch-up", line),
});

/**
 * Explain more's line to the agent in `paneId` (catchUpExplainRefusal says
 * when not): a Claude Code session Studio launched reads it from its mailbox;
 * otherwise one paste and Enter, never a key that interrupts.
 */
async function explainInPane(paneId: string, line: string): Promise<string | null> {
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

/** The user closed a pane (pty:dispose). */
export function forgetCatchUpPane(paneId: string): void {
  store?.forget(paneId);
}

/** Flush any pending debounced catch-up write synchronously during before-quit. */
export function flushCatchUpStoreSync(): void {
  store?.flushSync();
}

/** Await any pending debounced async catch-up write during graceful shutdown. */
export function flushCatchUpStore(): Promise<void> {
  return store?.flush() ?? Promise.resolve();
}

export function registerCatchUpIpc(handle: IpcHandle): void {
  store = new CatchUpStore({
    file: join(codaraHome(), CATCH_UP_FILE),
    subscribe: onTerminalAgentReport,
    changed: (workspaceId) => {
      const win = activeWindow();
      if (!win || win.webContents.isDestroyed()) return;
      win.webContents.send("catch-up:changed", workspaceId);
    },
    recordDir: (workspaceId) => workspaceDataDir(workspaceId, "catch-up"),
    recordDirsAsync: async () => {
      try {
        const entries = await fsp.readdir(workspaceDataRoot(), { withFileTypes: true });
        return entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(workspaceDataRoot(), entry.name, "catch-up"));
      } catch {
        return [];
      }
    },
    saveDebounceMs: 500,
    deferSweepMs: 5_000,
    explain: explainInPane,
    log: (line) => logMain("catch-up", line),
  });
  const live = store;
  provideCatchUpRead((paneId, sessionId) => live.readNotes(paneId, sessionId));
  void loadPreferences()
    .then((prefs) => live.setEnabled(prefs.catchUpPanel !== false))
    .catch(() => undefined);
  onPreferenceChange((key, prefs) => {
    if (key === "catchUpPanel") live.setEnabled(prefs.catchUpPanel !== false);
  });
  handle("catchUp:list", async (_event, workspaceId: unknown): Promise<CatchUpPane[]> =>
    typeof workspaceId === "string" ? live.list(workspaceId) : [],
  );
  // Every pane whose last report left a question open, for the Agents tab
  // and the rail; empty while the setting is off.
  handle("catchUp:openQuestions", async (): Promise<Record<string, string>> => catchUpOpenQuestions(live.list()));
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
