// window.spark.tmux: the renderer side of src/main/tmux.ts.

import { ipcRenderer } from "electron";

import type { TmuxSession, TmuxTarget } from "@shared/tmux";
import { subscribe } from "../subscribe";

export const tmuxApi = {
  /** This computer's sessions, read now; empty without tmux. */
  sessions: (): Promise<TmuxSession[]> => ipcRenderer.invoke("tmux:sessions"),
  /** What attaches to a saved session again; null when it is gone. */
  attachCommand: (target: TmuxTarget): Promise<string | null> => ipcRenderer.invoke("tmux:attachCommand", target),
  /** The session a pane's tmux client shows, null once the pane shows none. */
  onPane: subscribe<{ paneId: string; tmux: TmuxTarget | null }>("tmux:pane"),
};
