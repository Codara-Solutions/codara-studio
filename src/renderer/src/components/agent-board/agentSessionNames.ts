import { useEffect } from "react";
import { agentBoardNamesByPane, type AgentBoardModel } from "@shared/agent-board";
import { getAgentInboxPrefs } from "./agentInboxStore";

// The board the switch keeps current, for the places that list the same
// sessions outside the Agents list (the jump palette), so a session has one
// name everywhere. Read when such a place opens; nothing re-renders on it.

let board: AgentBoardModel | null = null;

export function usePublishAgentSessionNames(model: AgentBoardModel): void {
  useEffect(() => {
    board = model;
  }, [model]);
}

/** Each terminal agent's name by pane id, the user's renames included. */
export function agentSessionNamesByPane(): Record<string, string> {
  return board ? agentBoardNamesByPane(board, getAgentInboxPrefs().names) : {};
}
