// The Catch-up panel's wiring: the store (catch-up.ts) on the terminal
// notifier's report feed while the setting is on, its two calls, and the
// "changed" ping, which goes out only when a turn ended or Got it was pressed.

import { join } from "node:path";
import type { CatchUpPane } from "@shared/catch-up";
import { codaraHome } from "./codara-home";
import { CATCH_UP_FILE, CatchUpStore, parseCatchUpSeen } from "./catch-up";
import { logMain } from "./file-log";
import type { IpcHandle } from "./ipc";
import { activeWindow } from "./notify/deliver";
import { loadPreferences, onPreferenceChange } from "./preferences-store";
import { onTerminalAgentReport } from "./terminal-agent-notify";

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
    log: (line) => logMain("catch-up", line),
  });
  const live = store;
  void loadPreferences()
    .then((prefs) => live.setEnabled(prefs.catchUpPanel === true))
    .catch(() => undefined);
  onPreferenceChange((key, prefs) => {
    if (key === "catchUpPanel") live.setEnabled(prefs.catchUpPanel === true);
  });
  handle("catchUp:list", async (_event, workspaceId: unknown): Promise<CatchUpPane[]> =>
    typeof workspaceId === "string" ? live.list(workspaceId) : [],
  );
  handle("catchUp:gotIt", async (_event, input: unknown): Promise<CatchUpPane[]> => {
    const { workspaceId, seen } = (input ?? {}) as { workspaceId?: unknown; seen?: unknown };
    if (typeof workspaceId !== "string") return [];
    return live.gotIt(workspaceId, parseCatchUpSeen(seen));
  });
}
