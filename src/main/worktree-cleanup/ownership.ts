import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { isRemotePath } from "@shared/remote";
import type { AppState, Workspace } from "@shared/types";
import { isWorktreeSetupFinished } from "@shared/worktree-setup";
import type { AgentWorktreeDeps, AgentWorktreeSetupRunner, WorktreeCode } from "../agent-worktrees";
import { readGitText } from "../git-exec";
import { gitDirsAsGitFinds } from "../git-state";
import { inProgressOperation } from "../git-worktrees";
import { folderIdentity } from "../worktree-folders";
import { isAtOrUnder } from "./inspect";

// A checkout removed and recreated by hand can have the same path, branch
// and tip. Both directories keep their identity when Git moves it aside.
export async function checkoutIdentity(path: string): Promise<string | undefined> {
  const dirs = await gitDirsAsGitFinds(path);
  if (!dirs || dirs.gitDir === dirs.commonDir) return undefined;
  const digest = createHash("sha256");
  for (const dir of [path, dirs.gitDir]) {
    const info = await fsp.lstat(dir, { bigint: true });
    if (!info.isDirectory() || !info.ino || !info.birthtimeNs) return undefined;
    digest.update(`${info.dev}:${info.ino}:${info.birthtimeNs}\0`);
  }
  return digest.digest("hex");
}

// Other workspaces can open a subfolder, including through an Explorer
// root or a symlink, without having a terminal in it.
export async function otherWorkspaceUsing(
  state: AppState,
  workspace: Workspace,
  paths: readonly string[],
): Promise<Workspace | undefined> {
  const roots = await Promise.all(paths.map(folderIdentity));
  for (const other of state.workspaces) {
    if (other.id === workspace.id) continue;
    for (const path of [other.remote ? null : other.cwd, ...(other.extraFolders ?? [])]) {
      if (!path || isRemotePath(path)) continue;
      const real = await folderIdentity(path);
      if (roots.some((root) => isAtOrUnder(real, root))) return other;
    }
  }
  return undefined;
}

// Check the persisted row again after waiting for the repository lock and
// once the worktree is aside. Its original path can have a new owner by then.
export async function changedCheckout(
  workspace: Workspace,
  row: Workspace | undefined,
  aside?: string,
): Promise<string | null> {
  const copy = workspace.copyBranch!;
  const current = row?.copyBranch;
  if (!row || row.remote || row.cwd !== workspace.cwd || !current ||
      current.branch !== copy.branch || current.repoCwd !== copy.repoCwd ||
      current.baseBranch !== copy.baseBranch || current.mode !== copy.mode || current.origin || current.pullRequestCode ||
      current.createdBy?.kind !== copy.createdBy?.kind || current.createdBy?.paneId !== copy.createdBy?.paneId ||
      current.createdBy?.sessionKey !== copy.createdBy?.sessionKey || current.createdBy?.checkoutId !== copy.createdBy?.checkoutId) {
    return "The workspace changed. Review it before cleanup.";
  }
  if (!aside) return null;
  if (copy.createdBy?.checkoutId && copy.createdBy.checkoutId !== await checkoutIdentity(aside)) {
    return "The checkout changed during cleanup.";
  }
  if (await readGitText(aside, ["symbolic-ref", "-q", "HEAD"]) !== `refs/heads/${copy.branch}`) {
    return "The checked-out branch changed.";
  }
  const operation = await inProgressOperation(aside);
  return operation ? `Git has a ${operation} in progress. Review it before cleanup.` : null;
}

export async function studioUse(
  deps: AgentWorktreeDeps,
  workspace: Workspace,
  roots: readonly string[],
): Promise<string | null> {
  if (deps.runningServers?.(workspace.id)) return "A development server is running in this workspace.";
  for (const path of deps.appPaths?.() ?? []) {
    const real = await folderIdentity(path);
    if (roots.some((root) => isAtOrUnder(real, root))) return "Studio runs from this checkout or keeps its data here.";
  }
  return null;
}

