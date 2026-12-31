// Gives back the disk space of old worktrees: after a week without use, the
// installed packages and build caches of a worktree an agent made are deleted.
// Everything else stays where it is, git's own state included, so there is
// nothing to save or restore: opening it runs the worktree setup again.
//
// Only folders git ignores and tracks nothing in, and only those an installer
// or build tool marked as its own. A mark left in the worktree's private git
// folder says that packages are missing (takePackagesMark).

import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import { basename, join } from "node:path";
import type { AppState, Workspace } from "@shared/types";
import { withRepoLock } from "../agent-worktrees";
import { runGit } from "../git-exec";
import { setupDirFor } from "../worktree-setup/links";
import { agentWorktree } from "./auto-sweep";
import { canonicalPath, discoverRepos, type RepoContext, type WorktreeCleanupDeps } from "./inspect";
import { mountRefusal } from "./mounts";
import { isLocalCopy, isStale, lastMomentRefusal, registrationOf, workClock } from "./rail";
import { checkCleanupTargets } from "./remove";

const WEEK_MS = 7 * 24 * 60 * 60_000;
const MARK = "packages-removed";
const INSTALLED = [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"];
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";

export interface OldPackagesDeps extends WorktreeCleanupDeps {
  codaraHome(): string;
  forgetSize?(id: string): void;
}

/** When an installer or build last finished in it; null when it is not one of theirs. */
async function madeAt(folder: string): Promise<number | null> {
  const stat = await fsp.lstat(folder).catch(() => null);
  // A link is the main checkout's folder.
  if (!stat?.isDirectory()) return null;
  const marks = basename(folder) === "node_modules" ? INSTALLED : basename(folder) === ".next" ? ["BUILD_ID", "trace"] : ["CACHEDIR.TAG"];
  for (const name of marks) {
    const mark = await fsp.lstat(join(folder, name)).catch(() => null);
    if (!mark?.isFile()) continue;
    if (name === "CACHEDIR.TAG" && !(await fsp.readFile(join(folder, name), "utf8").catch(() => "")).startsWith(CACHE_TAG)) return null;
    return Math.max(mark.mtimeMs, stat.mtimeMs);
  }
  return null;
}

/** The folders of `worktree` that can be installed or built again, none touched for a week. */
export async function oldPackageFolders(worktree: string, now: number): Promise<string[]> {
  // Folders git ignores whole; one with a tracked file in it is not listed.
  const { stdout } = await runGit(worktree, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  const found: string[] = [];
  for (const entry of stdout.split("\0")) {
    if (!entry.endsWith("/")) continue;
    const folder = join(worktree, entry);
    const at = await madeAt(folder);
    if (at !== null && now - at >= WEEK_MS) found.push(folder);
  }
  return found;
}

async function freeWorktree(deps: OldPackagesDeps, repo: RepoContext, workspace: Workspace): Promise<boolean> {
  const now = deps.now().getTime();
  const folders = await oldPackageFolders(workspace.cwd, now);
  if (!folders.length) return false;
  return withRepoLock(repo.root, async () => {
    const [check] = await checkCleanupTargets(deps, [{ repoRoot: repo.root, path: workspace.cwd }], {
      // Windows cannot list programs by folder, but refuses to move one in use.
      requireKnownUsage: process.platform !== "win32",
      makerElsewhereOk: true,
    });
    if (!check?.head || check.alreadyRemoved || check.blockers.length || (await mountRefusal(check.path))) return false;
    if (!(await isStale(workspace, check.head, repo.root, now, workClock(deps)))) return false;
    const setupDir = await setupDirFor(check.path);
    if (!setupDir || (await lastMomentRefusal(deps, workspace, check.path))) return false;
    await fsp.mkdir(setupDir, { recursive: true });
    await fsp.writeFile(join(setupDir, MARK), "");
    const trash = trashOf(deps.codaraHome());
    await fsp.mkdir(trash, { recursive: true });
    let moved = false;
    for (const folder of folders) {
      // Moved out first: a folder half deleted would look installed.
      moved = (await fsp.rename(folder, join(trash, randomUUID())).then(() => true, () => false)) || moved;
    }
    if (!moved) await fsp.rm(join(setupDir, MARK), { force: true });
    else deps.forgetSize?.(await canonicalPath(check.path));
    return moved;
  });
}

function trashOf(home: string): string {
  return join(home, "worktree-packages-trash");
}

/** One pass over every old worktree, one at a time. Answers the names of those it took packages from. */
export async function freeOldPackages(deps: OldPackagesDeps, enabled: () => Promise<boolean>): Promise<string[]> {
  if (!(await enabled())) return [];
  const freed: string[] = [];
  const state = await deps.loadState();
  const root = await canonicalPath(join(deps.codaraHome(), "worktrees"));
  for (const repo of (await discoverRepos(state, {})).repos) {
    for (const workspace of repo.workspaces) {
      if (workspace.id === state.activeWorkspaceId || !isLocalCopy(workspace) || !(await agentWorktree(workspace, root))) continue;
      const registration = await registrationOf(repo, workspace.cwd).catch(() => undefined);
      if (!registration?.head || registration.locked) continue;
      if (!(await isStale(workspace, registration.head, repo.root, deps.now().getTime(), workClock(deps)))) continue;
      if (!(await enabled())) break;
      if (await freeWorktree(deps, repo, workspace).catch(() => false)) freed.push(workspace.name);
    }
  }
  // Also what a pass that was cut short left.
  await fsp.rm(trashOf(deps.codaraHome()), { recursive: true, force: true, maxRetries: 3 });
  return freed;
}

/** The workspace, once, when its packages were deleted here and it needs them again. */
export async function takePackagesMark(state: AppState, workspaceId: string): Promise<Workspace | null> {
  const workspace = state.workspaces.find((row) => row.id === workspaceId);
  if (!workspace || !isLocalCopy(workspace)) return null;
  const setupDir = await setupDirFor(workspace.cwd).catch(() => null);
  if (!setupDir) return null;
  return fsp.unlink(join(setupDir, MARK)).then(() => workspace, () => null);
}
