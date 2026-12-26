import { join } from "node:path";
import { isRemotePath } from "@shared/remote";
import type { TerminalNotifyPaneEntry } from "./terminal-agent-notify";
import * as pty from "./pty-manager";
import { codaraHome } from "./codara-home";
import { getPreferenceCached, loadPreferences } from "./preferences-store";
import { logMain } from "./file-log";
import { cachedState } from "./storage";
import {
  TerminalScrollbackStore,
  type TerminalScrollbackRecord,
  type TerminalScrollbackReplay,
  type TerminalScrollbackReplayOptions,
} from "./terminal-scrollback-store";
import type { IpcHandle } from "./ipc";

// The app's one terminal scrollback store (terminal-scrollback-store.ts),
// wired to the real PTYs, Codara's home folder and the restoreTerminalOutput
// setting.
//
// Other main-process features use these exports rather than the files:
// - agent hibernation stops a pane's process on purpose and starts it later.
//   flushTerminalScrollback(paneId) before the stop keeps its output, and
//   readTerminalScrollbackReplay(paneId, { force: true, rows }) hands back
//   the text to show before the new process draws, with rows the xterm's
//   height (on Windows the text ends by clearing a screen that tall, see
//   handOverScreen). Ask after the stop and right before the start. The
//   renderer can ask the same through window.spark.terminalScrollback.restore
//   with force.
//   Stopping the PTY from main (pty.dispose) keeps the file; only the
//   renderer's pty:dispose, which means the user closed the pane, deletes it.
// - readTerminalScrollbackRecord(paneId) returns the stored record itself.

export type { TerminalScrollbackRecord, TerminalScrollbackReplay, TerminalScrollbackReplayOptions };

const DIR_NAME = "terminal-scrollback";

let store: TerminalScrollbackStore | null = null;
// A pane can outlive its SSH channel. Keep its route across disconnects so
// even a forced restore cannot fall through to a file from an older build.
const remotePanes = new Set<string>();

export function excludeRemoteTerminalScrollback(paneId: string): void {
  remotePanes.add(paneId);
  void store?.untrack(paneId);
}

function remotePane(paneId: string): boolean {
  return remotePanes.has(paneId) || isRemotePath(pty.sessionCwd(paneId));
}

// Before both layout sync and spawn, a pane id alone says nothing about
// where the pane runs. Force bypasses the live-session check only.
function canReadLocal(paneId: string, cwd?: string): boolean {
  if (remotePane(paneId)) return false;
  return cwd !== undefined ? !isRemotePath(cwd) : Boolean(store?.isTracked(paneId) || pty.sessionCwd(paneId));
}

function enabled(): boolean {
  return getPreferenceCached("restoreTerminalOutput") !== false;
}

function getStore(): TerminalScrollbackStore {
  store ??= new TerminalScrollbackStore({
    dir: join(codaraHome(), DIR_NAME),
    tap: (paneId, handler) => pty.tap(paneId, (chunk) => {
      if (!remotePane(paneId)) handler(chunk);
    }),
    hasSession: pty.hasSession,
    dimensions: pty.sessionDimensions,
    readTail: (paneId, maxBytes) => remotePane(paneId) ? null : pty.readTail(paneId, maxBytes),
    onExit: (paneId, handler) => pty.onExit(paneId, () => handler()),
    enabled,
    newSessionOwnsScreen: process.platform === "win32",
    log: (line) => logMain("scrollback", line),
  });
  return store;
}

/** Boot: index the saved files once preferences are known. */
export async function initTerminalScrollback(): Promise<void> {
  await loadPreferences().catch(() => undefined);
  await getStore().init();
}

/** The renderer's user-facing panes (not Cora worker panes) for one layout sync. */
export function trackTerminalScrollbackPanes(panes: readonly TerminalNotifyPaneEntry[]): void {
  const local: string[] = [];
  for (const pane of panes) {
    if (!pane || typeof pane.paneId !== "string") continue;
    if (pane.remote || remotePane(pane.paneId)) excludeRemoteTerminalScrollback(pane.paneId);
    else if (!pane.excluded) local.push(pane.paneId);
  }
  getStore().track(local);
}

/** The user closed the pane: its saved output is deleted. */
export function forgetTerminalScrollback(paneId: string): Promise<void> {
  if (remotePanes.delete(paneId)) return Promise.resolve();
  return getStore().forget(paneId);
}

/** Write unsaved output now, for one pane or all of them. */
export async function flushTerminalScrollback(paneId?: string): Promise<void> {
  await Promise.all([store?.flush(paneId), pty.flushGuestHistory(paneId)]);
}

export async function readTerminalScrollbackReplay(
  paneId: string,
  options?: TerminalScrollbackReplayOptions,
  cwd?: string,
): Promise<TerminalScrollbackReplay | null> {
  if (!canReadLocal(paneId, cwd)) return null;
  const replay = await getStore().restoreReplay(paneId, options);
  return remotePane(paneId) ? null : replay;
}

export async function readTerminalScrollbackRecord(paneId: string): Promise<TerminalScrollbackRecord | null> {
  if (!canReadLocal(paneId)) return null;
  const record = await getStore().read(paneId);
  return remotePane(paneId) ? null : record;
}

export function setTerminalScrollbackEnabled(next: boolean): Promise<void> {
  return getStore().setEnabled(next);
}

export function registerTerminalScrollbackIpc(handle: IpcHandle): void {
  handle("terminalScrollback:usage", () => getStore().usage());
  handle("terminalScrollback:clear", () => getStore().clear());
  // A pane left the screen: its output is saved now rather than at the next
  // timed save, which can be up to a minute away.
  handle("terminalScrollback:flush", async (_event, args: { paneId?: unknown }): Promise<void> => {
    const paneId = typeof args?.paneId === "string" ? args.paneId : "";
    if (!paneId || paneId.length > 256) return;
    await flushTerminalScrollback(paneId);
  });
  handle(
    "terminalScrollback:restore",
    async (
      _event,
      args: { paneId?: unknown; cwd?: unknown; workspaceId?: unknown; maxLines?: unknown; rows?: unknown; force?: unknown },
    ): Promise<TerminalScrollbackReplay | null> => {
      const paneId = typeof args?.paneId === "string" ? args.paneId : "";
      if (!paneId || paneId.length > 256) return null;
      // Old layouts can carry an unqualified guest path from OSC 7.
      if (args.workspaceId && isRemotePath(cachedState()?.workspaces.find(ws => ws.id === args.workspaceId)?.cwd)) return null;
      const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
      const maxLines = typeof args.maxLines === "number" && Number.isFinite(args.maxLines) ? args.maxLines : undefined;
      const rows = typeof args.rows === "number" && Number.isFinite(args.rows) ? args.rows : undefined;
      return readTerminalScrollbackReplay(paneId, { maxLines, rows, force: args.force === true }, cwd);
    },
  );
}
