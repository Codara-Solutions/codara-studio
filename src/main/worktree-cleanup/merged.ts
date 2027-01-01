import { railRowMerged, type WorktreeRailState } from "@shared/worktree-cleanup";

// What the rail last read about its worktrees, for the phone's list: proving a
// merge takes git reads, and the rail already paces them (useWorktreeRailStates).
const merged = new Map<string, string>();

export function rememberMerged(states: readonly WorktreeRailState[]): void {
  for (const state of states) {
    if (railRowMerged(state)) merged.set(state.workspaceId, state.target?.replace(/^origin\//, "") ?? "");
    else merged.delete(state.workspaceId);
  }
}

/** The branch this worktree's work is in, "" when it is merged somewhere else. Undefined: not merged, or not read yet. */
export const mergedInto = (workspaceId: string): string | undefined => merged.get(workspaceId);
