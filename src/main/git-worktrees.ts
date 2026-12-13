import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { GitCopyWorktreeResult, GitOpResult, GitRemoveWorktreeResult } from "@shared/types";
import { gitChildEnv } from "./git-env";
import { errorText, readGitText, runGit } from "./git-exec";
import { parseWorktreePorcelain, type WorktreeRegistration } from "./git-worktree-porcelain";
import {
  discardHeldLinks,
  type HeldLink,
  HeldLinksError,
  heldText,
  isDependencyLink,
  prepareWorktreeRemoval,
  restoreWorktreeLinks,
} from "./worktree-setup/links";
import { reservedDirNames, rowFolders } from "./worktree-folders";

export type { WorktreeRegistration };

// Worktree provisioning for the "Create copy branch" workspace action. Pure
// git + fs — NO electron import — so the path base (codaraHome) is passed in by
// the caller (ipc.ts). Keep this dependency-light: the integration test bundles
// it with esbuild and the only runtime import is ./git-exec.

export interface CreateCopyWorktreeInput {
  repoCwd: string;
  // Base dir for THIS repo's worktrees, e.g. ~/.SparkAgent/worktrees/<repo>.
  // Caller (ipc.ts) computes it from codaraHome so this module stays
  // electron-free and testable.
  worktreesRoot: string;
  baseBranch?: string;
  // Name for the NEW branch the worktree is created on. User-provided for the
  // Create copy dialog; generated ("sandbox-N") for autopilot sandboxes.
  newBranch: string;
  // What git forks from when set; baseBranch is then only recorded. A commit
  // SHA here sets no upstream on the new branch and can never be read as an
  // option, which is why agent-created worktrees pass the resolved commit.
  startPoint?: string;
  // Folders workspace rows still name, never handed out (pickCheckoutDirName).
  takenPaths?: readonly string[];
}

export interface CreateCheckoutWorktreeInput {
  repoCwd: string;
  worktreesRoot: string;
  // Local branch name ("feature/x"), or a remote-tracking ref like
  // "origin/feature/x" when isRemote is set.
  branch: string;
  isRemote?: boolean;
  // Folders workspace rows still name, never handed out (pickCheckoutDirName).
  takenPaths?: readonly string[];
}

export interface RemoveCopyWorktreeInput {
  repoCwd: string;
  worktreePath: string;
  branch: string;
  force?: boolean;
  deleteBranch?: boolean;
  // False keeps a failed removal a failure even when git no longer lists the
  // path as a worktree. That listing compares path spellings, so a worktree
  // reached through a symlink reads as orphaned and would be deleted
  // recursively right after git refused to remove it.
  removeOrphanDir?: boolean;
  // How long `git worktree remove` may run. A large worktree (node_modules,
  // build output) can take minutes to delete, and a git killed by the
  // default timeout leaves it half deleted.
  timeoutMs?: number;
  // Move the folder aside before deleting it: nothing new can open it by its
  // path once it is moved, `recheck` then checks it again there, and a
  // reason puts it back. A process that already had it open still can.
  aside?: { recheck(asidePath: string): Promise<string | null> };
}

const MANAGED_REPO_HASH_HEX_LENGTH = 12;

/**
 * Stable per-repository namespace for all newly managed worktrees.
 *
 * Existing worktrees are deliberately never migrated: their persisted
 * absolute paths remain valid and cleanup/recovery consumes those paths
 * directly. Canonicalizing both the basename and hash makes symlink aliases
 * converge while keeping unrelated same-named repositories isolated.
 */
export function managedWorktreesRoot(
  sparkHomeDir: string,
  repoCwd: string,
): string {
  const absolute = resolve(repoCwd);
  let canonical = absolute;
  try {
    canonical = realpathSync.native(absolute);
  } catch {
    // Provisioning will report the real git/path failure. Root derivation
    // remains deterministic if the path disappeared after user selection.
  }
  const suffix = createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex")
    .slice(0, MANAGED_REPO_HASH_HEX_LENGTH);
  return join(
    sparkHomeDir,
    "worktrees",
    `${basename(canonical)}-${suffix}`,
  );
}

