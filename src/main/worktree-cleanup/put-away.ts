// Puts old worktrees away: one an agent made that nobody has worked in for a
// week, and that nothing uses, gives its disk space back. Merged or not, all
// of it is kept for good until it is brought back:
//
//   - its branch stays where it is;
//   - uncommitted changes become a commit under refs/codara/put-away/<id>;
//   - ignored files a fresh checkout lacks (.env.local, data/) are copied to
//     <home>/worktree-put-away/;
//   - a record in put-away-worktrees.json says how to make it again.
//
// All of that is written before the folder is deleted, and the deletion is
// the guarded one every other clean-up uses (remove.ts). Anything that cannot
// be saved, read or shown to be unused keeps the worktree.

import { promises as fsp } from "node:fs";
import { join } from "node:path";
import type { AppState, Workspace } from "@shared/types";
import type { PutAwayWorktree, WorktreeBringBackResult, WorktreePutAwayResult, WorktreeSize } from "@shared/worktree-cleanup";
import { cleanText, withRepoLock } from "../agent-worktrees";
import { writeFileAtomic } from "../fs-atomic";
import { errorText, readGitText, runGit } from "../git-exec";
import { createRailWorktree, managedWorktreesRoot } from "../git-worktrees";
import { insertCopyWorkspace } from "../workspace-state-edits";
import { agentWorktree } from "./auto-sweep";
import { canonicalPath, discoverRepos, type WorktreeCleanupDeps } from "./inspect";
import { checkoutIdentity } from "./ownership";
import { isLocalCopy, isStale, lastMomentRefusal, registrationOf, workClock } from "./rail";
import { checkCleanupTargets, removeCleanupWorktrees } from "./remove";

const REF_PREFIX = "refs/codara/put-away";

export interface PutAwayDeps extends WorktreeCleanupDeps {
  codaraHome(): string;
  sizeOf?(id: string): WorktreeSize | null;
  forgetSize?(id: string): void;
}

interface PutAwayRecord extends PutAwayWorktree {
  /** The repository itself, as the lock and the other clean-ups name it. */
  root: string;
  head: string;
  /** The commit that holds the uncommitted changes, under its ref. */
  changes?: string;
  /** Where its ignored files are. */
  files?: string;
  workspace: Workspace;
}

function recordsPath(home: string): string {
  return join(home, "put-away-worktrees.json");
}

function isRecord(value: unknown): value is PutAwayRecord {
  const entry = value as Partial<PutAwayRecord> | null;
  return (
    typeof entry?.id === "string" && typeof entry.root === "string" && typeof entry.repoCwd === "string" && typeof entry.branch === "string" &&
    typeof entry.head === "string" && typeof entry.at === "number" && typeof entry.workspace?.id === "string"
  );
}

// Throws on a file it cannot read: written over, the records in it would be lost.
async function readRecords(home: string): Promise<PutAwayRecord[]> {
  const raw = await fsp.readFile(recordsPath(home), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "[]";
    throw err;
  });
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("the list of worktrees put away could not be read");
  return parsed.filter(isRecord);
}

let writing: Promise<unknown> = Promise.resolve();

function editRecords(home: string, edit: (records: PutAwayRecord[]) => PutAwayRecord[]): Promise<void> {
  const next = writing.then(async () => writeFileAtomic(recordsPath(home), JSON.stringify(edit(await readRecords(home)), null, 2)));
  writing = next.catch(() => undefined);
  return next;
}

/** What is put away now, newest first. */
export async function listPutAway(deps: Pick<PutAwayDeps, "codaraHome" | "loadState">): Promise<PutAwayWorktree[]> {
  const records = await readRecords(deps.codaraHome());
  // A stop between the record and the deletion leaves both; the row wins.
  const rows = new Set((await deps.loadState()).workspaces.map((workspace) => workspace.id));
  return records
    .filter((record) => !rows.has(record.id))
    .sort((a, b) => b.at - a.at)
    .map(({ id, name, repoCwd, repoName, branch, at, freedBytes, changes }) => ({
      id, name, repoCwd, repoName, branch, at,
      ...(freedBytes ? { freedBytes } : {}),
      ...(changes ? { uncommitted: true } : {}),
    }));
}