export async function setupUse(runner: Pick<AgentWorktreeSetupRunner, "get"> | undefined, path: string): Promise<string | null> {
  if (!runner) return null;
  const setup = await runner.get(path).catch(() => undefined);
  if (setup === undefined) return "Studio could not check worktree setup.";
  return setup && !isWorktreeSetupFinished(setup.state) ? `Worktree setup is ${setup.state}. Wait for it to finish.` : null;
}

export async function selfCleanupBlocker(
  deps: AgentWorktreeDeps,
  state: AppState,
  workspace: Workspace,
): Promise<{ code: WorktreeCode; reason: string } | null> {
  const id = workspace.copyBranch?.createdBy?.checkoutId;
  if (!id || id !== await checkoutIdentity(workspace.cwd).catch(() => undefined)) {
    return { code: "WORKTREE_CHANGED", reason: "Studio could not match this checkout to the one it created." };
  }
  if (state.activeWorkspaceId === workspace.id) {
    return { code: "WORKTREE_OPEN_TABS", reason: "This checkout is the workspace on screen." };
  }
  const busy = await studioUse(deps, workspace, [await folderIdentity(workspace.cwd)]);
  if (busy) return { code: "WORKTREE_IN_USE", reason: busy };
  const other = await otherWorkspaceUsing(state, workspace, [workspace.cwd]);
  if (other) {
    return { code: "WORKTREE_IN_USE", reason: `The workspace “${other.name}” uses this folder or a folder inside it.` };
  }
  const setup = await setupUse(deps.worktreeSetup, workspace.cwd);
  return setup ? { code: "WORKTREE_IN_USE", reason: setup } : null;
}

// General removal can suggest deleting ignored files or picking another
// target. Neither is an option for a session cleaning up its own work.
export const SELF_CLEANUP_NEXT: Partial<Record<WorktreeCode, string>> = {
  WORKTREE_NOT_FOUND: "Check the exact path returned by codara_worktree_create.",
  WORKTREE_NOT_YOURS: "Leave this checkout for its original session.",
  WORKTREE_CHANGED: "Leave this checkout in place. Check its owner, branch and files before retrying.",
  WORKTREE_DIRTY: "Review and save the local changes before retrying.",
  WORKTREE_IGNORED_FILES: "Preserve the listed files outside this checkout before retrying.",
  WORKTREE_OPERATION_IN_PROGRESS: "Check git status in this checkout. Finish the operation and recover any autostash before retrying.",
  WORKTREE_NOT_MERGED: "Wait for the exact branch tip to land before retrying.",
  WORKTREE_TARGET_NOT_FOUND: "Check the base branch and remote connection before retrying.",
  WORKTREE_BRANCH_MISMATCH: "Leave the checkout on its current branch for review.",
  WORKTREE_DETACHED_HEAD: "Leave this detached checkout in place for review.",
  WORKTREE_LOCKED: "Wait for the owner to release the worktree lock.",
  WORKTREE_MOUNT_INSIDE: "Wait until the mounted drive is no longer attached here.",
  WORKTREE_SUBMODULES: "Leave the checkout and its submodules in place for review.",
  WORKTREE_OPEN_TABS: "Wait until the workspace is off screen and its tabs and files are closed.",
  WORKTREE_ACTIVE_RUNS: "Wait for the runs using this folder to finish.",
  WORKTREE_RUNNING_PROCESSES: "Wait for the programs using this folder to finish.",
  WORKTREE_RUNNING_PANES: "Wait for the terminals using this folder to close.",
  WORKTREE_USAGE_UNKNOWN: "Wait until Studio can check open terminals, runs and programs before retrying.",
  WORKTREE_IN_USE: "Wait until this folder is no longer in use before retrying.",
  WORKTREE_NESTED_REPOSITORY: "Keep both checkouts in place for review.",
  WORKTREE_CALLER_INSIDE: "Return to the source workspace before retrying.",
  WORKTREE_NESTED_SCAN_INCOMPLETE: "Leave the checkout in place until the entire folder can be checked.",
};
