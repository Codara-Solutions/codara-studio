// Gives back the disk space of old worktrees: after a week without use, the
// installed packages (node_modules) and Next.js builds (.next) of a worktree
// an agent made are deleted. Everything else stays where it is, git's own
// state included, so there is nothing to save or restore.
//
// Only folders git ignores and tracks nothing in, and only those an installer
// or build marked as its own. Nothing is installed again by itself: a setup
// command written for a new worktree may write over files changed since. A
// list left in the worktree's private git folder lets the window say, once,
// that packages are missing (packagesMissing).

import { randomUUID } from "node:crypto";
import { promises as nodeFsp } from "node:fs";
import { basename, join, relative } from "node:path";
import type { AppState, Workspace } from "@shared/types";
import { withRepoLock } from "../agent-worktrees";
import { logMain } from "../file-log";
import { runGit } from "../git-exec";
import { assertCodaraOwnedWrite } from "../outside-write-guard";
import { setupDirFor } from "../worktree-setup/links";
import { agentWorktree } from "./auto-sweep";
import { canonicalPath, discoverRepos, type RepoContext, type WorktreeCleanupDeps } from "./inspect";
import { mountRefusal } from "./mounts";
import { isLocalCopy, isStale, lastMomentRefusal, registrationOf, workClock } from "./rail";
import { checkCleanupTargets } from "./remove";

// Electron's own fs reads an .asar file as a folder and cannot delete it.
const fsp: typeof nodeFsp =
  (process.getBuiltinModule?.("original-fs") as typeof import("node:fs") | undefined)?.promises ?? nodeFsp;

