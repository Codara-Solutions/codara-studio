import { createContext, useContext } from "react";
import type { SourceLane } from "@shared/source-lanes";
import type { OpenAgent } from "./given-tasks";

/** What an opened row needs to hand its work to an agent. */
export interface SourceAgentsValue {
  /** Null for an SSH workspace: work is handed over on this computer only. */
  workspaceId: string | null;
  agents: readonly OpenAgent[];
  onOpenChat: (paneId: string) => void;
  onOpenWorktree: (lane: SourceLane) => void;
}

export const SourceAgents = createContext<SourceAgentsValue>({
  workspaceId: null,
  agents: [],
  onOpenChat: () => undefined,
  onOpenWorktree: () => undefined,
});

export const useSourceAgents = (): SourceAgentsValue => useContext(SourceAgents);
