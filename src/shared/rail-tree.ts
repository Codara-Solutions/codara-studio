// The workspace rail as a tree: each project with the worktrees made from
// it nested under it, and each agent on the row it works in. Pure, so
// scripts/test-rail-tree.cjs loads it without the app; WorkspaceRail and
// rail/WorkspaceChildren.tsx render what it decides. DESIGN.md ("Worktrees
// in the rail") has the look this serves.

import type { AgentLine, AgentLineState } from "./agent-status";
import { agentRailState, compareAgentLines, compareAgentLinesByOwnState, paneNoteKey, workspaceAgentsMark } from "./agent-status";

export interface RailTreeWorkspace {
  id: string;
  cwd: string;
  groupId?: string;
  copyBranch?: {
    repoCwd: string;
    createdBy?: { kind: "user" | "agent"; paneId?: string };
  };
}

export interface RailTree {
  /** Worktree workspace id to the project it nests under. */
  parentOf: ReadonlyMap<string, string>;
  /** Project id to its worktrees, in rail order. */
  childrenOf: ReadonlyMap<string, readonly string[]>;
}

function samePath(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

// The folder `outer` holds `inner` (both trimmed), on either separator. A
// root such as "/" keeps its separator, so it needs none after it.
function holds(outer: string, inner: string): boolean {
  if (!inner.startsWith(outer)) return false;
  if (/[\\/]$/.test(outer)) return inner.length > outer.length;
  return inner.length > outer.length + 1 && /[\\/]/.test(inner[outer.length]);
}

export interface RailTreeOptions {
  /**
   * Also nest a worktree under the workspace whose folder holds its source
   * repository, when no workspace is that repository itself: an agent in a
   * workspace that is a folder of repositories records the repository below
   * it as the source (agent-worktrees.ts). The nearest such folder wins. The
   * workspace rail asks for it; other lists keep exact folders.
   */
  folders?: boolean;
}

/** The workspace rail's tree, which App's ordering follows too. */
export const RAIL_TREE_OPTIONS: RailTreeOptions = { folders: true };

/**
 * Which worktree nests under which project: the first workspace in rail
 * order whose folder is the worktree's source repository (or, with
 * `folders`, holds it). `railOrder` is the
 * top-level order the rail shows (workspace and folder ids); a filed project
 * ranks where its folder sits, and the workspaces array orders the rest,
 * since dropping a row reorders that array without the rail moving. A
 * project is never itself a worktree, so the tree is one level deep; a
 * worktree whose project is not in the rail stays a row of its own.
 */
export function buildRailTree(
  workspaces: readonly RailTreeWorkspace[],
  railOrder: readonly string[] = [],
  options: RailTreeOptions = {},
): RailTree {
  const slot = new Map(railOrder.map((id, index) => [id, index]));
  const place = (workspace: RailTreeWorkspace) =>
    (workspace.groupId === undefined ? undefined : slot.get(workspace.groupId)) ?? slot.get(workspace.id) ?? railOrder.length;
  const projects = workspaces
    .map((workspace, index) => ({ workspace, index, place: place(workspace) }))
    .sort((a, b) => a.place - b.place || a.index - b.index)
    .map((entry) => entry.workspace);
  const projectByCwd = new Map<string, string>();
  for (const workspace of projects) {
    if (workspace.copyBranch) continue;
    const key = samePath(workspace.cwd);
    if (!projectByCwd.has(key)) projectByCwd.set(key, workspace.id);
  }
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  const projectByFolder = (repo: string): string | undefined => {
    let best: string | undefined;
    for (const folder of projectByCwd.keys()) {
      if (holds(folder, repo) && (!best || folder.length > best.length)) best = folder;
    }
    return best === undefined ? undefined : projectByCwd.get(best);
  };
  for (const workspace of workspaces) {
    if (!workspace.copyBranch) continue;
    const repo = samePath(workspace.copyBranch.repoCwd);
    const parent = projectByCwd.get(repo) ?? (options.folders ? projectByFolder(repo) : undefined);
    // A duplicate id (a hand-edited or damaged save) nests once, where its
    // first record does.
    if (!parent || parent === workspace.id || parentOf.has(workspace.id)) continue;
    parentOf.set(workspace.id, parent);
    const list = childrenOf.get(parent);
    if (list) list.push(workspace.id);
    else childrenOf.set(parent, [workspace.id]);
  }
  return { parentOf, childrenOf };
}

/**
 * The workspaces with each project's worktrees right after it, every other
 * relative order kept. The same array when nothing moves. Every record comes
 * out once, the same object: with duplicate ids a project's worktrees follow
 * its first record, and a state that would lose a record stays as it is.
 */
export function railFamiliesInOrder<W extends RailTreeWorkspace>(workspaces: readonly W[], tree: RailTree): readonly W[] {
  const childrenOf = new Map<string, W[]>();
  for (const workspace of workspaces) {
    const parent = tree.parentOf.get(workspace.id);
    if (parent === undefined) continue;
    const list = childrenOf.get(parent);
    if (list) list.push(workspace);
    else childrenOf.set(parent, [workspace]);
  }
  const out: W[] = [];
  for (const workspace of workspaces) {
    if (tree.parentOf.has(workspace.id)) continue;
    out.push(workspace);
    const children = childrenOf.get(workspace.id);
    if (!children) continue;
    out.push(...children);
    childrenOf.delete(workspace.id);
  }
  if (out.length !== workspaces.length) return workspaces;
  return out.every((workspace, index) => workspace === workspaces[index]) ? workspaces : out;
}

/**
 * The rail's top-level order (workspace and folder ids) with each worktree
 * listed there right after its project's entry: the project itself, or the
 * folder it is filed in. `only` limits it to the families of those
 * worktrees, such as ids just added to the order. Worktrees follow in
 * workspace order; one
 * whose project has no entry stays where it is. The same array when nothing
 * moves.
 */
export function railOrderWithFamilies(
  railOrder: readonly string[],
  workspaces: readonly RailTreeWorkspace[],
  tree: RailTree,
  only?: ReadonlySet<string>,
): readonly string[] {
  const listed = new Set(railOrder);
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const entryOf = (projectId: string): string | null => {
    const groupId = byId.get(projectId)?.groupId;
    if (groupId !== undefined && listed.has(groupId)) return groupId;
    return listed.has(projectId) ? projectId : null;
  };
  const seen = new Set<string>();
  const listedChildren = workspaces.flatMap((workspace) => {
    if (seen.has(workspace.id)) return [];
    seen.add(workspace.id);
    const parent = tree.parentOf.get(workspace.id);
    const entry = parent && listed.has(workspace.id) ? entryOf(parent) : null;
    return entry ? [{ id: workspace.id, entry }] : [];
  });
  // A family that gains one is regrouped whole, in workspace order.
  const touched = new Set(listedChildren.filter((child) => !only || only.has(child.id)).map((child) => child.entry));
  const followers = new Map<string, string[]>();
  const moved = new Set<string>();
  for (const child of listedChildren) {
    if (!touched.has(child.entry)) continue;
    moved.add(child.id);
    const list = followers.get(child.entry);
    if (list) list.push(child.id);
    else followers.set(child.entry, [child.id]);
  }
  if (moved.size === 0) return railOrder;
  const out: string[] = [];
  for (const id of railOrder) {
    if (moved.has(id)) continue;
    out.push(id);
    out.push(...(followers.get(id) ?? []));
  }
  // An order with an id listed twice would gain or lose entries: kept as is.
  if (out.length !== railOrder.length) return railOrder;
  return out.every((id, index) => id === railOrder[index]) ? railOrder : out;
}

export interface RailFamilyChild {
  workspaceId: string;
  /** The agents working in it, most urgent first. */
  agents: AgentLine[];
}

export interface RailFamily {
  /** The project's agents that work in no worktree of it, most urgent first. */
  own: AgentLine[];
  /** Worktrees still in play, most urgent agent first. */
  active: RailFamilyChild[];
  /** Merged worktrees, folded at the bottom. */
  merged: RailFamilyChild[];
  /** Every agent of the family once, for the project's roll-up line. */
  all: AgentLine[];
}

const STATE_RANK: Record<AgentLineState, number> = { "needs-you": 0, working: 1, done: 2, idle: 3 };
const NO_AGENT_RANK = 4;

// In the rail a sleeping agent ranks as idle (agentRailState): a worktree
// whose only agent sleeps with a question open does not rise to the top as
// needs you. Source Control's lanes rank by each agent's own state.
function rank(agents: readonly AgentLine[], ownState: boolean): number {
  if (agents.length === 0) return NO_AGENT_RANK;
  return Math.min(...agents.map((line) => STATE_RANK[ownState ? line.state : agentRailState(line)]));
}

/**
 * A worktree row's `merged` for buildRailFamily. Null ("not known yet") only
 * while the rail's first read of worktree states is pending: remote
 * worktrees are never read and a failed read leaves no state, and neither
 * may keep a creator off its worktree for good.
 */
export function railMergeState(
  merged: boolean | undefined,
  context: { remote: boolean; loaded: boolean },
): boolean | null {
  if (context.remote) return false;
  if (merged !== undefined) return merged;
  return context.loaded ? false : null;
}

export interface RailFamilyInput {
  /** The project's own agent lines. */
  projectLines: readonly AgentLine[];
  children: ReadonlyArray<{
    workspaceId: string;
    /** Lines of agents whose pane is in the worktree's own workspace. */
    lines: readonly AgentLine[];
    /** The pane that created the worktree, when an agent did. */
    creatorPaneId?: string;
    /** When the worktree was made (ISO), to pick a creator's newest one. */
    createdAt?: string;
    /** Null until the rail knows: the row stays in play, its creator on the project. */
    merged: boolean | null;
  }>;
  /**
   * "rail" (the default): the rail's order, a sleeping agent with the idle
   * ones (compareAgentLines). "own-state": by each agent's own state, for
   * Source Control's lanes, which show a sleeper's own words.
   */
  order?: "rail" | "own-state";
}

/**
 * Puts each agent on the row it works in. An agent whose pane is in a
 * worktree's workspace works there. An agent in the project that created a
 * worktree works in it while no agent runs inside it and it is not merged
 * (its chat stays in the project, its branch is the worktree's); once one
 * does, the creator was a coordinator and stays on the project. A creator of
 * several such worktrees works in the newest, so each agent shows on one row.
 * The rest are the project's own. Worktrees sort by their most urgent agent
 * (needs you, working, done, idle, none; in the rail a sleeping agent counts
 * as idle, see `order`), keeping rail order among equals.
 */
export function buildRailFamily(input: RailFamilyInput): RailFamily {
  const ownState = input.order === "own-state";
  const byUrgency = ownState ? compareAgentLinesByOwnState : compareAgentLines;
  const projectByKey = new Map(input.projectLines.map((line) => [line.key, line]));
  // Creator line key to the child it works in. Later entries in rail order
  // win ties, since a new worktree's row is added at the end.
  const workingIn = new Map<string, { index: number; createdAt: number }>();
  input.children.forEach((child, index) => {
    if (!child.creatorPaneId || child.merged !== false || child.lines.length > 0) return;
    const key = paneNoteKey(child.creatorPaneId);
    if (!projectByKey.has(key)) return;
    const createdAt = child.createdAt ? Date.parse(child.createdAt) || 0 : 0;
    const current = workingIn.get(key);
    if (!current || createdAt >= current.createdAt) workingIn.set(key, { index, createdAt });
  });
  const claimed = new Set<string>();
  const rows = input.children.map((child, index) => {
    const agents = [...child.lines];
    const key = child.creatorPaneId ? paneNoteKey(child.creatorPaneId) : null;
    const creator = key && workingIn.get(key)?.index === index ? projectByKey.get(key) : undefined;
    if (creator) {
      agents.push(creator);
      claimed.add(creator.key);
    }
    agents.sort(byUrgency);
    // One that needs the user is not folded away with the finished ones.
    const merged = child.merged === true && workspaceAgentsMark(child.lines) !== "needs-you";
    return { index, merged, row: { workspaceId: child.workspaceId, agents } };
  });
  const own = input.projectLines.filter((line) => !claimed.has(line.key)).sort(byUrgency);
  const ordered = (list: typeof rows) =>
    list
      .sort((a, b) => rank(a.row.agents, ownState) - rank(b.row.agents, ownState) || a.index - b.index)
      .map((entry) => entry.row);
  const seen = new Set<string>();
  const all: AgentLine[] = [];
  for (const line of [...own, ...rows.flatMap((entry) => entry.row.agents)]) {
    if (seen.has(line.key)) continue;
    seen.add(line.key);
    all.push(line);
  }
  return {
    own,
    active: ordered(rows.filter((entry) => !entry.merged)),
    merged: ordered(rows.filter((entry) => entry.merged)),
    all: all.sort(byUrgency),
  };
}

/** A workspace's agent census as App counts it (agentsByWorkspaceId). */
export interface RailAgentCount {
  total: number;
  working: number;
  sleeping: number;
}

/**
 * A project's agent census: its own agents plus every worktree's, merged ones
 * included, so a folded project stays busy (`aria-busy`, the tile's working
 * ring) while an agent works inside it. The number at the row's edge counts
 * tabs instead (DESIGN.md, "Tab counts in the rail").
 */
export function railFamilyAgentCount(
  project: Partial<RailAgentCount> | undefined,
  worktrees: ReadonlyArray<Partial<RailAgentCount> | undefined>,
): RailAgentCount {
  const sum: RailAgentCount = {
    total: project?.total ?? 0,
    working: project?.working ?? 0,
    sleeping: project?.sleeping ?? 0,
  };
  for (const count of worktrees) {
    sum.total += count?.total ?? 0;
    sum.working += count?.working ?? 0;
    sum.sleeping += count?.sleeping ?? 0;
  }
  return sum;
}