async function branchExists(repoCwd: string, name: string): Promise<boolean> {
  try {
    await runGit(repoCwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

async function remoteRefExists(repoCwd: string, name: string): Promise<boolean> {
  try {
    await runGit(repoCwd, ["show-ref", "--verify", "--quiet", `refs/remotes/${name}`]);
    return true;
  } catch {
    return false;
  }
}

// The ref a new copy-branch forks from, à la Conductor ("Branched <city> from
// origin/main"). Prefer the REMOTE default branch so a copy reflects canonical
// main rather than a possibly-stale or dirty local main; fall back through the
// local default branches to the current HEAD for repos without a remote. (The
// name is historical — it returns a start-point ref, which may be a remote one
// like "origin/main"; git worktree add resolves it to a commit either way.)
export async function resolveDefaultBranch(repoCwd: string): Promise<string> {
  const known = await resolveMergeDefaultBranch(repoCwd);
  if (known) return known;
  const current = await readGitText(repoCwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return current || "main";
}

/**
 * The default branch a merge is proven against: origin/HEAD's branch, then
 * origin/main, origin/master, main or master, the first that exists. Never
 * the main checkout's current branch or HEAD, which may sit at the very
 * commit being judged; null when none exists.
 */
export async function resolveMergeDefaultBranch(repoCwd: string): Promise<string | null> {
  const originHead = await readGitText(repoCwd, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  // origin/HEAD keeps naming the branch it pointed at when that branch is
  // deleted and pruned ("refs/remotes/origin/HEAD has become dangling"): a
  // name that resolves to nothing is no default branch.
  if (originHead.startsWith("origin/") && (await remoteRefExists(repoCwd, originHead))) return originHead; // e.g. "origin/main"
  if (await remoteRefExists(repoCwd, "origin/main")) return "origin/main";
  if (await remoteRefExists(repoCwd, "origin/master")) return "origin/master";
  if (await branchExists(repoCwd, "main")) return "main";
  if (await branchExists(repoCwd, "master")) return "master";
  return null;
}

async function localBranchNames(repoCwd: string): Promise<Set<string>> {
  const out = await readGitText(repoCwd, [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ]);
  return new Set(
    out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

async function existingWorktreeDirs(worktreesRoot: string): Promise<Set<string>> {
  try {
    const entries = await readdir(worktreesRoot, { withFileTypes: true });
    return new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  } catch {
    return new Set();
  }
}

// Unique throwaway name for a sandbox worktree: "sandbox", "sandbox-2", … —
// must be free both as a local branch name and as a worktree directory.
async function pickSandboxBranchName(repoCwd: string, worktreesRoot: string): Promise<string> {
  const used = new Set<string>([
    ...(await localBranchNames(repoCwd)),
    ...(await existingWorktreeDirs(worktreesRoot)),
  ]);
  if (!used.has("sandbox")) return "sandbox";
  for (let n = 2; ; n += 1) {
    const candidate = `sandbox-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

// Count tracked files materialized into the worktree, for the chat banner's
// "copied N files" line (Conductor shows the same).
async function countTrackedFiles(worktreePath: string): Promise<number> {
  const out = await readGitText(worktreePath, ["ls-files"]);
  if (!out) return 0;
  return out.split(/\r?\n/).filter((line) => line.trim()).length;
}

export async function createCopyWorktree(
  input: CreateCopyWorktreeInput,
): Promise<GitCopyWorktreeResult> {
  try {
    const branch = input.newBranch.trim();
    if (!branch) return { ok: false, error: "No branch name given." };
    const baseBranch = input.baseBranch?.trim() || (await resolveDefaultBranch(input.repoCwd));
    const dirName = await pickCheckoutDirName(input.worktreesRoot, branch, input.takenPaths);
    const path = join(input.worktreesRoot, dirName);
    if (existsSync(path)) {
      return { ok: false, error: `Worktree path already exists: ${path}` };
    }
    mkdirSync(input.worktreesRoot, { recursive: true });
    // Invalid or already-taken branch names are left to git's own refusals —
    // its messages ("a branch named 'x' already exists", "not a valid branch
    // name") surface verbatim in the dialog.
    const startPoint = input.startPoint?.trim() || baseBranch;
    await runGit(input.repoCwd, ["worktree", "add", path, "-b", branch, startPoint]);
    const fileCount = await countTrackedFiles(path);
    return { ok: true, path, branch, city: dirName, baseBranch, mode: "fork", fileCount };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

// Branch names may contain characters a directory name can't ("feature/x"),
// so the worktree dir gets a flattened slug while git checks out the real name.
export function slugifyBranchName(name: string): string {
  const slug = name
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "branch";
}

// Worktree directory name for a branch: the slug, with a numeric suffix on
// collision. Only directory collisions matter — the slug never becomes a
// branch name (the real, possibly-slashed name is what git checks out). A
// folder a row still names counts as taken (reservedDirNames).
async function pickCheckoutDirName(
  worktreesRoot: string,
  branchName: string,
  takenPaths: readonly string[] = [],
): Promise<string> {
  const used = await existingWorktreeDirs(worktreesRoot);
  const reserved = await reservedDirNames(worktreesRoot, takenPaths);
  const isUsed = (name: string) => used.has(name) || reserved(name);
  const base = slugifyBranchName(branchName);
  if (!isUsed(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!isUsed(candidate)) return candidate;
  }
}

export async function branchWorktreePath(repoCwd: string, name: string): Promise<string | null> {
  const out = await readGitText(repoCwd, [
    "for-each-ref",
    "--format=%(worktreepath)",
    `refs/heads/${name}`,
  ]);
  return out.trim() || null;
}

// Check an EXISTING branch out into a new worktree — the "open this branch as
// a workspace" half of Create copy (createCopyWorktree is the fork half). For
// a remote-tracking ref the local namesake is reused when free, or created
// with tracking when absent. Occupied local branches are left to git's own
// atomic refusal ("already used by worktree ...") rather than a racy pre-check.
export async function createCheckoutWorktree(
  input: CreateCheckoutWorktreeInput,
): Promise<GitCopyWorktreeResult> {
  try {
    const branch = input.branch.trim();
    if (!branch) return { ok: false, error: "No branch given." };
    const shortName = input.isRemote ? branch.replace(/^[^/]+\//, "") : branch;

    let addArgs: string[];
    if (input.isRemote && !(await branchExists(input.repoCwd, shortName))) {
      // Remote-only branch: create the local counterpart, tracking the remote.
      addArgs = ["-b", shortName, branch];
    } else {
      if (input.isRemote) {
        // The local namesake exists; only reusable when nothing has it checked
        // out. Pre-checked here because the free case runs a different command.
        const usedAt = await branchWorktreePath(input.repoCwd, shortName);
        if (usedAt) {
          return {
            ok: false,
            error: `Branch '${shortName}' is already checked out at ${usedAt}`,
          };
        }
      }
      addArgs = [shortName];
    }

    const dirName = await pickCheckoutDirName(input.worktreesRoot, shortName, input.takenPaths);
    const path = join(input.worktreesRoot, dirName);
    if (existsSync(path)) {
      return { ok: false, error: `Worktree path already exists: ${path}` };
    }
    mkdirSync(input.worktreesRoot, { recursive: true });
    await runGit(input.repoCwd, ["worktree", "add", path, ...addArgs]);
    const fileCount = await countTrackedFiles(path);
    return { ok: true, path, branch: shortName, city: dirName, mode: "checkout", fileCount };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

// --- Sandbox worktrees for unattended/autopilot workers ---------------------
// Same machinery as the "Create copy" action, but driven by the orchestrator
// to filesystem-isolate each unattended worker. The fork point is the run's
// checkpoint (refs/spark/runs/{runId}, resolved to a ref/sha by the caller)
// passed as `startPoint`; when omitted, createCopyWorktree falls back to
// resolveDefaultBranch. The sandbox-N name is picked over the SANDBOX
// worktreesRoot the caller hands in (kept distinct from the copy-branch
// root). Electron-free, exactly like createCopyWorktree.

export interface CreateSandboxWorktreeInput {
  repoCwd: string;
  // Base dir for sandbox worktrees, computed by the caller from codaraHome so
  // this module stays electron-free.
  worktreesRoot: string;
  // Run checkpoint ref or sha to fork from. Omit to let createCopyWorktree
  // resolve the repo's default branch.
  startPoint?: string;
}

export interface RemoveSandboxWorktreeInput {
  repoCwd: string;
  worktreePath: string;
  branch: string;
}

export async function createSandboxWorktree(
  input: CreateSandboxWorktreeInput,
): Promise<GitCopyWorktreeResult> {
  const name = await pickSandboxBranchName(input.repoCwd, input.worktreesRoot);
  return createCopyWorktree({
    repoCwd: input.repoCwd,
    worktreesRoot: input.worktreesRoot,
    // startPoint is the run checkpoint ref/sha; undefined => resolveDefaultBranch.
    baseBranch: input.startPoint,
    newBranch: name,
  });
}

// Force-remove a sandbox worktree and delete its throwaway branch on run
// cleanup. Thin re-export of removeCopyWorktree with force + deleteBranch.
// NOTE: deleteBranch uses git branch -d (safe delete), which refuses if the
// branch carries unmerged commits — intended, so unmerged sandbox work isn't
// silently dropped; callers wanting hard removal can fall back to
// removeCopyWorktree directly.
export async function removeSandboxWorktree(
  input: RemoveSandboxWorktreeInput,
): Promise<GitRemoveWorktreeResult> {
  return removeCopyWorktree({
    repoCwd: input.repoCwd,
    worktreePath: input.worktreePath,
    branch: input.branch,
    force: true,
    deleteBranch: true,
  });
}

// Pipe a patch to `git apply` over stdin. execFile can't stream stdin, so spawn
// directly here with the same hardening flags as git-exec.runGit. Mirrors the
// approach in git-apply.ts, kept local so this module stays import-light (only
// node built-ins + ./git-exec).
function gitApplyStdin(cwd: string, args: string[], patch: string): Promise<GitOpResult> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", cwd, "-c", "credential.interactive=false", ...args], {
      windowsHide: true,
      env: gitChildEnv(),
    });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (e) => resolve({ ok: false, error: e.message }));
    child.on("close", (code) => {
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: stderr.trim() || `git apply exited with code ${code}` });
    });
    child.stdin.on("error", () => {
      /* ignore EPIPE if git rejected the patch before reading stdin */
    });
    child.stdin.end(patch.endsWith("\n") ? patch : `${patch}\n`);
  });
}

export interface MergeBackSandboxWorktreeInput {
  // The run workspace repo the worktree was forked from; merge-back targets
  // this repo's working tree.
  repoCwd: string;
  // The sandbox worktree the unattended worker ran inside.
  worktreePath: string;
}

export type MergeBackSandboxResult =
  | { ok: true; changed: boolean }
  | { ok: false; error: string };

// Converge a sandboxed worker's edits back into the run workspace. Unattended
// workers run inside an isolated worktree forked off the run checkpoint and
// edit files in place without committing, so the worker's contribution is the
// worktree's diff against its own HEAD (the fork point). We stage everything in
// the worktree (`add -A`, which covers adds/mods/deletes), emit a binary-safe
// patch of that index against HEAD, and apply it to the base repo's working
// tree — leaving the changes unstaged for review, matching how checkpoint
// restore surfaces work as pending changes.
//
// `changed:false` means the worker touched nothing (empty diff) — a no-op
// success, not an error. The base repo's working tree is only ever appended to
// via `git apply`; we never reset, checkout, or otherwise discard existing work
// there, so the non-sandbox path and any concurrent state are untouched.
export async function mergeBackSandboxWorktree(
  input: MergeBackSandboxWorktreeInput,
): Promise<MergeBackSandboxResult> {
  try {
    // Stage all worker edits in the worktree so new and deleted files are
    // captured, not just modifications. Writes only the worktree's own index.
    await runGit(input.worktreePath, ["add", "-A"]);
    // Full, binary-safe patch of the worker's changes vs. the fork point.
    // --cached compares the index (just staged) to HEAD; HEAD is the fork
    // commit because unattended workers don't commit inside the worktree.
    const { stdout: patch } = await runGit(input.worktreePath, [
      "diff",
      "--binary",
      "--cached",
      "HEAD",
    ]);
    if (!patch.trim()) {
      return { ok: true, changed: false };
    }
    // Apply to the base repo's working tree (no --cached: leave it unstaged for
    // review). Plain `git apply` validates the whole patch up front and is
    // effectively all-or-nothing, so a patch that doesn't apply cleanly (e.g.
    // the base drifted from the fork point) fails without half-writing or
    // leaving conflict markers — we surface that as an error and leave the
    // worktree intact rather than partially mutating the workspace.
    // --whitespace=nowarn keeps the git output quiet.
    const applied = await gitApplyStdin(
      input.repoCwd,
      ["apply", "--whitespace=nowarn"],
      patch,
    );
    if (!applied.ok) return applied;
    return { ok: true, changed: true };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

// Normalize a path for comparison: forward slashes, no trailing slash, lower
// case. git emits worktree paths with `/` (and sometimes a different drive-
// letter case) on Windows, while Codara hands us native `\` paths — so we can't
// compare them raw.
export function normalizePathForCompare(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// Is `worktreePath` currently a registered worktree of `repoCwd`? We parse
// `git worktree list --porcelain` rather than matching git's error text, which
// is locale-dependent ("is not a working tree" only in English).
export async function isRegisteredWorktree(repoCwd: string, worktreePath: string): Promise<boolean> {
  try {
    const out = await readGitText(repoCwd, ["worktree", "list", "--porcelain"]);
    const target = normalizePathForCompare(worktreePath);
    return out
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => normalizePathForCompare(line.slice("worktree ".length).trim()))
      .includes(target);
  } catch {
    return false;
  }
}

// Drop one worktree's registration once its folder is gone. `git worktree
// prune` would also drop every other registration whose folder is missing at
// that moment, such as a worktree on a drive that is only unmounted, and its
// branch would then look free and its work unlisted. `git worktree remove` on
// a missing folder deletes just that entry and refuses a locked one.
export async function dropMissingWorktreeRegistration(
  repoCwd: string,
  worktreePath: string,
): Promise<GitOpResult> {
  try {
    const target = normalizePathForCompare(resolve(worktreePath));
    const entry = (await listWorktreeRegistrations(repoCwd)).find(
      (candidate) => normalizePathForCompare(candidate.path) === target,
    );
    if (!entry || entry.locked || !(await pathIsAbsent(entry.path))) return { ok: true };
    await runGit(repoCwd, ["worktree", "remove", entry.path]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

// Clear an orphaned worktree directory off disk. Heavily guarded: we only ever
// delete a path that is non-empty, distinct from the repo root, and NOT an
// ancestor of the repo (so a bad input can never wipe the repository itself).
async function removeOrphanWorktreeDir(repoCwd: string, worktreePath: string): Promise<GitOpResult> {
  const target = normalizePathForCompare(worktreePath);
  const repo = normalizePathForCompare(repoCwd);
  if (!target || target === repo || repo.startsWith(`${target}/`)) {
    return { ok: false, error: `Refusing to remove unsafe worktree path: ${worktreePath}` };
  }
  try {
    if (existsSync(worktreePath)) {
      await rm(worktreePath, { recursive: true, force: true });
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

// ── Moving a folder aside before it is deleted ─────────────────────────────

const ASIDE_SUFFIX = ".codara-removing";

export function asidePathFor(worktreePath: string): string {
  return join(dirname(worktreePath), `.${basename(worktreePath)}${ASIDE_SUFFIX}`);
}

// Studio's own note that it moved a folder aside, kept in the repository's
// git folder (never in the folder itself) until the folder is deleted or
// back: a folder of that name that Studio did not move is never touched.
interface AsideNote {
  original: string;
  aside: string;
  /** The user's links held beside it for the removal, put back with it. */
  links?: HeldLink[];
}

// Held links a note names: only entries this removal made, in the holding
// folder beside the original (releaseWorktreeLinks); anything else is no
// held link of Studio's and is never touched.
function notedLinks(note: AsideNote, value: unknown): HeldLink[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const prefix = `${resolve(note.original)}.links-`;
  const links: HeldLink[] = [];
  for (const entry of value) {
    const { path, held } = (entry ?? {}) as Partial<HeldLink>;
    if (typeof path !== "string" || typeof held !== "string" || !held.startsWith(prefix) || resolve(held) !== held) return null;
    links.push({ path, held });
  }
  return links;
}

async function asideNotesDir(repoCwd: string): Promise<string> {
  const common = (await runGit(repoCwd, ["rev-parse", "--git-common-dir"])).stdout.trim();
  return join(resolve(repoCwd, common), "codara-aside");
}

function asideNoteName(aside: string): string {
  return `${createHash("sha256").update(resolve(aside)).digest("hex").slice(0, 24)}.json`;
}

async function noteAside(repoCwd: string, note: AsideNote): Promise<void> {
  const dir = await asideNotesDir(repoCwd);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, asideNoteName(note.aside)), JSON.stringify(note));
}

async function clearAsideNote(repoCwd: string, aside: string): Promise<void> {
  const dir = await asideNotesDir(repoCwd).catch(() => null);
  if (dir) await rm(join(dir, asideNoteName(aside)), { force: true }).catch(() => undefined);
}

/**
 * Puts back every folder a removal of this repository left aside (Studio
 * stopped between the move and the delete or the move back), as its notes
 * say. Runs under the repository lock before a removal or cleanup looks at
 * anything. `restored` lists the folders put back; `stuck` the aside
 * folders that could not be.
 */
export async function restoreAsideWorktrees(repoCwd: string): Promise<{ restored: string[]; stuck: string[] }> {
  const restored: string[] = [];
  const stuck: string[] = [];
  const dir = await asideNotesDir(repoCwd).catch(() => null);
  const names = dir ? await readdir(dir).catch(() => [] as string[]) : [];
  for (const name of names) {
    let note: AsideNote | null = null;
    try {
      const parsed = JSON.parse(await readFile(join(dir!, name), "utf8")) as Partial<AsideNote>;
      if (typeof parsed.original === "string" && typeof parsed.aside === "string") {
        const links = notedLinks(parsed as AsideNote, parsed.links);
        if (links) note = { original: parsed.original, aside: parsed.aside, links };
      }
    } catch {
      note = null;
    }
    if (!note || asideNoteName(note.aside) !== name) continue;
    // The held links go back into the folder wherever it is now. Any that
    // cannot (the folder deleted, something in their place) are named once.
    const linksInto = async (where: string | null) => {
      const noted = note!.links ?? [];
      const asLinks = noted.map((link) => ({ path: link.path, target: "", held: link.held }));
      const kept = where ? await restoreWorktreeLinks(where, asLinks).catch(() => noted) : noted;
      // One an earlier restore put back is held nowhere now: not named.
      for (const link of kept) if (!(await pathIsAbsent(link.held))) stuck.push(`${link.held} (the link ${link.path})`);
    };
    if (await pathIsAbsent(note.aside)) {
      // Deleted, or already back: nothing is left aside.
      await linksInto((await pathIsAbsent(note.original)) ? null : note.original);
      await clearAsideNote(repoCwd, note.aside);
      continue;
    }
    const back = await putBackAside(repoCwd, note.aside, note.original);
    if (back.ok) restored.push(note.original);
    else stuck.push(note.aside);
    await linksInto(back.ok ? note.original : note.aside);
  }
  return { restored, stuck };
}

/**
 * Moves an aside folder back to its own name: with git while git lists it
 * there, by a plain rename once git has dropped it (a removal that failed
 * halfway). Never into a folder that took its place: git would move it
 * inside that one.
 */
async function putBackAside(repoCwd: string, aside: string, original: string): Promise<GitOpResult> {
  if (!(await pathIsAbsent(original))) {
    return { ok: false, error: `Something now exists at ${original}, so the folder stays at ${aside}.` };
  }
  const registered = await isRegisteredWorktree(repoCwd, aside);
  const back = await moveWorktree(repoCwd, aside, original, registered);
  if (!back.ok) return { ok: false, error: `It could not be moved back and is at ${aside}: ${back.error}` };
  await clearAsideNote(repoCwd, aside);
  return { ok: true };
}

const FINGERPRINT_MAX_ENTRIES = 500_000;

// Electron's fs reads an .asar file as a folder and makes up the times and
// inode of every entry in it, a new inode on each look: a worktree holding
// one (an installed electron package has default_app.asar) never had the
// same digest twice, so its removal was always put back. The fingerprint
// reads the disk as it is through Electron's unpatched fs, where an archive
// is one file like any other; plain Node has no such layer.
const fingerprintFs: { lstat: typeof lstat; readdir: (path: string) => Promise<string[]>; readlink: (path: string) => Promise<string> } =
  (process.getBuiltinModule?.("original-fs") as typeof import("node:fs") | undefined)?.promises ?? { lstat, readdir, readlink };

/**
 * The ignored entries a fresh checkout brings back (installed packages,
 * build output, husky's hooks), as the removal's checks judge them. Paths
 * are relative to the worktree, with "/" between folders.
 */
export interface FingerprintRegenerable {
  /** An ignored entry as git lists it, a folder with a trailing "/". */
  entry(path: string): boolean;
  /** A file inside a regenerable folder that counts all the same: a secret written there. */
  kept(path: string): boolean;
}

/**
 * What a removal would delete, as one digest: HEAD, `git status` with
 * untracked and ignored entries, and the size, times and inode of every
 * file under those entries (ignored folders walked). Throws past 500,000
 * entries: a folder too large to compare is not removed.
 * Links count as nothing: setup's linked folders are released before the
 * delete, and removing a link loses no data. The same digest before the
 * last check and after the move means nothing was written in between.
 * With `regenerable`, what a fresh checkout rebuilds counts as nothing
 * either, but for the files it keeps and any checkout inside (a `.git`,
 * which no removal may take): an install, a cache or a tool writing its
 * own files there while the removal runs loses no data, and must not put
 * the folder back.
 */
export async function worktreeFingerprint(
  worktreePath: string,
  maxEntries = FINGERPRINT_MAX_ENTRIES,
  regenerable?: FingerprintRegenerable,
): Promise<string> {
  const hash = createHash("sha256");
  const head = await readGitText(worktreePath, ["rev-parse", "--verify", "HEAD"]);
  hash.update(`${head}\0`);
  // Throws when git cannot read it: no digest is not an unchanged one.
  const { stdout: status } = await runGit(worktreePath, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
  ]);
  const records = status.split("\0");
  let budget = maxEntries;
  // A missing entry (gone since git listed it) is part of the digest; one
  // that cannot be read makes it fail, since its change would go unseen.
  const statOf = (absolute: string) =>
    fingerprintFs.lstat(absolute).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
      throw err;
    });
  // Files only: a folder holds no data of its own, and one left empty once
  // setup's links are released drops out of git's listing.
  const slashed = (relative: string) => relative.replace(/\\/g, "/");
  const walk = async (
    code: string,
    relative: string,
    info: Awaited<ReturnType<typeof statOf>>,
    regenerated = false,
    // Inside a checkout made in a regenerable folder: its links count too.
    inCheckout = false,
  ): Promise<void> => {
    budget -= 1;
    if (budget < 0) throw new Error("It holds too many files to check again before deleting it.");
    if (regenerated && basename(relative).toLowerCase() === ".git") {
      // A checkout made in it, or one gone: its own commits and changes
      // show nowhere else. Present or not is enough, its files churn.
      // Any case: a case-insensitive disk (Windows, macOS) takes .GIT.
      hash.update(`${code}\0${relative}\0${info ? "checkout" : "-"}\0`);
      return;
    }
    if (regenerated && (!info || !info.isDirectory()) && !regenerable!.kept(slashed(relative))) return;
    if (!info) {
      hash.update(`${code}\0${relative}\0-\0`);
      return;
    }
    if (info.isSymbolicLink()) {
      // By what it reads, never followed; one that cannot be read fails it.
      if (inCheckout) hash.update(`${code}\0${relative}\0link:${await fingerprintFs.readlink(join(worktreePath, relative))}\0`);
      return;
    }
    if (!info.isDirectory()) {
      // The change time and inode too: a write that keeps the size and sets
      // the old modification time back, or a file replaced by another,
      // still shows.
      hash.update(`${code}\0${relative}\0${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}\0`);
      return;
    }
    const absolute = join(worktreePath, relative);
    const names = (await fingerprintFs.readdir(absolute)).sort();
    const infos = await Promise.all(names.map((name) => statOf(join(absolute, name))));
    // A checkout inside a regenerable folder (a module terraform cloned,
    // judged untouched): its own files, refs and index count, so an edit or
    // a commit made in it after the check shows.
    const checkout = regenerated && names.some((name) => name.toLowerCase() === ".git");
    for (const [index, name] of names.entries()) {
      if (checkout && name.toLowerCase() === ".git") await walkGitState(code, join(relative, name), infos[index]);
      else await walk(code, join(relative, name), infos[index], regenerated && !checkout, inCheckout || checkout);
    }
  };
  // All of a nested checkout's .git but its objects, which only grow and
  // change nothing without a ref, a log or the index changing too.
  const walkGitState = async (code: string, relative: string, info: Awaited<ReturnType<typeof statOf>>): Promise<void> => {
    if (!info?.isDirectory()) return walk(code, relative, info);
    // Present at all, as for any checkout made in a regenerable folder.
    hash.update(`${code}\0${relative}\0checkout\0`);
    const names = (await fingerprintFs.readdir(join(worktreePath, relative))).sort();
    for (const name of names) {
      if (name === "objects") continue;
      await walk(code, join(relative, name), await statOf(join(worktreePath, relative, name)), false, true);
    }
  };
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    const listed = record.slice(3);
    const path = listed.replace(/\/+$/, "");
    // A rename or copy carries its source in the next record.
    if (code[0] === "R" || code[0] === "C") index += 1;
    const regenerated = code === "!!" && regenerable !== undefined && regenerable.entry(slashed(listed));
    await walk(code, path, await statOf(join(worktreePath, path)), regenerated);
  }
  // Tracked files git status does not look at (assume-unchanged,
  // skip-worktree): an edit to one shows nowhere else.
  const { stdout: tagged } = await runGit(worktreePath, ["ls-files", "-v", "-z"]);
  for (const record of tagged.split("\0")) {
    if (record.length < 3) continue;
    const tag = record[0];
    if (tag !== "S" && tag !== "s" && tag === tag.toUpperCase()) continue;
    const path = record.slice(2);
    await walk(`h${tag}`, path, await statOf(join(worktreePath, path)));
  }
  return hash.digest("hex");
}

/**
 * Renames a worktree's folder to exactly `to`, then has git note it (`git
 * worktree repair`). A plain rename never lands inside a folder that took
 * that name, as `git worktree move` would: it fails on one that holds
 * anything. When git cannot note the move, the folder goes back.
 */
async function moveWorktree(repoCwd: string, from: string, to: string, registered = true): Promise<GitOpResult> {
  try {
    await rename(from, to);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
  if (!registered) {
    // git no longer lists it (a removal that failed halfway); a repair
    // brings back nothing, and may fail.
    await runGit(repoCwd, ["worktree", "repair", to]).catch(() => undefined);
    return { ok: true };
  }
  try {
    await runGit(repoCwd, ["worktree", "repair", to]);
    return { ok: true };
  } catch (err) {
    const undone = await rename(to, from).then(
      () => true,
      () => false,
    );
    if (undone) await runGit(repoCwd, ["worktree", "repair", from]).catch(() => undefined);
    return {
      ok: false,
      error: `git could not note the move: ${errorText(err)}${undone ? "" : ` It is at ${to}.`}`,
    };
  }
}

export interface RemoveCopyWorktreeHooks {
  // Invoked once, the first time removal fails because of a transient directory
  // lock (a process — usually a shell or agent pane — holding the worktree as
  // its cwd, which makes Windows reject the rmdir with EBUSY). The caller uses
  // this to tear down the worktree's PTYs before we retry. Awaited; a throw is
  // swallowed so a faulty hook can't abort the retry loop.
  onBusy?: () => Promise<void> | void;
}

// Path/FS error fragments that mean "momentarily locked" rather than "can't be
// done" — almost always a live shell or editor still holding the worktree as
// its cwd on Windows. Once that process is torn down the lock clears, so these
// are retried rather than surfaced.
const BUSY_FS_CODE = /\b(EBUSY|EPERM|EACCES|ENOTEMPTY|ETXTBSY)\b/i;
const BUSY_GIT_MSG =
  /(unable to remove|permission denied|being used by another process|directory not empty|resource busy|is locked)/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One removal attempt. Returns success, or an error plus whether it's a
// transient lock worth retrying (vs. a hard refusal like uncommitted changes
// without --force, which must be surfaced immediately rather than looped on).
async function tryRemoveWorktreeOnce(
  input: RemoveCopyWorktreeInput,
): Promise<{ ok: true } | { ok: false; error: string; retryable: boolean }> {
  if (!input.force) {
    // A status git could not read is not a clean one: an unreadable folder
    // (wrong permissions, a stale mount) may hold anything, and git would
    // drop its registration as if it were gone.
    let status: string;
    try {
      status = (await runGit(input.worktreePath, ["status", "--porcelain", "--untracked-files=all"])).stdout;
    } catch (err) {
      if (await isRegisteredWorktree(input.repoCwd, input.worktreePath)) {
        return { ok: false, error: `git could not read the worktree: ${errorText(err)}`, retryable: false };
      }
      status = "";
    }
    if (status.trim()) {
      return {
        ok: false,
        error: "Worktree has uncommitted changes. Use force removal to discard them.",
        retryable: false,
      };
    }
  }
  try {
    await runGit(
      input.repoCwd,
      ["worktree", "remove", ...(input.force ? ["--force"] : []), input.worktreePath],
      input.timeoutMs ? { timeout: input.timeoutMs } : {},
    );
    return { ok: true };
  } catch (err) {
    const msg = errorText(err);
    // Still a registered worktree? Then git declined for a concrete reason:
    // either a transient lock (retry) or a real refusal like local
    // modifications without --force (surface it).
    if (await isRegisteredWorktree(input.repoCwd, input.worktreePath)) {
      return { ok: false, error: msg, retryable: BUSY_GIT_MSG.test(msg) };
    }
    if (input.removeOrphanDir === false) {
      return { ok: false, error: msg, retryable: false };
    }
    // Orphaned/broken copy: the linkage is gone (admin entry pruned or the
    // worktree's own .git pointer lost), so the path is no longer a registered
    // worktree and git fails with "is not a working tree". Clear the directory
    // off disk directly so a broken copy is never permanently undeletable.
    const cleanup = await removeOrphanWorktreeDir(input.repoCwd, input.worktreePath);
    if (cleanup.ok) return { ok: true };
    return {
      ok: false,
      error: cleanup.error ?? msg,
      retryable: BUSY_FS_CODE.test(cleanup.error ?? ""),
    };
  }
}

// Untracked node_modules links (isDependencyLink): taken out with setup's
// links, so a removal never reaches through one. None when git cannot say.
export async function untrackedDependencyLinks(worktreePath: string): Promise<string[]> {
  // Each file: a pkg/ holding only a link is listed as pkg/ otherwise.
  const out = await runGit(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).then(
    (result) => result.stdout,
    () => "",
  );
  const links: string[] = [];
  const fields = out.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    // A rename or copy carries its source in the next field, which is no record.
    if (field[0] === "R" || field[0] === "C") {
      index += 1;
      continue;
    }
    if (field.startsWith("?? ") && (await isDependencyLink(worktreePath, field.slice(3)))) links.push(field.slice(3));
  }
  return links;
}

export async function removeCopyWorktree(
  input: RemoveCopyWorktreeInput,
  hooks?: RemoveCopyWorktreeHooks,
): Promise<GitRemoveWorktreeResult> {
  // Retry briefly on a transient lock. On Windows a shell or agent pane whose
  // cwd is the worktree holds the directory open, so removal fails with EBUSY
  // / "unable to remove" until that process is gone. On the first such failure
  // we ask the caller (via onBusy) to kill the worktree's PTYs, then keep
  // retrying while ConPTY + taskkill tear them down asynchronously (~1s).
  const backoffMs = [0, 150, 300, 600, 1000, 1500];
  // A folder that is already gone (deleted by hand, or by an agent's own
  // cleanup) has nothing left to remove: `git worktree remove` would refuse
  // it, so only its registration is dropped before the branch step. Only a
  // folder that does not exist counts: one that cannot be read (a stale
  // network mount) may still hold everything.
  if (await pathIsAbsent(input.worktreePath)) {
    const target = normalizePathForCompare(resolve(input.worktreePath));
    const entry = (await listWorktreeRegistrations(input.repoCwd).catch(() => [])).find(
      (candidate) => normalizePathForCompare(candidate.path) === target,
    );
    if (entry?.locked) {
      return { ok: false, error: "The worktree is locked with git worktree lock. Unlock it first." };
    }
    // Its HEAD may hold commits no branch does; the cleanup screen saves a
    // recovery ref for those before it drops the registration.
    if (entry && !entry.branch) {
      return { ok: false, error: "The worktree had a detached HEAD. Remove it from Clean up worktrees, which saves its last commit." };
    }
    const dropped = await dropMissingWorktreeRegistration(input.repoCwd, input.worktreePath);
    if (!dropped.ok) return dropped;
    return finishBranch(input);
  }
  const original = input.worktreePath;
  let askedToRelease = false;
  const release = async () => {
    if (askedToRelease || !hooks?.onBusy) return;
    askedToRelease = true;
    try {
      await hooks.onBusy();
    } catch {
      /* best-effort: the caller's release hook must never abort the retry */
    }
  };
  // Folders setup linked in from the main checkout go first, so removal can
  // never reach through them; they come back if the worktree stays. Its
  // setup is stopped by the folder's own name, before any move.
  let releasedLinks: Awaited<ReturnType<typeof prepareWorktreeRemoval>>;
  try {
    // The user's own links are taken out only where the removal notes and
    // audits them (aside); other callers leave them to git, as before.
    releasedLinks = await prepareWorktreeRemoval(original, input.aside ? await untrackedDependencyLinks(original) : []);
  } catch (err) {
    return err instanceof HeldLinksError && err.held.length
      ? { ok: false, error: errorText(err), held: err.held }
      : { ok: false, error: errorText(err) };
  }
  // A link that could not go back, something being in its place, is named,
  // and listed in the result (`held`) so no cut message can lose it.
  let held: HeldLink[] = [];
  const linksBack = async (where: string): Promise<string> => {
    // A put-back that threw may have left any of them held: all are named.
    held = await restoreWorktreeLinks(where, releasedLinks).catch(() =>
      releasedLinks.flatMap((link) => (link.held ? [{ path: link.path, held: link.held }] : [])),
    );
    return heldText(held);
  };
  const withHeld = (result: { ok: false; error: string; changed?: true }): GitRemoveWorktreeResult =>
    held.length ? { ...result, held } : result;
  let work = input;
  if (input.aside) {
    const aside = asidePathFor(original);
    const fail = async (error: string, changed = false): Promise<GitRemoveWorktreeResult> => {
      error += await linksBack(original);
      return withHeld(changed ? { ok: false, changed: true, error } : { ok: false, error });
    };
    if (!(await pathIsAbsent(aside))) {
      return fail(`Another folder is where it would be moved aside: ${aside}. Move it away, then try again.`);
    }
    try {
      const links = releasedLinks.flatMap((link) => (link.held ? [{ path: link.path, held: link.held }] : []));
      await noteAside(input.repoCwd, { original: resolve(original), aside, ...(links.length ? { links } : {}) });
    } catch (err) {
      return fail(`Its move aside could not be noted: ${errorText(err)}`);
    }
    let moved: GitOpResult = { ok: false, error: "not moved" };
    for (const delayMs of backoffMs) {
      if (delayMs) await sleep(delayMs);
      moved = await moveWorktree(input.repoCwd, original, aside);
      if (moved.ok || !(BUSY_GIT_MSG.test(moved.error) || BUSY_FS_CODE.test(moved.error))) break;
      await release();
    }
    if (!moved.ok) {
      if (await pathIsAbsent(aside)) await clearAsideNote(input.repoCwd, aside);
      return fail(moved.error);
    }
    let reason: string | null;
    try {
      reason = await input.aside.recheck(aside);
    } catch (err) {
      reason = `It could not be checked again once moved aside: ${errorText(err)}`;
    }
    if (reason) {
      const back = await putBackAside(input.repoCwd, aside, original);
      if (!back.ok) {
        // It stays where it was moved: its links come back there.
        return withHeld({ ok: false, changed: true, error: `${reason} ${back.error}${await linksBack(aside)}` });
      }
      return fail(reason, true);
    }
    work = { ...input, worktreePath: aside };
  }
  // Puts a folder that is still there after a failure back where it was.
  const putBack = async (): Promise<string> => {
    if (work === input || (await pathIsAbsent(work.worktreePath))) return "";
    const back = await putBackAside(input.repoCwd, work.worktreePath, original);
    return back.ok ? "" : ` ${back.error}`;
  };
  let lastError = "worktree removal not attempted";
  let removed = false;
  for (const delayMs of backoffMs) {
    if (delayMs) await sleep(delayMs);
    const attempt = await tryRemoveWorktreeOnce(work);
    if (attempt.ok) {
      removed = true;
      break;
    }
    lastError = attempt.error;
    if (!attempt.retryable) break;
    await release();
  }
  if (!removed) {
    const stuck = await putBack();
    return withHeld({ ok: false, error: `${lastError}${stuck}${await linksBack(stuck ? work.worktreePath : original)}` });
  }

  await discardHeldLinks(releasedLinks).catch(() => undefined);
  // Best-effort: only this worktree's own registration, if one was left.
  await dropMissingWorktreeRegistration(input.repoCwd, work.worktreePath);
  if (work !== input) await clearAsideNote(input.repoCwd, work.worktreePath);
  const done = await finishBranch(input);
  // What each of the user's links read, for the audit log: the one thing
  // of theirs that went with the folder.
  const userLinks = releasedLinks.flatMap((link) => (link.exact !== undefined ? [{ path: link.path, text: link.exact }] : []));
  return done.ok && userLinks.length ? { ...done, links: userLinks } : done;
}

async function pathIsAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

async function finishBranch(input: RemoveCopyWorktreeInput): Promise<GitRemoveWorktreeResult> {
  if (input.deleteBranch && input.branch.trim()) {
    const branchKept = await deleteBranchIfMerged(input.repoCwd, input.branch.trim());
    if (branchKept) return { ok: true, branchKept };
  }
  return { ok: true };
}

// True or false from git's own listing; null when git could not answer, which
// must never read as "already deleted".
async function localBranchPresent(repoCwd: string, branch: string): Promise<boolean | null> {
  try {
    const { stdout } = await runGit(repoCwd, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]);
    return stdout.split(/\r?\n/).some((line) => line.trim() === `refs/heads/${branch}`);
  } catch {
    return null;
  }
}

// Safe delete (`git branch -d`) after the worktree is gone. A branch that no
// longer exists (a GitHub merge or an agent already deleted it) counts as
// deleted. Null when the branch is gone; otherwise why it was kept, which
// never turns the removal into a failure.
export async function deleteBranchIfMerged(repoCwd: string, branch: string): Promise<string | null> {
  const before = await localBranchPresent(repoCwd, branch);
  if (before === null) return "it could not be read";
  if (!before) return null;
  try {
    await runGit(repoCwd, ["branch", "-d", branch]);
    return null;
  } catch (err) {
    if ((await localBranchPresent(repoCwd, branch)) === false) return null;
    const text = errorText(err);
    if (/not fully merged/i.test(text)) return "it has unmerged commits";
    const checkedOut = await branchWorktreePath(repoCwd, branch).catch(() => null);
    if (checkedOut) return `it is checked out at ${checkedOut}`;
    return text.split(/\r?\n/)[0]?.replace(/^error:\s*/i, "").trim() || "git refused to delete it";
  }
}

// --- Agent worktree checks --------------------------------------------------
// Read-only probes the agent worktree tools (agent-worktrees.ts) combine into
// a removal verdict: registrations, merge proofs, and leftover local work.

export async function listWorktreeRegistrations(repoCwd: string): Promise<WorktreeRegistration[]> {
  const { stdout } = await runGit(repoCwd, ["worktree", "list", "--porcelain", "-z"]);
  return parseWorktreePorcelain(stdout);
}

// Any failure, including an unknown object, reads as "not an ancestor": a
// missing proof only ever keeps a worktree.
export async function isAncestor(repoCwd: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await runGit(repoCwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

let mergeTreeWriteTreeSupport: Promise<boolean> | null = null;

// `merge-tree --write-tree` arrived in git 2.38. Asked once per process.
export function gitSupportsMergeTreeWriteTree(cwd: string): Promise<boolean> {
  mergeTreeWriteTreeSupport ??= readGitText(cwd, ["version"]).then((text) => {
    const match = /(\d+)\.(\d+)/.exec(text);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major > 2 || (major === 2 && minor >= 38);
  });
  return mergeTreeWriteTreeSupport;
}

// True when merging `tip` into `target` would change nothing: every change on
// the branch is already in the target, as after a squash or rebase merge. A
// later revert or a conflicting rewrite in the target makes it false, which is
// the safe direction. Both arguments must be resolved commit ids.
export async function contentInTarget(
  repoCwd: string,
  tip: string,
  target: string,
): Promise<boolean | "unsupported"> {
  if (!(await gitSupportsMergeTreeWriteTree(repoCwd))) return "unsupported";
  let merged: string;
  try {
    const { stdout } = await runGit(repoCwd, ["merge-tree", "--write-tree", target, tip]);
    merged = stdout.split(/\r?\n/)[0]?.trim() ?? "";
  } catch {
    return false;
  }
  const targetTree = await readGitText(repoCwd, ["rev-parse", "--verify", "--quiet", `${target}^{tree}`]);
  return Boolean(merged) && merged === targetTree;
}

export async function aheadCount(repoCwd: string, target: string, tip: string): Promise<number> {
  const out = await readGitText(repoCwd, ["rev-list", "--count", `${target}..${tip}`]);
  const count = Number(out);
  return Number.isFinite(count) ? count : 0;
}

export async function commitSubjectsBetween(
  repoCwd: string,
  target: string,
  tip: string,
  limit = 10,
): Promise<string[]> {
  const out = await readGitText(repoCwd, ["log", `-n${limit}`, "--format=%s", `${target}..${tip}`]);
  return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

const IN_PROGRESS_MARKERS: ReadonlyArray<readonly [string, string]> = [
  // MERGE_AUTOSTASH can outlive MERGE_HEAD. The saved changes are local
  // to this checkout, unlike ordinary entries in the shared stash list.
  ["MERGE_AUTOSTASH", "merge autostash"],
  ["rebase-merge/autostash", "rebase autostash"],
  ["rebase-apply/autostash", "rebase autostash"],
  ["MERGE_HEAD", "merge"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"],
];

// The operation left half-done in this worktree, read from its own git dir
// (each linked worktree has one), or null.
export async function inProgressOperation(worktreePath: string): Promise<string | null> {
  const gitDir = await readGitText(worktreePath, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return null;
  for (const [marker, name] of IN_PROGRESS_MARKERS) {
    if (existsSync(join(gitDir, marker))) return name;
  }
  return null;
}

// Submodules git refuses to remove a worktree over: an absorbed modules/
// directory in the worktree's own git dir, or a gitlink whose directory holds
// a checkout. Neither needs a .gitmodules entry, so a nested repository
// committed with a plain `git add` counts too.
export async function populatedSubmodules(worktreePath: string): Promise<string[]> {
  const found: string[] = [];
  const gitDir = await readGitText(worktreePath, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir && existsSync(join(gitDir, "modules"))) found.push(join(gitDir, "modules"));
  const { stdout } = await runGit(worktreePath, ["ls-files", "--stage", "-z"]);
  for (const record of stdout.split("\0")) {
    if (!record.startsWith("160000 ")) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const entry = record.slice(tab + 1);
    if (existsSync(join(worktreePath, entry, ".git"))) found.push(entry);
  }
  return found;
}

// Tracked files whose edits `git status` hides because they are marked
// assume-unchanged or skip-worktree. Removing the worktree would delete those
// edits without git reporting them. An absent skip-worktree file (a sparse
// checkout) holds no edit.
export async function hiddenLocalChanges(worktreePath: string): Promise<string[]> {
  const { stdout } = await runGit(worktreePath, ["ls-files", "-v", "--stage", "-z"]);
  const flagged: Array<{ path: string; oid: string }> = [];
  for (const record of stdout.split("\0")) {
    const tag = record[0];
    if (!tag || !(tag === "S" || (tag >= "a" && tag <= "z"))) continue;
    const match = /^\S (\d{6}) ([0-9a-f]{40,64}) \d\t([\s\S]+)$/.exec(record);
    if (!match || match[1] === "160000") continue;
    if (!existsSync(join(worktreePath, match[3]))) continue;
    flagged.push({ path: match[3], oid: match[2].toLowerCase() });
  }
  const changed: string[] = [];
  for (let i = 0; i < flagged.length; i += 100) {
    const batch = flagged.slice(i, i + 100);
    const { stdout: hashes } = await runGit(worktreePath, [
      "hash-object",
      "--",
      ...batch.map((entry) => entry.path),
    ]);
    const oids = hashes.split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
    batch.forEach((entry, index) => {
      if (oids[index] !== entry.oid) changed.push(entry.path);
    });
  }
  return changed;
}

// Git-ignored entries in the worktree, a wholly ignored directory collapsed
// to one "dir/" entry.
export async function ignoredEntries(worktreePath: string): Promise<string[]> {
  const { stdout } = await runGit(worktreePath, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ]);
  return stdout.split("\0").filter(Boolean);
}

/**
 * Create copy from the rail: a new branch, or an existing one checked out,
 * in a folder no workspace row names. When the rows cannot be read nothing
 * is made, since a folder a row still names could be handed out.
 */
export async function createRailWorktree(
  input: {
    repoCwd: string;
    worktreesRoot: string;
    checkoutBranch?: string;
    checkoutIsRemote?: boolean;
    newBranch?: string;
  },
  loadState: () => Promise<{ workspaces: readonly { cwd?: string | null; remote?: unknown }[] }>,
): Promise<GitCopyWorktreeResult> {
  let takenPaths: string[];
  try {
    takenPaths = rowFolders(await loadState());
  } catch (err) {
    return { ok: false, error: `Codara could not read its workspaces, so no worktree was made: ${errorText(err)}` };
  }
  return input.checkoutBranch
    ? createCheckoutWorktree({
        repoCwd: input.repoCwd,
        worktreesRoot: input.worktreesRoot,
        branch: input.checkoutBranch,
        isRemote: input.checkoutIsRemote,
        takenPaths,
      })
    : createCopyWorktree({
        repoCwd: input.repoCwd,
        worktreesRoot: input.worktreesRoot,
        newBranch: input.newBranch ?? "",
        takenPaths,
      });
}
