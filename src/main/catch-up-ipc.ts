// The Catch-up panel's wiring: the store (catch-up.ts) on the terminal
// notifier's report feed while the setting is on, its calls, and the
// "changed" ping, which goes out only when a turn ended or Got it was pressed.
// Got it also writes the session's record under workspace-data/<ws>/catch-up.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { catchUpOpenQuestions, type CatchUpPane } from "@shared/catch-up";
import { codaraHome } from "./codara-home";
import { CATCH_UP_FILE, CatchUpStore, parseCatchUpNoteRefs, parseCatchUpSeen } from "./catch-up";
import { logMain } from "./file-log";
import type { IpcHandle } from "./ipc";
import { activeWindow } from "./notify/deliver";
import { loadPreferences, onPreferenceChange } from "./preferences-store";
import { onTerminalAgentReport } from "./terminal-agent-notify";
import { workspaceDataDir, workspaceDataRoot } from "./workspace-data";

let store: CatchUpStore | null = null;

/** The user closed a pane (pty:dispose). */
export function forgetCatchUpPane(paneId: string): void {
  store?.forget(paneId);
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
    recordDirs: () => {
      try {
        return readdirSync(workspaceDataRoot(), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(workspaceDataRoot(), entry.name, "catch-up"));
      } catch {
        return [];
      }
    },
    log: (line) => logMain("catch-up", line),
  });
  const live = store;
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
}