/** The worktrees old enough and not on screen. Whether one is in use is asked when it goes. */
export async function oldWorktrees(deps: PutAwayDeps): Promise<Workspace[]> {
  const state = await deps.loadState();
  const root = await canonicalPath(join(deps.codaraHome(), "worktrees"));
  const { repos } = await discoverRepos(state, {});
  const old: Workspace[] = [];
  for (const repo of repos) {
    for (const workspace of repo.workspaces) {
      if (workspace.id === state.activeWorkspaceId || !isLocalCopy(workspace) || !(await agentWorktree(workspace, root))) continue;
      const registration = await registrationOf(repo, workspace.cwd).catch(() => undefined);
      if (!registration?.head || !registration.branch || registration.locked) continue;
      if (await isStale(workspace, registration.head, repo.root, deps.now().getTime(), workClock(deps))) old.push(workspace);
    }
  }
  return old;
}

export async function putAwayWorktree(deps: PutAwayDeps, workspace: Workspace): Promise<WorktreePutAwayResult> {
  const kept = (message: string): WorktreePutAwayResult => ({ status: "kept", workspaceName: workspace.name, message });
  const home = deps.codaraHome();
  const { repos } = await discoverRepos(await deps.loadState(), {});
  const repo = repos.find((candidate) => candidate.workspaces.some((row) => row.id === workspace.id));
  if (!repo) return kept("Its repository could not be read.");
  const uses = { requireKnownUsage: true, makerElsewhereOk: true };
  const [check] = await checkCleanupTargets(deps, [{ repoRoot: repo.root, path: workspace.cwd }], uses);
  if (!check || check.alreadyRemoved) return kept("Its folder is gone.");
  if (check.blockers.length) return kept(check.blockers[0].message);
  const { branch, head } = check;
  if (!branch || !head) return kept("It is not on a branch.");
  if (check.localWork?.inProgress || check.localWork?.submodules.length) {
    return kept("It holds an unfinished git operation or submodules, which cannot be saved.");
  }
  if (!(await isStale(workspace, head, repo.root, deps.now().getTime(), workClock(deps)))) return kept("It was used in the last week.");

  const ref = `${REF_PREFIX}/${workspace.id}`;
  const filesRoot = join(home, "worktree-put-away");
  const freedBytes = deps.sizeOf?.(await canonicalPath(check.path))?.bytes;
  const { outcomes } = await removeCleanupWorktrees(
    { ...deps, archiveRoot: () => filesRoot },
    {
      items: [{ repoRoot: repo.root, path: check.path, fingerprint: check.fingerprint, confirmDirty: true, confirmUnmerged: true }],
      deleteMergedBranches: false,
    },
    {
      ...uses,
      caller: { role: "studio", client: "put-away" },
      boundTo: workspace.id,
      archiveIgnored: true,
      ...(deps.sizeOf ? { sizeOf: deps.sizeOf } : {}),
      ...(deps.forgetSize ? { forgetSize: deps.forgetSize } : {}),
      beforeRemove: (aside) => lastMomentRefusal(deps, workspace, check.path, aside),
      keep: async ({ changes, files }) => {
        try {
          // The changes' parent is the last commit, so one ref holds both.
          await runGit(repo.root, ["update-ref", ref, changes ?? head]);
          await editRecords(home, (records) => [
            ...records.filter((record) => record.id !== workspace.id),
            {
              id: workspace.id,
              name: workspace.name,
              repoCwd: workspace.copyBranch!.repoCwd,
              repoName: repo.name,
              branch,
              at: deps.now().getTime(),
              root: repo.root,
              head,
              workspace,
              ...(freedBytes ? { freedBytes } : {}),
              ...(changes ? { changes } : {}),
              ...(files ? { files } : {}),
            },
          ]);
          return null;
        } catch (err) {
          return `What it holds could not be saved (${cleanText(errorText(err), 200)}), so it was put back.`;
        }
      },
    },
  );
  const outcome = outcomes[0];
  if (outcome?.status === "removed") {
    return { status: "put-away", workspaceName: workspace.name, ...(freedBytes ? { freedBytes } : {}) };
  }
  // "failed" may have deleted part of the folder, so what was saved stays.
  if (outcome?.status !== "failed") {
    await editRecords(home, (records) => records.filter((record) => record.id !== workspace.id)).catch(() => undefined);
  }
  return kept(outcome?.message ?? "It could not be put away.");
}