const WEEK_MS = 7 * 24 * 60 * 60_000;
const MARK = "packages-removed.json";
const TRASH = ".removed-packages";
const MADE_BY_TOOL: Record<string, readonly string[]> = {
  node_modules: [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"],
  ".next": ["BUILD_ID", "trace"],
};

export interface OldPackagesDeps extends WorktreeCleanupDeps {
  codaraHome(): string;
  forgetSize?(id: string): void;
}

/** When an installer or build last wrote it; null when it is not one of theirs. */
async function madeAt(folder: string): Promise<number | null> {
  const stat = await fsp.lstat(folder).catch(() => null);
  // A link is the main checkout's folder.
  if (!stat?.isDirectory()) return null;
  for (const name of MADE_BY_TOOL[basename(folder)] ?? []) {
    const mark = await fsp.lstat(join(folder, name)).catch(() => null);
    // The change times too: a copy can keep the old modification times.
    if (mark?.isFile()) return Math.max(mark.mtimeMs, mark.ctimeMs, stat.mtimeMs, stat.ctimeMs);
  }
  return null;
}

/** The packages and builds of `worktree`, none touched for a week. */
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

async function freeWorktree(deps: OldPackagesDeps, repo: RepoContext, workspace: Workspace, trash: string): Promise<boolean> {
  const now = deps.now().getTime();
  // Asked first because it is cheap, and again once nothing can change it.
  if (!(await oldPackageFolders(workspace.cwd, now)).length) return false;
  return withRepoLock(repo.root, async () => {
    const [check] = await checkCleanupTargets(deps, [{ repoRoot: repo.root, path: workspace.cwd }], {
      // Windows cannot list programs by folder, but refuses to move files in use.
      requireKnownUsage: process.platform !== "win32",
      makerElsewhereOk: true,
    });
    if (!check?.head || check.alreadyRemoved || check.blockers.length || (await mountRefusal(check.path))) return false;
    if (!(await isStale(workspace, check.head, repo.root, now, workClock(deps)))) return false;
    const setupDir = await setupDirFor(check.path);
    if (!setupDir || (await lastMomentRefusal(deps, workspace, check.path))) return false;
    const folders = await oldPackageFolders(check.path, now);
    if (!folders.length) return false;

    // A build comes back with the next build: only packages are worth a word.
    const packages = folders.filter((folder) => basename(folder) === "node_modules");
    if (packages.length) {
      const mark = join(setupDir, MARK);
      assertCodaraOwnedWrite(mark);
      await fsp.mkdir(setupDir, { recursive: true });
      await fsp.rm(mark, { force: true });
      await fsp.writeFile(mark, JSON.stringify(packages.map((folder) => relative(check.path, folder))), { flag: "wx" });
    }
    await fsp.mkdir(trash, { recursive: true });
    let moved = 0;
    for (const folder of folders) {
      // Moved out first: a folder half deleted would look installed.
      await fsp.rename(folder, join(trash, randomUUID())).then(
        () => (moved += 1),
        (err: unknown) => logMain("worktree-cleanup", `old packages could not be moved: ${String(err)}`),
      );
    }
    if (moved) deps.forgetSize?.(await canonicalPath(check.path));
    return moved > 0;
  });
}

async function emptyTrash(trash: string): Promise<void> {
  // A link in its place is not the folder made here.
  if (!(await fsp.lstat(trash).catch(() => null))?.isDirectory()) return;
  for (const name of await fsp.readdir(trash)) {
    const entry = join(trash, name);
    await fsp
      .rm(entry, { recursive: true, force: true })
      .catch(async () => {
        await makeWritable(entry);
        await fsp.rm(entry, { recursive: true, force: true });
      })
      .catch((err: unknown) => logMain("worktree-cleanup", `old packages could not be deleted: ${String(err)}`));
  }
  await fsp.rmdir(trash).catch(() => undefined);
}

/**
 * Some packages hold read-only folders, which nothing can be deleted from. The
 * rm that failed on one still deletes the others, so any folder may go meanwhile.
 */
async function makeWritable(dir: string): Promise<void> {
  const gone = (err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  };
  for (const entry of await fsp.chmod(dir, 0o700).then(() => fsp.readdir(dir, { withFileTypes: true })).catch(gone)) {
    if (entry.isDirectory()) await makeWritable(join(dir, entry.name));
  }
}

/** One pass over every old worktree, one at a time. Answers the names of those it took packages from. */
export async function freeOldPackages(deps: OldPackagesDeps, enabled: () => Promise<boolean>): Promise<string[]> {
  const root = await canonicalPath(join(deps.codaraHome(), "worktrees"));
  // Beside the worktrees, so on the same disk.
  const trash = join(root, TRASH);
  // What a pass that was cut short left.
  await emptyTrash(trash);
  if (!(await enabled())) return [];
  const freed: string[] = [];
  const state = await deps.loadState();
  for (const repo of (await discoverRepos(state, {})).repos) {
    for (const workspace of repo.workspaces) {
      if (workspace.id === state.activeWorkspaceId || !isLocalCopy(workspace) || !(await agentWorktree(workspace, root))) continue;
      const registration = await registrationOf(repo, workspace.cwd).catch(() => undefined);
      if (!registration?.head || registration.locked) continue;
      if (!(await isStale(workspace, registration.head, repo.root, deps.now().getTime(), workClock(deps)))) continue;
      if (!(await enabled())) break;
      if (await freeWorktree(deps, repo, workspace, trash).catch(() => false)) freed.push(workspace.name);
    }
  }
  await emptyTrash(trash);
  return freed;
}

/** True once, when packages deleted here are still missing from this workspace. */
export async function packagesMissing(state: AppState, workspaceId: string): Promise<boolean> {
  const workspace = state.workspaces.find((row) => row.id === workspaceId);
  if (!workspace || !isLocalCopy(workspace)) return false;
  const setupDir = await setupDirFor(workspace.cwd).catch(() => null);
  if (!setupDir) return false;
  const mark = join(setupDir, MARK);
  const text = await fsp.readFile(mark, "utf8").catch(() => null);
  if (text === null) return false;
  await fsp.rm(mark, { force: true });
  const folders: unknown = JSON.parse(text);
  if (!Array.isArray(folders)) return false;
  const there = await Promise.all(folders.map((folder) => fsp.lstat(join(workspace.cwd, String(folder))).then(() => true, () => false)));
  return there.includes(false);
}
