// What a checkout's changes are compared against, from the workspace's own
// record and the repository. Apart from git-lanes.ts, which stays free of
// Electron.

import type { LaneBaseDeps } from "./git-lanes";

function samePath(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

export const laneBaseDeps: LaneBaseDeps = {
  // A copy-branch workspace forked from a branch remembers it; that is the
  // base its changes count from.
  async workspaceBase(cwd) {
    const { cachedState, loadState } = await import("./storage");
    const state = cachedState() ?? (await loadState());
    const workspace = state.workspaces.find((candidate) => samePath(candidate.cwd, cwd));
    const copy = workspace?.copyBranch;
    if (!copy || copy.mode === "checkout") return null;
    const base = copy.baseBranch?.trim();
    return base && base !== "HEAD" ? base : null;
  },
  async defaultBase(cwd) {
    const { resolveDefaultBranch } = await import("./git-worktrees");
    return resolveDefaultBranch(cwd);
  },
};