/** One pass over every old worktree, one at a time. */
export async function putAwayOldWorktrees(
  deps: PutAwayDeps,
  enabled: () => Promise<boolean>,
): Promise<WorktreePutAwayResult[]> {
  const done: WorktreePutAwayResult[] = [];
  if (!(await enabled())) return done;
  for (const workspace of await oldWorktrees(deps)) {
    // The cheap question first: open tabs keep most of them.
    if ((await deps.workspaceHeld?.(workspace.id, [workspace.cwd]).catch(() => null)) !== false) continue;
    if (!(await enabled())) break;
    const result = await putAwayWorktree(deps, workspace).catch(() => null);
    if (result?.status === "put-away") done.push(result);
  }
  return done;
}

async function commitAt(cwd: string, rev: string): Promise<string | null> {
  return (await readGitText(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]).catch(() => "")) || null;
}

/** Makes it again as it was: folder, changes, ignored files and row. */
export async function bringBackWorktree(
  deps: PutAwayDeps,
  id: string,
  onBack: (workspace: Workspace) => Promise<void> = async () => undefined,
): Promise<WorktreeBringBackResult> {
  const home = deps.codaraHome();
  const record = (await readRecords(home)).find((entry) => entry.id === id);
  if (!record) return { ok: false, message: "It is not put away any more." };
  const { repoCwd, branch, head, changes, files } = record;
  const ref = `${REF_PREFIX}/${id}`;
  return withRepoLock(record.root, async (): Promise<WorktreeBringBackResult> => {
    if (!(await commitAt(repoCwd, `refs/heads/${branch}`))) {
      if (!(await commitAt(repoCwd, head))) return { ok: false, message: `Its repository or its last commit is no longer at ${repoCwd}.` };
      await runGit(repoCwd, ["branch", "--", branch, head]);
    }
    const made = await createRailWorktree(
      { repoCwd, worktreesRoot: managedWorktreesRoot(home, repoCwd), checkoutBranch: branch },
      deps.loadState,
    );
    if (!made.ok) return { ok: false, message: cleanText(made.error, 300) };

    const notes: string[] = [];
    if (changes) {
      // Someone moved the branch on: the saved files would undo that work.
      const moved = (await commitAt(made.path, "HEAD")) !== head;
      const restored = !moved && (await runGit(made.path, ["restore", `--source=${changes}`, "--worktree", "--", "."]).then(() => true, () => false));
      if (!restored) notes.push(`${moved ? "The branch has newer commits, so its" : "Its"} uncommitted changes were not put back. They are saved at ${ref}.`);
    }
    if (files) {
      const copied = await fsp.cp(files, made.path, { recursive: true, force: false, verbatimSymlinks: true }).then(() => true, () => false);
      if (!copied) notes.push(`Its ignored files are still in ${files}.`);
    }

    const { copyBranch, ...row } = record.workspace;
    const checkoutId = await checkoutIdentity(made.path).catch(() => undefined);
    const { checkoutId: _old, ...createdBy } = copyBranch!.createdBy!;
    const workspace: Workspace = {
      ...row,
      cwd: made.path,
      copyBranch: {
        ...copyBranch!,
        branch,
        city: made.city,
        // From now, so the week starts again.
        createdAt: deps.now().toISOString(),
        createdBy: { ...createdBy, ...(checkoutId ? { checkoutId } : {}) },
      },
    };
    const next = await deps.updateState((current: AppState) => {
      const parent = current.workspaces.find((candidate) => candidate.cwd === repoCwd && !candidate.copyBranch);
      const { groupId: _group, ...plain } = workspace;
      return insertCopyWorkspace(current, parent?.id ?? "", { ...plain, ...(parent?.groupId ? { groupId: parent.groupId } : {}) });
    });
    deps.publishState(next);
    deps.invalidateGitCache(repoCwd);
    // What could not be put back stays saved, and is named above.
    if (!notes.length) {
      await runGit(repoCwd, ["update-ref", "-d", ref]).catch(() => undefined);
      if (files) await fsp.rm(files, { recursive: true, force: true }).catch(() => undefined);
    }
    await editRecords(home, (records) => records.filter((entry) => entry.id !== id));
    await onBack(workspace).catch(() => undefined);
    return { ok: true, workspaceId: workspace.id, ...(notes.length ? { message: notes.join(" ") } : {}) };
  });
}
