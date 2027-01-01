// window.spark.agentBoard: the renderer side of src/main/agent-board.ts (the
// rail's Agents view). Kept out of index.ts so its owner adds calls here only.

import { ipcRenderer } from "electron";

import type { TerminalAgentActivity } from "@shared/agent-board";
import { subscribe, subscribeSignal } from "../subscribe";

export const agentBoardApi = {
  /** Every user pane hosting an agent, as main's terminal notifier sees it. */
  activity: (): Promise<TerminalAgentActivity[]> => ipcRenderer.invoke("agentBoard:activity"),
  finishedPanes: (): Promise<string[]> => ipcRenderer.invoke("agentBoard:finishedPanes"),
  /** Tells main which panes' agents are settled, for the phone. */
  settled: (paneIds: string[]): Promise<void> => ipcRenderer.invoke("agentBoard:settled", paneIds),
  /** An agent was settled or taken back on the phone, or has `news` and comes back by itself. */
  onSettle: subscribe<{ paneId: string; settled: boolean; news?: true }>("agent-board:settle"),
  /** Fires, coalesced, when a pane's state, tool, prompt or message changed. */
  onChanged: subscribeSignal("agent-board:changed"),
};
