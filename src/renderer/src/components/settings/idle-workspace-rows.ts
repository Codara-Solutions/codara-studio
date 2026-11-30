// Which workspaces Settings, Sessions, "Idle agents per workspace" lists, and
// what its "Add a workspace" menu offers. Only workspaces with their own idle
// time are rows, so the block does not grow with every agent worktree. Pure,
// so scripts/test-idle-workspace-rows.cjs loads it without the app.

import { buildRailTree, type RailTreeWorkspace } from "@shared/rail-tree";

export interface IdleWorkspace extends RailTreeWorkspace {
  name: string;
}

export interface IdleWorkspaceRow {
  id: string;
  /** Null when the workspace is gone and only its stored time is left. */
  name: string | null;
  /** The name of the project a worktree hangs under in the rail. */
  parentName?: string;
  /** Its own idle time in minutes (0 is Never); absent while it was just added and is still at Default. */
  minutes?: number;
}

export interface IdleWorkspaceChoice {
  id: string;
  label: string;
  /** Absent for projects, which come first; a worktree's group is its project. */
  group?: string;
}

export interface IdleWorkspaceLayout {
  rows: IdleWorkspaceRow[];
  addable: IdleWorkspaceChoice[];
  /** Group headings of the add menu, in order: one per project, then orphans. */
  groups: Array<{ id: string; title: string }>;
}

export const ORPHAN_WORKTREES_GROUP = "other-worktrees";

/**
 * Rows: every workspace with a stored time, plus those just added from the
 * menu (`added`, still at Default until a time is picked), projects first,
 * then worktrees under their project, in the saved order, then stored times whose
 * workspace is gone. The menu offers every workspace that is not a row, in
 * the same order.
 */
export function idleWorkspaceLayout(
  workspaces: readonly IdleWorkspace[],
  exceptions: Readonly<Record<string, number>>,
  added: readonly string[] = [],
): IdleWorkspaceLayout {
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const { parentOf, childrenOf } = buildRailTree(workspaces);
  const projects = workspaces.filter((workspace) => !parentOf.has(workspace.id) && !workspace.copyBranch);
  const orphans = workspaces.filter((workspace) => !parentOf.has(workspace.id) && workspace.copyBranch);
  const ordered: Array<{ workspace: IdleWorkspace; group?: string; parentName?: string }> = [
    ...projects.map((workspace) => ({ workspace })),
    ...projects.flatMap((project) =>
      (childrenOf.get(project.id) ?? []).map((id) => ({
        workspace: byId.get(id)!,
        group: project.id,
        parentName: project.name,
      })),
    ),
    ...orphans.map((workspace) => ({ workspace, group: ORPHAN_WORKTREES_GROUP })),
  ];

  const listed = new Set([...Object.keys(exceptions), ...added.filter((id) => byId.has(id))]);
  const rows: IdleWorkspaceRow[] = [];
  const addable: IdleWorkspaceChoice[] = [];
  for (const { workspace, group, parentName } of ordered) {
    if (listed.has(workspace.id)) {
      const own = exceptions[workspace.id];
      rows.push({
        id: workspace.id,
        name: workspace.name,
        ...(parentName ? { parentName } : {}),
        ...(typeof own === "number" ? { minutes: own } : {}),
      });
    } else {
      addable.push({ id: workspace.id, label: workspace.name, ...(group ? { group } : {}) });
    }
  }
  for (const [id, minutes] of Object.entries(exceptions)) {
    if (!byId.has(id)) rows.push({ id, name: null, minutes });
  }

  const groups = projects
    .filter((project) => addable.some((choice) => choice.group === project.id))
    .map((project) => ({ id: project.id, title: `Worktrees of ${project.name}` }));
  if (addable.some((choice) => choice.group === ORPHAN_WORKTREES_GROUP)) {
    groups.push({ id: ORPHAN_WORKTREES_GROUP, title: "Other worktrees" });
  }
  return { rows, addable, groups };
}

/** The stored times with one workspace set to `minutes`, or taken out (null: Default, or removed). */
export function withWorkspaceIdleTime(
  exceptions: Readonly<Record<string, number>>,
  workspaceId: string,
  minutes: number | null,
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [id, value] of Object.entries(exceptions)) {
    if (id !== workspaceId) next[id] = value;
  }
  if (minutes !== null) next[workspaceId] = minutes;
  return next;
}
