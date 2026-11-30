// window.spark.catchUp: the renderer side of src/main/catch-up-ipc.ts (the
// Catch-up panel under the Explorer's file tree).

import { ipcRenderer } from "electron";

import type { CatchUpPane, CatchUpSeen } from "@shared/catch-up";
import { subscribe } from "../subscribe";

export const catchUpApi = {
  /** The agent panes of one workspace and what their reports left open. */
  list: (workspaceId: string): Promise<CatchUpPane[]> => ipcRenderer.invoke("catchUp:list", workspaceId),
  /** Marks what the panel showed as read; returns the workspace's panes after. */
  gotIt: (workspaceId: string, seen: CatchUpSeen[]): Promise<CatchUpPane[]> =>
    ipcRenderer.invoke("catchUp:gotIt", { workspaceId, seen }),
  /** Pane id to the question its last report left open, every workspace; empty while off. */
  openQuestions: (): Promise<Record<string, string>> => ipcRenderer.invoke("catchUp:openQuestions"),
  /** A workspace's panes changed: a turn ended or Got it was pressed. */
  onChanged: subscribe<string>("catch-up:changed"),
};
