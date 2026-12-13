// window.spark.catchUp: the renderer side of src/main/catch-up-ipc.ts (the
// Catch-up panel under the Explorer's file tree).

import { ipcRenderer } from "electron";

import type { CatchUpNoteRef, CatchUpPane, CatchUpSeen } from "@shared/catch-up";
import type { ResultFile } from "@shared/session-results";
import { subscribe } from "../subscribe";

export const catchUpApi = {
  resultFile: (workspaceId: string, cwd: string | null, name: string, preview: boolean, paneId?: string): Promise<ResultFile | null> =>
    ipcRenderer.invoke("catchUp:resultFile", workspaceId, cwd, name, preview, paneId),
  /** The agent panes of one workspace and what their reports left open. */
  list: (workspaceId: string, paneId?: string): Promise<CatchUpPane[]> => ipcRenderer.invoke("catchUp:list", workspaceId, paneId),
  /** Marks what the panel showed as read; returns the workspace's panes after. */
  gotIt: (workspaceId: string, seen: CatchUpSeen[]): Promise<CatchUpPane[]> =>
    ipcRenderer.invoke("catchUp:gotIt", { workspaceId, seen }),
  /** One note's own Got it (a summary line's reports together); nothing goes to the agent. */
  noteGotIt: (workspaceId: string, notes: CatchUpNoteRef[]): Promise<CatchUpPane[]> =>
    ipcRenderer.invoke("catchUp:noteGotIt", { workspaceId, notes }),
  /**
   * One note's Explain more: one line typed to its agent, queued like a
   * typed message; a second press within a minute sends nothing.
   */
  explainMore: (
    workspaceId: string,
    note: CatchUpNoteRef,
  ): Promise<{ sent: true; panes: CatchUpPane[] } | { sent: false; reason: string; panes: CatchUpPane[] }> =>
    ipcRenderer.invoke("catchUp:explainMore", { workspaceId, note }),
  /** Pane id to the question its last report left open, every workspace; empty while off. */
  openQuestions: (): Promise<Record<string, string>> => ipcRenderer.invoke("catchUp:openQuestions"),
  /** A workspace's panes changed: a turn ended or Got it was pressed. */
  onChanged: subscribe<string>("catch-up:changed"),
};
