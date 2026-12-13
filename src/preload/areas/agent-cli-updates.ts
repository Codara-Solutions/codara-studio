// Local agent launchers and their update status.

import { ipcRenderer } from "electron";

import type { AgentCliToolId, AgentCliUpdatesSnapshot } from "@shared/agent-cli-updates";
import { subscribe } from "../subscribe";

export const agentCliUpdatesApi = {
  installed: (): Promise<AgentCliToolId[]> => ipcRenderer.invoke("agentCliUpdates:installed"),
  status: (): Promise<AgentCliUpdatesSnapshot | null> => ipcRenderer.invoke("agentCliUpdates:status"),
  /** Read every tool and the newest versions again. */
  check: (): Promise<AgentCliUpdatesSnapshot | null> => ipcRenderer.invoke("agentCliUpdates:check"),
  /** Update now, or as soon as the tool's sessions end. */
  update: (tool: AgentCliToolId): Promise<AgentCliUpdatesSnapshot> => ipcRenderer.invoke("agentCliUpdates:update", tool),
  /** Stop waiting to update the tool. */
  cancel: (tool: AgentCliToolId): Promise<AgentCliUpdatesSnapshot | null> => ipcRenderer.invoke("agentCliUpdates:cancel", tool),
  onChanged: subscribe<AgentCliUpdatesSnapshot>("agentCliUpdates:changed"),
};
