import {
  buildRailTree,
  RAIL_TREE_OPTIONS,
  railFamiliesInOrder,
  railOrderWithFamilies,
  type RailTreeWorkspace,
} from "@shared/rail-tree";

// The rail's moves keep each project and its worktrees together (DESIGN.md,
// "Worktrees in the rail"): a worktree never moves on its own, a project
// takes its worktrees along into and out of folders, and no workspace lands
// between a project and its worktrees, in the workspace list or in the
// top-level order. Pure, so scripts/test-rail-family-moves.cjs runs it
// without the app; App's handlers commit what it returns.

type MovableWorkspace = RailTreeWorkspace & { color: string };

const treeOf = (workspaces: readonly RailTreeWorkspace[], railOrder: readonly string[]) =>
  buildRailTree(workspaces, railOrder, RAIL_TREE_OPTIONS);

/**
 * A saved state whose order has a workspace between a project and its
 * worktrees, as older builds could save it: the worktrees move up behind
 * their project, every other relative order kept. Nothing else changes.
 */
export function repairRailFamilies<W extends RailTreeWorkspace>(
  workspaces: readonly W[],
  railOrder: readonly string[],
): { workspaces: readonly W[]; railOrder: readonly string[] } {
  const tree = treeOf(workspaces, railOrder);
  return {
    workspaces: railFamiliesInOrder(workspaces, tree),
    railOrder: railOrderWithFamilies(railOrder, workspaces, tree),
  };
}

/**
 * Ids new to the top-level order go last, except a worktree, which goes
 * behind its project's entry.
 */
export function placeNewRailEntries(
  railOrder: readonly string[],
  added: readonly string[],
  workspaces: readonly RailTreeWorkspace[],
): readonly string[] {
  const order = [...railOrder, ...added];
  if (added.length === 0) return order;
  return railOrderWithFamilies(order, workspaces, treeOf(workspaces, order), new Set(added));
}

/**
 * Moves a workspace into folder `groupId` (null: out of any folder) before
 * `beforeWorkspaceId` (null: last in that folder). A project brings its
 * worktrees, filed with it; a worktree alone does not move. `colorOf` gives
 * the project its colour in the new place; a worktree that leaves a folder
 * takes the same one (in a folder its shades recolour them), a loose one
 * keeps its own. Null when nothing changes, else the list and the folders
 * whose shades need a refresh.
 */
export function moveWorkspaceWithFamily<W extends MovableWorkspace>(
  list: readonly W[],
  railOrder: readonly string[],
  workspaceId: string,
  groupId: string | null,
  beforeWorkspaceId: string | null,
  colorOf: (source: W, remaining: readonly W[]) => string,
): { list: W[]; affectedGroups: string[] } | null {
  const tree = treeOf(list, railOrder);
  const source = list.find((workspace) => workspace.id === workspaceId);
  if (!source || beforeWorkspaceId === workspaceId || tree.parentOf.has(workspaceId)) return null;
  const familyIds = new Set([workspaceId, ...(tree.childrenOf.get(workspaceId) ?? [])]);
  if (beforeWorkspaceId && familyIds.has(beforeWorkspaceId)) return null;
  const remaining = list.filter((workspace) => !familyIds.has(workspace.id));
  const color = colorOf(source, remaining);
  const file = (workspace: W, nextColor: string): W => {
    if (groupId) return { ...workspace, groupId, color: nextColor };
    const { groupId: _discarded, ...loose } = workspace;
    return { ...loose, color: nextColor } as W;
  };
  const moved = list
    .filter((workspace) => familyIds.has(workspace.id) && workspace.id !== workspaceId)
    .map((child) => file(child, groupId || !child.groupId ? child.color : color));

  // Before a worktree means after its family: its project's row is the
  // nearest place outside it.
  const before = beforeWorkspaceId ? (tree.parentOf.get(beforeWorkspaceId) ?? beforeWorkspaceId) : null;
  let insertAt = before ? remaining.findIndex((workspace) => workspace.id === before) : -1;
  if (insertAt >= 0 && before !== beforeWorkspaceId) {
    insertAt += 1;
    while (insertAt < remaining.length && tree.parentOf.get(remaining[insertAt].id) === before) insertAt += 1;
  }
  if (insertAt < 0) {
    let lastInDestination = -1;
    for (let index = 0; index < remaining.length; index += 1) {
      if ((remaining[index].groupId ?? null) === groupId) lastInDestination = index;
    }
    insertAt = lastInDestination >= 0 ? lastInDestination + 1 : remaining.length;
  }
  // Never between a project and its worktrees.
  while (insertAt < remaining.length && tree.parentOf.has(remaining[insertAt].id)) insertAt += 1;
  const next = remaining.slice();
  next.splice(insertAt, 0, file(source, color), ...moved);
  if (next.length === list.length && next.every((workspace, index) =>
    workspace.id === list[index].id && workspace.groupId === list[index].groupId)) {
    return null;
  }
  const left = list.filter((workspace) => familyIds.has(workspace.id)).map((workspace) => workspace.groupId);
  const affectedGroups = [...new Set([...left, groupId])].filter((id): id is string => Boolean(id));
  return { list: next, affectedGroups };
}

/**
 * Moves a top-level entry (a workspace or a folder) before `beforeItemId`
 * (null: last). A project's worktrees listed there follow it; a worktree
 * alone does not move. The same order when nothing changes.
 */
export function reorderRailEntry(
  order: readonly string[],
  workspaces: readonly RailTreeWorkspace[],
  id: string,
  beforeItemId: string | null,
): readonly string[] {
  const tree = treeOf(workspaces, order);
  if (beforeItemId === id || tree.parentOf.has(id)) return order;
  const remaining = order.filter((itemId) => itemId !== id);
  const insertAt = beforeItemId ? remaining.indexOf(beforeItemId) : remaining.length;
  if (beforeItemId && insertAt < 0) return order;
  const next = remaining.slice();
  next.splice(insertAt, 0, id);
  // The tree of the new order: with two projects on one folder, the one
  // that now ranks first is the worktrees' project.
  const placed = railOrderWithFamilies(next, workspaces, treeOf(workspaces, next));
  return placed.length === order.length && placed.every((itemId, index) => itemId === order[index]) ? order : [...placed];
}
