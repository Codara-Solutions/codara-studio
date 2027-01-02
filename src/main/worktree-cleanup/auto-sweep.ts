// Removes the merged worktrees agents left behind while nobody looks at the
// window. The rail (useWorktreeRailStates.ts) reads its rows only while the
// window is focused, so a pull request merged on GitHub with Codara in the
// background kept its worktree until someone came back and stayed.
//
// It decides nothing about safety: which rows are merged, quiet and free, and
// every check at the removal itself, are rail.ts's (mode "auto-merged"). It
// only narrows them to worktrees an agent made in Codara's own folder. One the
// user made is left to the rail, in front of them.

import { isAbsolute, join, relative, sep } from "node:path";
import { isRemotePath } from "@shared/remote";
import type { AppState, Workspace } from "@shared/types";
import type { WorktreeRailCleanupResult, WorktreeRailOverview } from "@shared/worktree-cleanup";
import { canonicalPath } from "./inspect";
import { railProjectOf } from "./rail";

const FIRST_SWEEP_MS = 5 * 60_000;
const SWEEP_EVERY_MS = 15 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;

export interface AutoSweepDeps {
  /** The user's setting, read again before every removal. */
  enabled(): Promise<boolean>;
  /** Merges are proved against the remote, so a pass without network is skipped. */
  online(): boolean;
  /** Codara's home; its "worktrees" folder is the only place this removes from. */
  codaraHome(): string;
  loadState(): Promise<AppState>;
  overview(projects: readonly string[]): Promise<WorktreeRailOverview>;
  /** False only when the window answered that nothing shows this worktree. */
  held(workspaceId: string, paths: readonly string[]): Promise<boolean | null>;
  cleanUp(workspaceId: string): Promise<WorktreeRailCleanupResult>;
  onRemoved(results: WorktreeRailCleanupResult[]): void;
  now(): number;
}

export interface AutoSweep {
  /** One pass. A call while one runs joins it. */
  sweep(): Promise<WorktreeRailCleanupResult[]>;
}

/** An agent made it, in Codara's own folder. */
export async function agentWorktree(workspace: Workspace, managedRoot: string): Promise<boolean> {
  const copy = workspace.copyBranch;
  if (!copy || workspace.remote || isRemotePath(workspace.cwd) || isRemotePath(copy.repoCwd)) return false;
  if (copy.createdBy?.kind !== "agent" || copy.mode === "checkout" || copy.origin || copy.pullRequestCode) return false;
  // Through links: a row that only looks like it is in the folder is not.
  const rel = relative(managedRoot, await canonicalPath(workspace.cwd));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function createAutoSweep(deps: AutoSweepDeps): AutoSweep {
  const tried = new Map<string, { at: number; waitMs: number }>();
  let running: Promise<WorktreeRailCleanupResult[]> | null = null;

  const pass = async (): Promise<WorktreeRailCleanupResult[]> => {
    if (!deps.online() || !(await deps.enabled())) return [];
    const state = await deps.loadState();
    const root = await canonicalPath(join(deps.codaraHome(), "worktrees"));
    const projects = new Map<string, Map<string, Workspace>>();
    for (const workspace of state.workspaces) {
      if (workspace.id === state.activeWorkspaceId || !(await agentWorktree(workspace, root))) continue;
      const project = railProjectOf(workspace);
      const rows = projects.get(project) ?? new Map<string, Workspace>();
      projects.set(project, rows.set(workspace.id, workspace));
    }
    for (const id of tried.keys()) if (!state.workspaces.some((workspace) => workspace.id === id)) tried.delete(id);
    const removed: WorktreeRailCleanupResult[] = [];
    // One repository at a time: this runs behind whatever the machine is doing.
    for (const [project, rows] of projects) {
      const overview = await deps.overview([project]).catch(() => null);
      for (const row of overview?.states ?? []) {
        const workspace = rows.get(row.workspaceId);
        if (!workspace || row.autoRemoveMerged !== true) continue;
        const last = tried.get(workspace.id);
        if (last && deps.now() - last.at < last.waitMs) continue;
        // A held row does not wait longer each time, so it goes soon after
        // its last tab closes.
        if ((await deps.held(workspace.id, [workspace.cwd]).catch(() => null)) !== false) continue;
        if (!(await deps.enabled())) return removed;
        tried.set(workspace.id, {
          at: deps.now(),
          waitMs: last ? Math.min(last.waitMs * 2, RETRY_MAX_MS) : SWEEP_EVERY_MS,
        });
        const result = await deps.cleanUp(workspace.id).catch(() => null);
        if (result?.status === "removed") removed.push(result);
      }
    }
    return removed;
  };

  return {
    sweep: () =>
      (running ??= pass()
        .then((removed) => {
          if (removed.length) deps.onRemoved(removed);
          return removed;
        })
        .finally(() => {
          running = null;
        })),
  };
}

/** Sweeps from a few minutes after the start, each pass timed from the end of the one before. */
export function startAutoSweep(
  deps: AutoSweepDeps,
  log: (line: string) => void,
  { firstMs = FIRST_SWEEP_MS, everyMs = SWEEP_EVERY_MS } = {},
): () => void {
  const { sweep } = createAutoSweep(deps);
  let timer: NodeJS.Timeout;
  let stopped = false;
  const plan = (ms: number): void => {
    timer = setTimeout(() => {
      void sweep()
        .catch((err: unknown) => log(`worktree sweep failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          if (!stopped) plan(everyMs);
        });
    }, ms);
    timer.unref();
  };
  plan(firstMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
