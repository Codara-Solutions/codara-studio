import { railRowMerged, type WorktreeRailState } from "@shared/worktree-cleanup";

// What the rail last read about its worktrees, for the phone's list: proving a
// merge takes git reads, and the rail already paces them (useWorktreeRailStates).
let merged = new Map<string, string>();
const listeners = new Set<() => void>();

/**
 * `known`: every worktree there is. `read`: the ones this read was about. One
 * of those without a state could not be read, so it is not called merged.
 */
export function rememberMerged(states: readonly WorktreeRailState[], known: ReadonlySet<string>, read: ReadonlySet<string>): void {
  const next = new Map([...merged].filter(([id]) => known.has(id) && !read.has(id)));
  for (const state of states) {
    if (railRowMerged(state)) next.set(state.workspaceId, state.target?.replace(/^origin\//, "") ?? "");
  }
  const changed = next.size !== merged.size || [...next].some(([id, target]) => merged.get(id) !== target);
  merged = next;
  if (changed) for (const listener of listeners) listener();
}

/** The branch this worktree's work is in, "" when it is merged somewhere else. Undefined: not merged, or not read yet. */
export const mergedInto = (workspaceId: string): string | undefined => merged.get(workspaceId);

export function onMergedChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
