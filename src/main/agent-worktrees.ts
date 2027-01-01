import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, promises as fsp, readdirSync, readFileSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isRemotePath } from "@shared/remote";
import {
  COPY_BRANCH_CREATOR_LIMITS,
  DEFAULT_AGENT_WORKTREE_LIMIT,
  type AgentWorktreeEvent,
  type AppPreferences,
  type AppState,
  type CopyBranchCreator,
  type GitCopyWorktreeResult,
  type GitOpResult,
  type RunState,
  type Workspace,
} from "@shared/types";
import { errorText, readGitText, runGit } from "./git-exec";
import {
  aheadCount,
  branchWorktreePath,
  commitSubjectsBetween,
  contentInTarget,
  createCheckoutWorktree,
  createCopyWorktree,
  dropMissingWorktreeRegistration,
  hiddenLocalChanges,
  ignoredEntries,
  inProgressOperation,
  isAncestor,
  listWorktreeRegistrations,
  populatedSubmodules,
  removeCopyWorktree,
  restoreAsideWorktrees,
  worktreeFingerprint,
  resolveDefaultBranch,
  resolveMergeDefaultBranch,
  type FingerprintRegenerable,
  type WorktreeRegistration,
} from "./git-worktrees";
import { deleteBranch, deleteBranchIfAt } from "./git-branches";
import { listProcessesWithCommands, processChainIn } from "./owned-process-tree";
import { setupProvidedEntries } from "./worktree-setup/links";
import { holdsPullRequestCode, isPullRequestRef } from "./pull-request-code";
import { folderIdentity, isUnreadableState, sameFolder } from "./worktree-folders";
import type { WorktreeSetupStatus } from "@shared/worktree-setup";
import {
  insertCopyWorkspace,
  removeWorkspaceFromAppState,
  rollbackCreatedWorktree,
} from "./workspace-state-edits";
import type { GitHubHeadPullRequest, GitHubMergedPullRequest } from "./github-cli";
import { PROTECTED_REMOTE_BRANCHES } from "@shared/worktree-cleanup-agent";
import { isKeptBranch } from "./worktree-cleanup/kept-branches";
import { archiveIgnoredFiles } from "./worktree-cleanup/archive";
import { mountRefusal } from "./worktree-cleanup/mounts";
import { proveByMergedHead, proveByMergedPullRequestStack } from "./merged-pull-request-stack";
import { parseGitHubRemoteUrl } from "./github-ci-watch";

// Agent-managed worktrees: the logic behind the worktree.create/list/remove
// agent-socket methods and the codara_worktree_* MCP tools.
//
// Invariants (docs/architecture.md, "Agent worktrees"):
//   - The repository is always the caller's own, resolved from its run or
//     terminal pane; tool arguments never name it.
//   - A worktree is removed only when its exact tip is provably merged, it
//     holds no local work, and nothing runs in it. There is no force.
//   - Only worktrees directly under the managed root, recorded as copy-branch
//     workspaces and registered on their recorded branch are touched.
//   - Removal saves the tip under a recovery ref, deletes the directory, then
//     the branch (compare-and-delete), then the rail row, in that order, so a
//     failure leaves at worst a stale row, never a hidden live worktree.
//
// No Electron import: the socket passes every app dependency in, so the unit
// suite drives this module against throwaway repositories.

export type WorktreeCallerRole = "manager" | "studio" | "talk" | "worker";

export interface WorktreeCaller {
  role: WorktreeCallerRole;
  client: string;
  runId?: string;
  // The terminal pane the calling agent runs in, already resolved.
  paneId?: string;
  sessionKey?: string;
  // Another workspace the call acts in, already allowed by the user through
  // the cross-workspace terminal grant. Never read from tool JSON.
  workspaceId?: string;
  // The workspace the agent itself runs in, when workspaceId names another
  // one: recorded on the worktree as who works in it.
  origin?: { workspaceId: string; workspaceName: string };
  // A folder inside that workspace whose repository the call acts on, for a
  // workspace that is a folder of repositories rather than one. Set only
  // from a workspace target the socket already resolved and allowed.
  repoFolder?: string;
}

export type WorktreeCode =
  | "WORKTREE_DISABLED"
  | "WORKTREE_FORBIDDEN"
  | "WORKTREE_NO_WORKSPACE"
  | "WORKTREE_REMOTE_UNSUPPORTED"
  | "WORKTREE_NOT_A_REPO"
  | "WORKTREE_INVALID_BRANCH"
  | "WORKTREE_RESERVED_BRANCH"
  | "WORKTREE_BRANCH_EXISTS"
  | "WORKTREE_BRANCH_NOT_FOUND"
  | "WORKTREE_BRANCH_BUSY"
  | "WORKTREE_BASE_NOT_FOUND"
  | "WORKTREE_LIMIT"
  | "WORKTREE_GIT_FAILED"
  | "WORKTREE_STATE_FAILED"
  | "WORKTREE_NOT_FOUND"
  | "WORKTREE_NOT_YOURS"
  | "WORKTREE_NOT_MANAGED"
  | "WORKTREE_USER_CREATED"
  | "WORKTREE_ORIGIN_MANAGED"
  | "WORKTREE_OWNED_BY_ACTIVE_RUN"
  | "WORKTREE_OWNED_BY_LIVE_AGENT"
  | "WORKTREE_DETACHED_HEAD"
  | "WORKTREE_BRANCH_MISMATCH"
  | "WORKTREE_LOCKED"
  | "WORKTREE_DIRTY"
  | "WORKTREE_OPERATION_IN_PROGRESS"
  | "WORKTREE_IGNORED_FILES"
  | "WORKTREE_ARCHIVE_FAILED"
  | "WORKTREE_MOUNT_INSIDE"
  | "WORKTREE_SUBMODULES"
  | "WORKTREE_NESTED_REPOSITORY"
  | "WORKTREE_NESTED_SCAN_INCOMPLETE"
  | "WORKTREE_NOT_MERGED"
  | "WORKTREE_TARGET_NOT_FOUND"
  | "WORKTREE_RUNNING_PANES"
  | "WORKTREE_ACTIVE_RUNS"
  | "WORKTREE_RUNNING_PROCESSES"
  | "WORKTREE_USAGE_UNKNOWN"
  | "WORKTREE_CALLER_INSIDE"
  | "WORKTREE_OPEN_TABS"
  | "WORKTREE_IN_USE"
  | "WORKTREE_CHANGED"
  | "WORKTREE_BUSY"
  | "WORKTREE_REPO_BUSY";

export interface WorktreeRefusal {
  ok: false;
  code: WorktreeCode;
  error: string;
  hint?: string;
  [detail: string]: unknown;
}

export type MergeProof = "ancestor" | "pull-request" | "content-in-target";

export interface RendererTerminal {
  paneId: string;
  workspaceId: string;
  cwd?: string;
  /** The tab's title, to name it when it holds a worktree. */
  title?: string;
  /** The name of the tab group the tab is in. */
  group?: string;
}

export interface ProcessUse {
  pid: number;
  command: string;
}

export type { AgentWorktreeEvent };

export interface AgentWorktreeAuditEntry {
  action: "create" | "remove";
  outcome: "created" | "removed" | "refused" | "dry-run";
  code?: string | null;
  caller: WorktreeCaller;
  repo?: string | null;
  workspaceId?: string | null;
  path?: string | null;
  branch?: string | null;
  tip?: string | null;
  target?: string | null;
  proof?: string | null;
  blockers?: string[];
  recoveryRef?: string | null;
  /** The reason a removal needed no merge: its maker gave the branch up. */
  givenUp?: { pr: number; remoteCommit: string } | null;
  /** What the user was told, when a press ended before the removal. */
  message?: string | null;
  /** The user's node_modules links that went with a removed folder, as each read. */
  links?: Array<{ path: string; text: string }>;
  /** The user's node_modules links a failed removal left held, and where. */
  heldLinks?: Array<{ path: string; held: string }>;
}

export interface AgentWorktreeDeps {
  loadState(): Promise<AppState>;
  updateState(mutator: (state: AppState) => AppState | Promise<AppState>): Promise<AppState>;
  loadPreferences(): Promise<AppPreferences>;
  publishState(state: AppState): void;
  invalidateGitCache(cwd: string): void;
  getRun(runId: string): Promise<RunState | null>;
  listRuns(): Promise<RunState[]>;
  // The workspace the renderer shows a pane in, or null when it cannot say.
  paneWorkspaceId(paneId: string): Promise<string | null>;
  sessionKey?(paneId: string): Promise<string | undefined>;
  sessionCwd(paneId: string): string | null;
  sessionsUnderCwd(dir: string): string[];
  // Studio and its own children are excluded from the process scan.
  appPaths?(): string[];
  runningServers?(workspaceId: string): number;
  // Null when the renderer did not answer.
  listRendererTerminals(): Promise<RendererTerminal[] | null>;
  // Whether the window shows this workspace, has tabs of it, or has a tab of
  // any workspace on a file inside one of paths (an editor buffer may hold
  // unsaved work). Null when it did not answer.
  workspaceHeld(workspaceId: string, paths: readonly string[]): Promise<boolean | null>;
  // Null when the platform offers no process scan.
  processesUnderCwd(dir: string): Promise<ProcessUseList | null>;
  github: {
    listPullRequestsForHead(cwd: string, branch: string): Promise<GitHubMergedPullRequest[]>;
    listMergedPullRequests(cwd: string, limit: number): Promise<GitHubMergedPullRequest[]>;
    // Merged pull requests that hold this commit. Absent: none are looked up.
    listPullRequestsForCommit?(cwd: string, sha: string): Promise<GitHubMergedPullRequest[]>;
    // Every pull request with this head, in any state. Absent: no branch is
    // ever taken for given up (RemovalVerdict.givenUp).
    listPullRequestStatesForHead?(cwd: string, branch: string, repository: string): Promise<GitHubHeadPullRequest[]>;
  };
  sendAgentEvent(event: AgentWorktreeEvent): void;
  audit(entry: AgentWorktreeAuditEntry): Promise<void>;
  worktreesRoot(repoCwd: string): string;
  now(): Date;
  randomId(): string;
  // Runs between the unlocked verification and the locked re-check of a
  // removal. Tests use it to change the worktree in that window.
  afterVerify?(): Promise<void>;
  // How many ignored directories the nested-checkout scan may visit. Tests
  // lower it to reach the limit without building a huge tree.
  nestedScanMaxDirs?: number;
  // How long a pane has had no input or output (ms), and its shell's pid;
  // null when unknown. The maker's tab quiet for MAKER_IDLE_MS holds only
  // unfinished work.
  paneIdleMs?(paneId: string): number | null;
  sessionPid?(paneId: string): number | null;
  // Where a removal keeps the ignored files a fresh checkout cannot bring
  // back (worktree-cleanup/archive.ts). Absent: they block, or are deleted
  // with discardIgnoredFiles.
  archiveRoot?(): string;
  // Why a folder with a drive mounted inside must stay, or null. Absent: the
  // real check (worktree-cleanup/mounts.ts); tests stand in for it here.
  mountRefusal?(path: string): Promise<string | null>;
  // Worktree setup kept in the repository (.worktreeinclude and
  // .codara/worktree.json, src/main/worktree-setup). Without it a created
  // worktree only reports the user's setup command for the agent to run.
  worktreeSetup?: AgentWorktreeSetupRunner;
  // Trusts a new worktree for Claude Code (claude-pretrust.ts) so the first
  // Claude pane there does not stop at its folder trust prompt.
  pretrustClaude?(path: string, workspaces: readonly Workspace[]): Promise<unknown>;
}

export interface AgentWorktreeSetupRunner {
  // Null when the repository configures nothing and the user has no command.
  start(request: {
    sourceCwd: string;
    worktreePath: string;
    trigger: "agent";
    workspaceId?: string;
    workspaceName?: string;
    branch?: string;
  }): Promise<WorktreeSetupStatus | null>;
  whenPrepared(id: string): Promise<WorktreeSetupStatus | null>;
  // Without throughApproval a command waiting for the user ends the wait.
  waitFor(id: string, timeoutMs: number, options?: { throughApproval?: boolean }): Promise<WorktreeSetupStatus | null>;
  get(idOrPath: string): Promise<WorktreeSetupStatus | null>;
  tail(id: string, lines: number): Promise<string>;
  summary(status: WorktreeSetupStatus, logTail: string): Record<string, unknown>;
  // Stops a setup still going in the worktree and waits (at most timeoutMs)
  // until it no longer writes there. False when it did not stop in time.
  stop?(idOrPath: string, timeoutMs: number): Promise<boolean>;
  // Takes its card off the tray, once the worktree is gone. By the id get()
  // gave while the folder existed: its stored path may be spelled otherwise.
  dismiss?(idOrPath: string): Promise<void>;
}

// codara_worktree_create waits at most this long for a setup that asks
// agents to wait; codara_worktree_setup can wait longer. Both stay under the
// 11 minutes Codex gives one MCP tool call.
const SETUP_WAIT_ON_CREATE_MS = 5 * 60_000;
export const SETUP_WAIT_MAX_SECONDS = 540;
const SETUP_LOG_LINES_DEFAULT = 40;
const SETUP_LOG_LINES_MAX = 200;

const FETCH_TIMEOUT_MS = 30_000;
// A rolled-back terminal worktree waits this long for its setup to stop; the
// MCP server's TERMINAL_WORKTREE_TIMEOUT_MS counts it in.
const ROLLBACK_SETUP_STOP_MS = 10_000;
const PANE_LOOKUP_TIMEOUT_MS = 2_000;
const LIST_ITEM_BUDGET_MS = 10_000;
const LIST_CONCURRENCY = 4;
const REPO_LOCK_WAIT_MS = 60_000;
export const RECOVERY_REF_PREFIX = "refs/codara/removed-worktrees";
const RECOVERY_REF_RETENTION_DAYS = 30;
const MAX_LISTED_PATHS = 20;
const MAX_TITLE = 80;
const MAX_PURPOSE = 200;
const MAX_BRANCH = 120;
const MAX_BASE = 200;
const TERMINAL_RUN_STATUSES = new Set(["complete", "failed", "cancelled"]);

// Build output and caches a fresh checkout regenerates; anything else that is
// git-ignored (.env.local, credentials, scratch notes) blocks removal until the
// caller acknowledges it. A pattern with a "/" inside is a path, from the
// worktree's root or a package root, and covers everything under it.
export const REGENERABLE_IGNORED_PATTERNS: readonly string[] = [
  "node_modules/",
  // husky's generated hooks: its install writes them again, with a
  // .gitignore of their own, so git lists each file.
  ".husky/_/",
  "dist/",
  "build/",
  "out/",
  ".next/",
  ".nuxt/",
  ".turbo/",
  ".cache/",
  "coverage/",
  "test-results/",
  "playwright-report/",
  "blob-report/",
  "target/",
  ".venv/",
  "venv/",
  "__pycache__/",
  "*.pyc",
  ".pytest_cache/",
  ".ruff_cache/",
  ".mypy_cache/",
  ".gradle/",
  ".DS_Store",
  "*.tsbuildinfo",
  ".eslintcache",
];

export const WORKTREE_MESSAGES: Record<WorktreeCode, string> = {
  WORKTREE_DISABLED: "agent worktrees are turned off in Settings > Git",
  WORKTREE_FORBIDDEN:
    "worktree changes are unavailable to workers and talk chats, and finished runs",
  WORKTREE_NO_WORKSPACE: "could not tell which Codara workspace you run in",
  WORKTREE_REMOTE_UNSUPPORTED: "worktrees are not supported for SSH workspaces yet",
  WORKTREE_NOT_A_REPO: "your workspace is not a git repository",
  WORKTREE_INVALID_BRANCH: "the branch name is not usable",
  WORKTREE_RESERVED_BRANCH: "the branch name is reserved",
  WORKTREE_BRANCH_EXISTS: "the branch already exists",
  WORKTREE_BRANCH_NOT_FOUND: "the branch does not exist locally or on origin",
  WORKTREE_BRANCH_BUSY: "the branch is checked out in another worktree",
  WORKTREE_BASE_NOT_FOUND: "the base does not resolve to a commit",
  WORKTREE_LIMIT: "the repository has reached its agent worktree limit",
  WORKTREE_GIT_FAILED: "git failed",
  WORKTREE_STATE_FAILED: "could not add the worktree to Codara; it was rolled back",
  WORKTREE_NOT_FOUND: "no Codara-managed worktree with that id or path in your repository",
  WORKTREE_NOT_YOURS: "this live session did not create this checkout on a new branch",
  WORKTREE_NOT_MANAGED: "no Codara-managed worktree with that id or path in your repository",
  WORKTREE_USER_CREATED:
    "the user created this worktree; agents may only remove worktrees they created",
  WORKTREE_ORIGIN_MANAGED: "this is a GitHub issue or PR workspace",
  WORKTREE_OWNED_BY_ACTIVE_RUN: "the worktree belongs to another active run",
  WORKTREE_OWNED_BY_LIVE_AGENT: "the worktree belongs to an agent in another terminal that is still open",
  WORKTREE_DETACHED_HEAD: "the worktree is not on its recorded branch",
  WORKTREE_BRANCH_MISMATCH: "the worktree is not on its recorded branch",
  WORKTREE_LOCKED: "the worktree is locked",
  WORKTREE_DIRTY: "the worktree has uncommitted or untracked files",
  WORKTREE_OPERATION_IN_PROGRESS: "an operation is in progress in the worktree",
  WORKTREE_IGNORED_FILES: "the worktree has ignored files that cannot be regenerated",
  WORKTREE_ARCHIVE_FAILED: "its ignored files could not be copied to the archive, so it was kept",
  WORKTREE_MOUNT_INSIDE: "a drive is mounted inside the worktree, so it was kept",
  WORKTREE_SUBMODULES: "initialized submodules block removal",
  WORKTREE_NESTED_REPOSITORY: "another git checkout or worktree is nested inside this worktree",
  WORKTREE_NESTED_SCAN_INCOMPLETE:
    "an ignored folder is too large or unreadable to check for nested checkouts",
  WORKTREE_NOT_MERGED: "the branch is not merged",
  WORKTREE_TARGET_NOT_FOUND: "the merge target was not found",
  WORKTREE_RUNNING_PANES: "terminals use the worktree",
  WORKTREE_ACTIVE_RUNS: "active Cora runs use the worktree",
  WORKTREE_RUNNING_PROCESSES: "processes use the worktree",
  WORKTREE_USAGE_UNKNOWN: "what runs in the worktree could not be read (the process scan failed or timed out)",
  WORKTREE_CALLER_INSIDE: "you are running inside this worktree",
  WORKTREE_OPEN_TABS: "the window shows the worktree or has tabs of it, or a tab shows a file inside it",
  WORKTREE_IN_USE: "another workspace or setup uses this checkout",
  WORKTREE_CHANGED: "the worktree changed during the check",
  WORKTREE_BUSY: "git could not remove the directory (in use)",
  WORKTREE_REPO_BUSY: "another worktree operation on this repository is running",
};

export const WORKTREE_HINTS: Partial<Record<WorktreeCode, string>> = {
  WORKTREE_DISABLED: "ask the user",
  WORKTREE_FORBIDDEN: "call it from a terminal or Cora chat of your own workspace; workers cannot change worktrees",
  WORKTREE_REMOTE_UNSUPPORTED: "use a local workspace; pass workspace: a local repository's id or folder",
  WORKTREE_BRANCH_NOT_FOUND: "check the name with git branch -a, or drop checkout:true to make a new branch",
  WORKTREE_BASE_NOT_FOUND: "pass base: a branch, tag or commit that exists, or leave it out to fork from the default branch",
  WORKTREE_BRANCH_BUSY: "that branch is checked out at path: work there, or choose another branch name",
  WORKTREE_GIT_FAILED: "read error for git's reason, fix that, then retry",
  WORKTREE_STATE_FAILED: "retry; the worktree was rolled back, nothing is left over",
  WORKTREE_NOT_FOUND: "call codara_worktree_list for the ids and paths; pass workspace if it is in another repository",
  WORKTREE_NOT_YOURS: "leave it in place for the session that created it",
  WORKTREE_NOT_MANAGED: "call codara_worktree_list for the ids and paths; only worktrees made by codara_worktree_create can be removed",
  WORKTREE_OWNED_BY_ACTIVE_RUN: "wait for that run to finish, or ask the user",
  WORKTREE_DETACHED_HEAD: "put the worktree back on its branch with git -C <path> switch <branch>, then retry",
  WORKTREE_BRANCH_MISMATCH: "put the worktree back on its branch with git -C <path> switch <branch>, then retry",
  WORKTREE_LOCKED: "ask the user to unlock it (git worktree unlock <path>)",
  WORKTREE_OPERATION_IN_PROGRESS: "finish or abort the merge, rebase or cherry-pick in the worktree, then retry",
  WORKTREE_NO_WORKSPACE:
    "worktree tools work for agents started in a Codara Studio terminal or Cora chat",
  WORKTREE_NOT_A_REPO:
    "pass workspace: the repository's rail workspace id or its folder (codara_worktree_create and codara_worktree_remove)",
  WORKTREE_INVALID_BRANCH: "choose another name",
  WORKTREE_RESERVED_BRANCH: "choose another name",
  WORKTREE_BRANCH_EXISTS: "pass checkout:true or choose another name",
  WORKTREE_LIMIT: "remove a merged worktree or change Agent worktrees per repository in Settings > Git > Worktrees",
  WORKTREE_USER_CREATED: "ask the user",
  WORKTREE_ORIGIN_MANAGED: "remove it from the rail",
  WORKTREE_DIRTY: "commit or discard them yourself",
  WORKTREE_IGNORED_FILES: "move them, or pass discardIgnoredFiles:true",
  WORKTREE_ARCHIVE_FAILED: "free some disk space or move them yourself, then retry",
  WORKTREE_MOUNT_INSIDE: "ask the user to unmount it, then retry",
  WORKTREE_SUBMODULES: "ask the user",
  WORKTREE_NESTED_REPOSITORY: "move or remove the nested checkout first, or ask the user",
  WORKTREE_NESTED_SCAN_INCOMPLETE:
    "delete that folder yourself if it only holds build output or dependencies, then retry; otherwise ask the user",
  WORKTREE_NOT_MERGED: "push and merge it (PR), or ask the user to delete it from the workspace rail",
  WORKTREE_TARGET_NOT_FOUND: "pass target: the branch it was merged into, such as main",
  WORKTREE_RUNNING_PANES:
    "close your own terminals with codara_terminal_close; otherwise wait or ask the user",
  WORKTREE_ACTIVE_RUNS: "wait for the runs to finish or ask the user",
  WORKTREE_OWNED_BY_LIVE_AGENT: "leave it to that agent, or ask the user",
  WORKTREE_RUNNING_PROCESSES: "stop them, or wait or ask the user",
  WORKTREE_USAGE_UNKNOWN: "try again in a minute; if it keeps failing, ask the user to remove it from the workspace rail",
  WORKTREE_CALLER_INSIDE: "call from the source workspace, or ask the user to delete it from the rail",
  WORKTREE_OPEN_TABS: "close the tabs you opened on its files; otherwise ask the user to close them",
  WORKTREE_IN_USE: "leave it in place until the other workspace or setup releases it",
  WORKTREE_CHANGED: "retry",
  WORKTREE_BUSY: "retry later",
  WORKTREE_REPO_BUSY: "retry shortly",
};

function refusal(
  code: WorktreeCode,
  error?: string,
  details: Record<string, unknown> = {},
): WorktreeRefusal {
  const hint = WORKTREE_HINTS[code];
  return {
    ok: false,
    code,
    error: cleanText(error ?? WORKTREE_MESSAGES[code], 1_000),
    ...(hint ? { hint } : {}),
    ...details,
  };
}

function isRefusal(value: unknown): value is WorktreeRefusal {
  return Boolean(value && typeof value === "object" && (value as { ok?: unknown }).ok === false);
}

export function cleanText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim()
    .slice(0, max);
}

// ── Repo lock ──────────────────────────────────────────────────────────────

export class RepoLockTimeoutError extends Error {
  constructor() {
    super(WORKTREE_MESSAGES.WORKTREE_REPO_BUSY);
    this.name = "RepoLockTimeoutError";
  }
}

const repoLocks = new Map<string, Promise<void>>();

// Create and remove on one repository run one at a time; different
// repositories run in parallel. A caller that gives up waiting keeps its
// place in the chain and releases it as soon as its turn comes, so the
// callers behind it are never stranded.
export async function withRepoLock<T>(
  key: string,
  fn: () => Promise<T>,
  options: { waitMs?: number } = {},
): Promise<T> {
  const previous = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((done) => {
    release = done;
  });
  const chained = previous.then(() => mine);
  repoLocks.set(key, chained);
  const cleanup = () => {
    release();
    if (repoLocks.get(key) === chained) repoLocks.delete(key);
  };
  const waitMs = options.waitMs ?? REPO_LOCK_WAIT_MS;
  let timer: NodeJS.Timeout | null = null;
  const acquired = await Promise.race([
    previous.then(() => true),
    new Promise<boolean>((done) => {
      timer = setTimeout(() => done(false), waitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!acquired) {
    void previous.then(cleanup);
    throw new RepoLockTimeoutError();
  }
  try {
    return await fn();
  } finally {
    cleanup();
  }
}

// ── Small helpers ──────────────────────────────────────────────────────────

async function realpathOrResolve(path: string): Promise<string> {
  try {
    return await fsp.realpath(path);
  } catch {
    return resolve(path);
  }
}

// A backslash separates folders only on Windows; elsewhere it is part of a name.
function isAtOrUnder(candidate: string, dir: string): boolean {
  const key = (path: string) => (process.platform === "win32" ? path.replace(/\\/g, "/") : path).replace(/\/+$/, "");
  const a = key(candidate);
  const b = key(dir);
  return a === b || a.startsWith(`${b}/`);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((done) => {
        timer = setTimeout(() => done(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function revParse(cwd: string, rev: string): Promise<string | null> {
  const out = await readGitText(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev]);
  return /^[0-9a-f]{40,64}$/i.test(out) ? out.toLowerCase() : null;
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  return (await revParse(cwd, ref)) !== null;
}

async function remoteNames(cwd: string): Promise<Set<string>> {
  const out = await readGitText(cwd, ["remote"]);
  return new Set(out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
}

// "origin/main" -> { remote: "origin", branch: "main" } when origin is a
// configured remote; otherwise null.
async function splitRemoteRef(
  cwd: string,
  ref: string,
): Promise<{ remote: string; branch: string } | null> {
  const slash = ref.indexOf("/");
  if (slash <= 0) return null;
  const remote = ref.slice(0, slash);
  const branch = ref.slice(slash + 1);
  if (!branch || !(await remoteNames(cwd)).has(remote)) return null;
  return { remote, branch };
}

async function fetchRemoteBranch(
  cwd: string,
  remote: string,
  branch: string,
): Promise<string | null> {
  try {
    // In English, so a remote that no longer has the branch can be told
    // from one that cannot be reached.
    await runGit(cwd, ["fetch", "--no-tags", "--end-of-options", remote, branch], {
      timeout: FETCH_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    });
    return null;
  } catch (err) {
    return cleanText(errorText(err), 300);
  }
}

interface TrackedRemoteBase {
  remote: string;
  branch: string;
  /** Its remote-tracking ref, e.g. "refs/remotes/origin/main". */
  trackingRef: string;
}

/**
 * The full name of the ref a base resolves to the way git resolves it
 * ("main" -> "refs/heads/main", "v1" -> "refs/tags/v1"); empty for a
 * commit, an expression like main~2, or a name both a tag and a branch
 * carry, which git refuses to pick for us.
 */
async function baseRefName(repoCwd: string, base: string): Promise<string> {
  return readGitText(repoCwd, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "--end-of-options", base]);
}

/**
 * The remote branch a local branch ("refs/heads/main") stands for: its
 * upstream when that is a branch on a remote, else, for the repository's
 * default branch, that branch on origin. Null for a branch that tracks
 * nothing or another local branch.
 */
async function trackedRemoteBase(repoCwd: string, localRef: string): Promise<TrackedRemoteBase | null> {
  const [upstream = "", remote = "", remoteRef = ""] = (
    await readGitText(repoCwd, [
      "for-each-ref",
      "--count=1",
      "--format=%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)",
      localRef,
    ])
  ).split("\t");
  // The remote's name, not where its refspec puts the branch, tells a remote
  // upstream from a local one (remote ".").
  if (upstream.startsWith("refs/") && remote && remote !== "." && remoteRef.startsWith("refs/heads/")) {
    return { remote, branch: remoteRef.slice("refs/heads/".length), trackingRef: upstream };
  }
  if (upstream) return null;
  const branch = localRef.slice("refs/heads/".length);
  if ((await resolveMergeDefaultBranch(repoCwd)) !== `origin/${branch}`) return null;
  return { remote: "origin", branch, trackingRef: `refs/remotes/origin/${branch}` };
}

// Commits each side has that the other lacks.
async function aheadBehind(cwd: string, local: string, remote: string): Promise<{ ahead: number; behind: number } | null> {
  const out = await readGitText(cwd, ["rev-list", "--left-right", "--count", `${local}...${remote}`]);
  const match = /^(\d+)\s+(\d+)$/.exec(out);
  return match ? { ahead: Number(match[1]), behind: Number(match[2]) } : null;
}

async function hasCommit(cwd: string, oid: string): Promise<boolean> {
  try {
    await runGit(cwd, ["cat-file", "-e", `${oid}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export interface RemoteCommit {
  remote: string;
  /** The branch on the remote, a HEAD alias resolved. */
  branch: string;
  commit: string;
}

/**
 * Where a remote branch is now, read from the remote itself and never from a
 * tracking ref: "origin/main", "main" (origin's), or a HEAD alias
 * ("origin/HEAD", "HEAD") resolved through the remote's own symbolic ref.
 * The commit is fetched when git does not have it, the way a plain fetch of
 * that branch would, so tracking refs move no further than they do then.
 * Null on any failure: no remote, unreachable, no such branch, a commit
 * still missing.
 */
export async function remoteCommitNow(repo: string, name: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<RemoteCommit | null> {
  const split = await splitRemoteRef(repo, name);
  const remote = split?.remote ?? "origin";
  let branch = split ? split.branch : name;
  try {
    if (!split && !(await remoteNames(repo)).has(remote)) return null;
    if (branch === "HEAD") {
      const { stdout } = await runGit(repo, ["ls-remote", "--symref", "--end-of-options", remote, "HEAD"], { timeout: timeoutMs });
      const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(stdout);
      if (!match) return null;
      branch = match[1];
    }
    await runGit(repo, ["check-ref-format", `refs/heads/${branch}`]);
    const { stdout } = await runGit(repo, ["ls-remote", "--end-of-options", remote, `refs/heads/${branch}`], { timeout: timeoutMs });
    const line = stdout.split(/\r?\n/).find((entry) => entry.endsWith(`\trefs/heads/${branch}`));
    const commit = line?.split("\t")[0]?.trim().toLowerCase() ?? "";
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) return null;
    if (!(await hasCommit(repo, commit))) {
      await runGit(repo, ["fetch", "--no-tags", "--end-of-options", remote, `refs/heads/${branch}`], { timeout: timeoutMs });
      if (!(await hasCommit(repo, commit))) return null;
    }
    return { remote, branch, commit };
  } catch {
    return null;
  }
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

function hexFrom(id: string, length: number): string {
  const hex = id.replace(/[^0-9a-f]/gi, "").toLowerCase();
  return (hex + "000000").slice(0, length);
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

// Secrets and local configuration a checkout never brings back (.env and
// its variants, keys and certificates, package and network credentials),
// wherever they sit: only a pattern the user marked regenerable for the
// repository can let one go. The committed templates are not.
const SECRET_FILES = [
  /^\.env(?:[.-](?!(?:example|sample|template|dist|defaults)$)[\w.-]+)?$/i,
  /^\.(?:envrc|npmrc|netrc)$/i,
  /\.(?:pem|key)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/i,
];

// Tool caches that hold nothing a test run or build cannot write again. They
// never block a removal, at any depth, whether git ignores them or lists them
// as untracked (a repository that does not ignore __pycache__). Each entry is
// a folder name or a path of folders. Anything else keeps its protection.
export const REGENERABLE_CACHE_DIRS: readonly string[] = [
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  ".turbo",
  ".next/cache",
  "node_modules/.vite",
];
// Output folders that are caches only at the worktree's root: a nested
// docs/coverage/ may be hand-made.
const REGENERABLE_ROOT_CACHE_DIRS: readonly string[] = ["coverage"];

/** The path (as folder names from the worktree's root) lies inside an allowlisted cache folder. */
export function isRegenerableCachePath(folders: readonly string[], isDir = true): boolean {
  // A file that merely carries a cache folder's name is not one.
  const room = isDir ? 0 : 1;
  if (folders.length === 0) return false;
  if (REGENERABLE_ROOT_CACHE_DIRS.includes(folders[0]) && folders.length > room) return true;
  for (const dir of REGENERABLE_CACHE_DIRS) {
    const parts = dir.split("/");
    for (let start = 0; start + parts.length + room <= folders.length; start += 1) {
      if (parts.every((part, index) => folders[start + index] === part)) return true;
    }
  }
  return false;
}

export function isSecretFile(name: string): boolean {
  return SECRET_FILES.some((pattern) => pattern.test(name));
}

// Installed packages: a key or .env in one is the package's own file and
// comes back with the install, so the walk does not list them as secrets.
const DEPENDENCY_STORES = new Set(["node_modules", ".venv", "venv", "__pypackages__"]);

function inDependencyStore(relative: string): boolean {
  return relative.split("/").some((segment) => DEPENDENCY_STORES.has(segment));
}

// Where a package manager or build tool keeps its output next to its
// manifest: a node_modules/ or test-results/ deeper down is regenerable only
// beside one of these.
const PACKAGE_MANIFESTS = [
  "package.json",
  "pyproject.toml",
  "setup.py",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "Gemfile",
  "deno.json",
];

// Folders a tool writes again beside its own configuration, at any depth
// (the root included): Terraform's .terraform/ next to the lock file
// terraform init writes, or to the configuration it reads, holding only what
// init writes there. Only beside one of those files and with nothing else in
// it, so a hand-made folder of that name, or a note left in one, is asked
// about.
interface ToolOutputDir {
  beside: readonly string[];
  holds: readonly string[];
  /** The folder's contents below its top level are the tool's too (given its absolute path). */
  deep(absolute: string): boolean;
}

const TOOL_OUTPUT_WALK_LIMIT = 5_000;

// What terraform init writes below .terraform/: provider binaries
// (terraform-provider-*, with lock.json in the old plugins/ layout), the
// documents packed beside them, or links into its plugin cache under
// providers/ and plugins/, and under modules/
// its modules.json beside one folder per module that file names, each a
// clone (checked on its own: isPristineModuleDownload). Anything else, or a
// walk cut short, is someone's.
const PROVIDER_BINARY = /^terraform-provider-/;
const PROVIDER_DOCUMENT = /^(?:LICENSE|README|CHANGELOG|NOTICE)(?:\.(?:md|txt))?$/;

function terraformOutputOnly(absolute: string): boolean {
  let budget = TOOL_OUTPUT_WALK_LIMIT;
  const entries = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? [] : null;
    }
  };
  for (const sub of ["providers", "plugins"]) {
    const stack = [join(absolute, sub)];
    while (stack.length) {
      const dir = stack.pop()!;
      const children = entries(dir);
      if (!children) return false;
      const unpacked = children.some((child) => child.isFile() && PROVIDER_BINARY.test(child.name));
      for (const child of children) {
        if ((budget -= 1) < 0) return false;
        if (child.isDirectory()) stack.push(join(dir, child.name));
        else if (child.isSymbolicLink() || PROVIDER_BINARY.test(child.name) || child.name === "lock.json") continue;
        else if (!unpacked || !PROVIDER_DOCUMENT.test(child.name)) return false;
      }
    }
  }
  const modules = entries(join(absolute, "modules"));
  if (!modules) return false;
  // Its manifest, when there, is the file terraform writes and reads.
  const manifest = modules.find((child) => child.name === "modules.json");
  const named = manifest ? (manifest.isFile() ? moduleFolders(join(absolute, "modules", "modules.json")) : null) : new Set<string>();
  if (!named) return false;
  const folders = modules.filter((child) => child !== manifest);
  if (!folders.length) return terraformFilesOnly(absolute);
  return (
    !!named &&
    folders.every(
      (child) =>
        child.isDirectory() &&
        named.has(child.name) &&
        (() => {
          try {
            return lstatSync(join(absolute, "modules", child.name, ".git")).isDirectory();
          } catch {
            return false;
          }
        })(),
    ) &&
    terraformFilesOnly(absolute)
  );
}

// Bigger than this, a file in .terraform/ is not one init wrote there.
const TERRAFORM_FILE_MAX_BYTES = 1024 * 1024;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isEmpty = (value: unknown) =>
  value === undefined || (Array.isArray(value) ? value.length === 0 : isPlainObject(value) && Object.keys(value).length === 0);
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));

// The backend record terraform init writes as .terraform/terraform.tfstate:
// only its own keys, a backend with a type, and modules with no output and
// no resource. Anything else (outputs, resources, a key it never writes) may
// be state someone keeps, so the folder is asked about.
export function isTerraformBackendRecord(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed) || !onlyKeys(parsed, ["version", "serial", "lineage", "terraform_version", "backend", "modules"])) return false;
  const backend = parsed.backend;
  if (!isPlainObject(backend) || !onlyKeys(backend, ["type", "config", "hash"]) || typeof backend.type !== "string") return false;
  if (backend.config !== undefined && !isPlainObject(backend.config)) return false;
  if (parsed.modules === undefined) return true;
  if (!Array.isArray(parsed.modules)) return false;
  return parsed.modules.every(
    (module) =>
      isPlainObject(module) &&
      onlyKeys(module, ["path", "outputs", "resources", "depends_on"]) &&
      Array.isArray(module.path) &&
      module.path.every((part) => typeof part === "string") &&
      isEmpty(module.outputs) &&
      isEmpty(module.resources) &&
      (module.depends_on === undefined || (Array.isArray(module.depends_on) && module.depends_on.length === 0)),
  );
}

// The files init writes at the top of .terraform/: terraform.tfstate only
// as its backend record (isTerraformBackendRecord), environment the
// workspace's name on one line, plugin_path a list of folders.
function terraformFilesOnly(absolute: string): boolean {
  const read = (name: string): string | null | undefined => {
    try {
      const stat = lstatSync(join(absolute, name));
      if (!stat.isFile() || stat.size > TERRAFORM_FILE_MAX_BYTES) return null;
      return readFileSync(join(absolute, name), "utf8");
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : null;
    }
  };
  const state = read("terraform.tfstate");
  if (state === null || (state !== undefined && !isTerraformBackendRecord(state))) return false;
  const environment = read("environment");
  if (environment === null || (environment !== undefined && !/^[^\s/\\]{1,90}\n?$/.test(environment))) return false;
  const pluginPath = read("plugin_path");
  if (pluginPath === null) return false;
  if (pluginPath !== undefined) {
    try {
      const folders: unknown = JSON.parse(pluginPath);
      if (!Array.isArray(folders) || !folders.every((folder) => typeof folder === "string")) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// The folders under .terraform/modules/ that terraform's modules.json names
// (its Dir entries); null when it cannot be read, or when any record is not
// one terraform writes (a string Key, Source and Dir): a record skipped
// could be the one naming a folder of someone's.
export function terraformModuleFolders(text: string): Set<string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.Modules)) return null;
  const names = new Set<string>();
  for (const module of parsed.Modules) {
    if (!isPlainObject(module) || typeof module.Key !== "string" || typeof module.Source !== "string" || typeof module.Dir !== "string") {
      return null;
    }
    if (module.Version !== undefined && typeof module.Version !== "string") return null;
    const match = /^\.terraform\/modules\/([^/]+)(?:\/|$)/.exec(module.Dir.replace(/\\/g, "/"));
    if (match) names.add(match[1]);
  }
  return names;
}

function moduleFolders(manifest: string): Set<string> | null {
  try {
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.size > TERRAFORM_FILE_MAX_BYTES) return null;
    return terraformModuleFolders(readFileSync(manifest, "utf8"));
  } catch {
    return null;
  }
}

const TOOL_OUTPUT_DIRS: Readonly<Record<string, ToolOutputDir>> = {
  ".terraform": {
    beside: [".terraform.lock.hcl", "main.tf"],
    holds: ["providers", "modules", "plugins", "plugin_path", "terraform.tfstate", "environment"],
    deep: terraformOutputOnly,
  },
};

/**
 * Tells whether a folder of the worktree at `root` holds a package manifest,
 * or one of `manifests` when given. `holdsOnly` tells whether a folder holds
 * nothing but the named entries; without it no tool's folder is regenerable.
 */
export type PackageRootTester = ((dir: string, manifests?: readonly string[]) => boolean) & {
  holdsOnly?(dir: string, names: readonly string[], deep?: (absolute: string) => boolean): boolean;
};

export function packageRootTester(root: string): PackageRootTester {
  const known = new Map<string, boolean>();
  const tester: PackageRootTester = (dir, manifests = PACKAGE_MANIFESTS) => {
    const key = `${dir}\0${manifests.join("\0")}`;
    let found = known.get(key);
    if (found === undefined) {
      found = manifests.some((name) => existsSync(join(root, dir, name)));
      known.set(key, found);
    }
    return found;
  };
  tester.holdsOnly = (dir, names, deep) => {
    const key = `holds\0${dir}\0${names.join("\0")}\0${deep ? "deep" : ""}`;
    let found = known.get(key);
    if (found === undefined) {
      try {
        found = readdirSync(join(root, dir)).every((name) => names.includes(name)) && (!deep || deep(join(root, dir)));
      } catch {
        found = false;
      }
      known.set(key, found);
    }
    return found;
  };
  return tester;
}

// Directory patterns ("dist/") match a collapsed ignored directory by its
// name, at the worktree's root or at a package root (isPackageRoot; without
// it, the root only): git lists a wholly ignored folder as one entry, so a
// match anywhere would let docs/test-results/ or a hand-made folder go
// unasked. Other patterns match a file's basename as a glob. A .env matches
// only the user's own patterns (extra).
export function isRegenerableIgnored(
  entry: string,
  extra: readonly string[] = [],
  isPackageRoot?: PackageRootTester,
): boolean {
  const normalized = entry.replace(/\\/g, "/");
  const isDir = normalized.endsWith("/");
  const segments = normalized.replace(/\/+$/, "").split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const last = segments[segments.length - 1];
  if (!isSecretFile(last) && isRegenerableCachePath(segments, isDir)) return true;
  const parent = segments.slice(0, -1).join("/");
  const tool = Object.hasOwn(TOOL_OUTPUT_DIRS, last) ? TOOL_OUTPUT_DIRS[last] : null;
  if (isDir && tool && isPackageRoot?.(parent, tool.beside) === true && isPackageRoot.holdsOnly?.(segments.join("/"), tool.holds, tool.deep) === true) return true;
  const atPackageRoot = parent === "" || isPackageRoot?.(parent) === true;
  const patterns = !isDir && isSecretFile(last) ? extra : [...REGENERABLE_IGNORED_PATTERNS, ...extra];
  for (const pattern of patterns) {
    const trimmed = pattern.trim().replace(/^\.\//, "");
    if (!trimmed) continue;
    const path = trimmed.replace(/\/+$/, "").split("/").filter(Boolean);
    if (path.length > 1) {
      if (underPath(segments, path, isPackageRoot)) return true;
    } else if (trimmed.endsWith("/")) {
      const name = trimmed.replace(/\/+$/, "");
      if (isDir && atPackageRoot && globToRegExp(name).test(last)) return true;
    } else if (globToRegExp(trimmed).test(last)) {
      return true;
    }
  }
  return false;
}

// The entry is the path's folder or inside it, the path taken from the
// worktree's root or from a package root above the entry.
function underPath(segments: readonly string[], path: readonly string[], isPackageRoot?: PackageRootTester): boolean {
  for (let start = 0; start + path.length <= segments.length; start += 1) {
    if (start > 0 && isPackageRoot?.(segments.slice(0, start).join("/")) !== true) continue;
    if (path.every((part, index) => globToRegExp(part).test(segments[start + index]))) return true;
  }
  return false;
}

/**
 * What the removal's change check leaves out, judged as its ignored-file
 * check judges them: regenerable entries, but for secret files written
 * inside one outside installed packages (where a key is the package's own).
 */
export function fingerprintRegenerable(root: string, extra: readonly string[]): FingerprintRegenerable {
  const isPackageRoot = packageRootTester(root);
  return {
    entry: (path) => isRegenerableIgnored(path, extra, isPackageRoot),
    kept: (path) =>
      isSecretFile(basename(path)) && !inDependencyStore(path) && !isRegenerableIgnored(path, extra),
  };
}

const NESTED_SCAN_MAX_DIRS = 50_000;
// Files the walk describes (name, size, mtime) for a confirmation's
// fingerprint, and secret files it lists: past either, it proves nothing.
const DESCRIBE_MAX_FILES = 20_000;
const SECRET_LIST_MAX = 1_000;
const NESTED_SCAN_CONCURRENCY = 16;

interface NestedScan {
  found: string[];
  /** Secret files inside ignored directories, relative to the root: a regenerable folder must not hide one. */
  secrets: string[];
  // The ignored folder the walk could not finish, or null when it saw every
  // directory under them all.
  incomplete: string | null;
}

// Checkouts (a .git file or directory) inside git-ignored directories, where
// the worktree's own status never looks. The walk has no depth limit, only a
// directory budget, and visits the directories that are not regenerable
// first so a large node_modules/ cannot use up the budget before a hand-made
// ignored folder is checked. A walk cut short by the budget or an unreadable
// directory proves nothing, so the caller must treat it as a block.
//
// On the way it lists the secret files it meets, and with `describe` it
// reports every file under a folder that is not regenerable (path, size,
// mtime, in a stable order): a confirmation of those folders is tied to
// what they held, not only to their names.
// Where terraform init clones a module: <dir>/.terraform/modules/<name>/.
const TERRAFORM_MODULE = /^(?:(.+)\/)?\.terraform\/modules\/[^/]+\/$/;

/**
 * A clone terraform init made of a module, with nothing of anyone's in it:
 * its own .git folder (not a worktree's or submodule's pointer file), no
 * change, untracked or ignored file, and no commit, stash or branch that a
 * remote branch or tag of the clone does not hold. Anything unclear is a
 * checkout, which blocks.
 */
// What terraform writes in a module clone's .git/config; any other key (a
// filter, an fsmonitor, a hook path) could run a command when git reads the
// clone, or holds something of someone's.
const CLONE_CONFIG_KEYS = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|remote\.[^\n]+\.(?:url|fetch)|branch\.[^\n]+\.(?:remote|merge))$/i;

async function plainCloneConfig(dotGit: string): Promise<boolean> {
  const text = await fsp.readFile(join(dotGit, "config"), "utf8").catch(() => null);
  if (text === null) return false;
  let section: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]$/.exec(line);
    if (header) {
      section = header[2] !== undefined ? `${header[1]}.${header[2]}` : header[1];
      continue;
    }
    const key = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=|$)/.exec(line)?.[1];
    if (!section || !key || !CLONE_CONFIG_KEYS.test(`${section}.${key}`)) return false;
  }
  // Attributes of its own could name a filter driver defined elsewhere.
  const attributes = await fsp.readFile(join(dotGit, "info", "attributes"), "utf8").catch(() => "");
  return !attributes.trim();
}

// A module terraform init cloned into .terraform/modules/<name>/ and nobody
// touched since: git really uses its .git folder; its config is what a clone
// writes (checked before git runs there); nothing changed, new, ignored or
// hidden from status (assume-unchanged, skip-worktree); and every commit any
// of its refs holds is on a remote-tracking branch (a local tag proves
// nothing). Anything unclear keeps it a checkout.
async function isPristineModuleDownload(
  root: string,
  relative: string,
  extra: readonly string[],
  isPackageRoot: PackageRootTester,
): Promise<boolean> {
  const match = TERRAFORM_MODULE.exec(relative);
  if (!match || !isRegenerableIgnored(`${match[1] ? `${match[1]}/` : ""}.terraform/`, extra, isPackageRoot)) return false;
  const clone = join(root, relative);
  const dotGit = join(clone, ".git");
  if (!(await fsp.lstat(dotGit).catch(() => null))?.isDirectory()) return false;
  if (!(await plainCloneConfig(dotGit))) return false;
  // Git metadata of its own and no one else's: none taken from another
  // folder (commondir), no worktree of its own registered elsewhere, whose
  // .git would point into this one, and no submodule's (modules).
  for (const name of ["commondir", "worktrees", "modules"]) {
    if ((await fsp.lstat(join(dotGit, name)).catch(() => null)) !== null) return false;
  }
  // Its own config only, and only what git needs to run: no global, system
  // or environment config, where a filter its tracked .gitattributes names
  // could be defined, and no GIT_* setting of the app's.
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: dirname(clone),
  };
  for (const name of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const git = (args: string[]) =>
    runGit(clone, ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, "-c", `core.attributesFile=${devNull}`, ...args], { env });
  try {
    // git walks up past a .git folder it cannot use; the worktree's own
    // status must never answer for the clone.
    const gitDir = await fsp.realpath((await git(["rev-parse", "--absolute-git-dir"])).stdout.trim());
    if (gitDir !== (await fsp.realpath(dotGit))) return false;
    // A submodule is a repository of its own, with a config nothing here
    // read: git must never run in it, and its commits are no clone's.
    const staged = await git(["ls-files", "-s", "-z"]);
    if (staged.stdout.split("\0").some((record) => record.startsWith("160000 "))) return false;
    const status = await git(["status", "--porcelain", "--ignored", "--untracked-files=all", "--ignore-submodules=all"]);
    if (status.stdout.trim()) return false;
    const hidden = await git(["ls-files", "-v", "-z"]);
    for (const record of hidden.stdout.split("\0")) {
      const tag = record[0];
      if (tag && (tag === "S" || tag !== tag.toUpperCase())) return false;
    }
    // Its reflogs too: a commit made there and reset away is still someone's.
    const own = await git(["rev-list", "--count", "--all", "--reflog", "--not", "--remotes"]);
    return own.stdout.trim() === "0";
  } catch {
    return false;
  }
}

export async function checkoutsInIgnored(
  root: string,
  entries: readonly string[],
  extra: readonly string[],
  maxDirs = NESTED_SCAN_MAX_DIRS,
  options: { isPackageRoot?: PackageRootTester; describe?: (line: string) => void } = {},
): Promise<NestedScan> {
  const isPackageRoot = options.isPackageRoot ?? packageRootTester(root);
  const found: string[] = [];
  const secrets: string[] = [];
  let incomplete: string | null = null;
  let budget = maxDirs;
  let describedFiles = 0;
  const visit = async (relative: string, described: boolean): Promise<{ dirs: string[]; lines: string[] } | null> => {
    const absolute = join(root, relative);
    if (existsSync(join(absolute, ".git"))) {
      // A module terraform init cloned, untouched since, comes back with
      // the next init: it is that tool's output, not a checkout of anyone's.
      // The removal's last fingerprint covers its files and git state.
      if (!(await isPristineModuleDownload(root, relative, extra, isPackageRoot))) found.push(resolve(absolute));
      return { dirs: [], lines: [] };
    }
    const children = await fsp
      .readdir(absolute, { withFileTypes: true })
      .catch((err: NodeJS.ErrnoException) => (err?.code === "ENOENT" || err?.code === "ENOTDIR" ? [] : null));
    if (!children) return null;
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const dirs: string[] = [];
    const lines: string[] = [];
    for (const child of children) {
      const path = `${relative}${child.name}`;
      if (child.isDirectory()) {
        dirs.push(`${path}/`);
        if (described) lines.push(`${path}/`);
        continue;
      }
      if (isSecretFile(child.name) && !inDependencyStore(relative)) secrets.push(path);
      if (described) {
        const stat = await fsp.lstat(join(root, path)).catch(() => null);
        lines.push(`${path}\0${stat?.size ?? -1}\0${stat?.mtimeMs ?? -1}`);
      }
    }
    return { dirs, lines };
  };
  const directories = entries.filter((entry) => entry.endsWith("/"));
  const ordered = [
    ...directories.filter((entry) => !isRegenerableIgnored(entry, extra, isPackageRoot)),
    ...directories.filter((entry) => isRegenerableIgnored(entry, extra, isPackageRoot)),
  ];
  for (const entry of ordered) {
    const described = Boolean(options.describe) && !isRegenerableIgnored(entry, extra, isPackageRoot);
    let level = [entry];
    while (level.length > 0 && !incomplete && found.length < MAX_LISTED_PATHS) {
      const next: string[] = [];
      for (let i = 0; i < level.length && !incomplete; i += NESTED_SCAN_CONCURRENCY) {
        const batch = level.slice(i, i + NESTED_SCAN_CONCURRENCY);
        if (batch.length > budget) {
          incomplete = entry;
          break;
        }
        budget -= batch.length;
        for (const result of await Promise.all(batch.map((dir) => visit(dir, described)))) {
          if (result === null) {
            incomplete = entry;
            continue;
          }
          next.push(...result.dirs);
          for (const line of result.lines) options.describe?.(line);
          describedFiles += result.lines.length;
        }
        if (describedFiles > DESCRIBE_MAX_FILES || secrets.length > SECRET_LIST_MAX) incomplete = entry;
      }
      level = next;
    }
    if (incomplete || found.length >= MAX_LISTED_PATHS) break;
  }
  return { found, secrets, incomplete };
}

function dateStamp(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// Create-only: an existing ref of that name is never moved. A second removal
// of the same id on the same day (one cut short left its ref) takes the next
// name above the newest one, so the newest name always holds the latest
// save; it is reused only when it already holds this commit. Null when no
// name could be written.
const RECOVERY_REF_SUFFIXES = 20;

export async function saveRecoveryRef(repoRoot: string, base: string, oid: string): Promise<string | null> {
  const nameFor = (n: number) => (n === 1 ? base : `${base}-${n}`);
  const names = Array.from({ length: RECOVERY_REF_SUFFIXES }, (_, i) => nameFor(i + 1));
  // One read for all names. A name also matches the refs below it, so only
  // exact names count.
  const listed = await readGitText(repoRoot, ["for-each-ref", "--format=%(objectname) %(refname)", ...names]);
  const oids = new Map(listed.split(/\r?\n/).map((line) => [line.slice(line.indexOf(" ") + 1), line.slice(0, line.indexOf(" "))]));
  const newest = names.reduce((last, name, i) => (oids.has(name) ? i + 1 : last), 0);
  const newestOid = oids.get(nameFor(newest));
  if (newest && newestOid === oid) return nameFor(newest);
  for (let n = newest + 1; n <= RECOVERY_REF_SUFFIXES; n += 1) {
    const ref = nameFor(n);
    try {
      await runGit(repoRoot, ["update-ref", ref, oid, ""]);
      return ref;
    } catch {
      if ((await revParse(repoRoot, ref)) === oid) return ref;
    }
  }
  return null;
}

// ── Gate and scope ─────────────────────────────────────────────────────────

export async function gateCaller(
  caller: WorktreeCaller,
  deps: AgentWorktreeDeps,
  options: { mutation: boolean },
): Promise<{ run?: RunState; preferences: AppPreferences } | WorktreeRefusal> {
  const preferences = await deps.loadPreferences();
  if (options.mutation && preferences.agentWorktreesEnabled === false) {
    return refusal("WORKTREE_DISABLED");
  }
  if (caller.role === "worker") {
    return refusal("WORKTREE_FORBIDDEN", undefined, { reason: `${caller.role} sessions cannot manage worktrees` });
  }
  if (!caller.runId) return { preferences };
  // A chat worker or talk chat inherits its run's SPARK_RUN_ID, so only a
  // manager roster may act for a run.
  if (caller.role !== "manager") {
    return refusal("WORKTREE_FORBIDDEN", undefined, { reason: "only the managing Cora chat may act for a run" });
  }
  const run = await deps.getRun(caller.runId);
  if (!run) return refusal("WORKTREE_FORBIDDEN", undefined, { reason: "the calling run was not found" });
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    return refusal("WORKTREE_FORBIDDEN", undefined, { reason: `the calling run is ${run.status}` });
  }
  return { run, preferences };
}

// The local folders workspace rows name, for a new worktree to keep clear of.
export function rowPaths(state: AppState | null | undefined): string[] {
  return (state?.workspaces ?? []).filter((workspace) => !workspace.remote && workspace.cwd).map((workspace) => workspace.cwd);
}

export interface WorktreeScope {
  state: AppState;
  callerWorkspace: Workspace;
  parentWorkspace: Workspace;
  // Canonical repository root; every comparison uses canonical paths.
  repoCwd: string;
  root: string;
  // The checkout whose HEAD base:"HEAD" means.
  headCwd: string;
  run?: RunState;
}

async function deepestWorkspaceContaining(state: AppState, cwd: string): Promise<Workspace | undefined> {
  const target = await realpathOrResolve(cwd);
  let best: { workspace: Workspace; length: number } | null = null;
  for (const workspace of state.workspaces) {
    if (!workspace.cwd || isRemotePath(workspace.cwd)) continue;
    const root = await realpathOrResolve(workspace.cwd);
    if (isAtOrUnder(target, root) && (!best || root.length > best.length)) {
      best = { workspace, length: root.length };
    }
  }
  return best?.workspace;
}

// The agent that made a worktree, by the pane or run it called from.
function madeBy(workspace: Workspace, caller: WorktreeCaller): boolean {
  return createdByCaller(workspace.copyBranch?.createdBy, caller);
}

function createdByCaller(creator: NonNullable<Workspace["copyBranch"]>["createdBy"], caller: WorktreeCaller): boolean {
  if (creator?.kind !== "agent") return false;
  return (
    (caller.paneId !== undefined && creator.paneId === caller.paneId) ||
    (caller.runId !== undefined && creator.runId === caller.runId)
  );
}

/**
 * `repoOf` (a workspace id) or `repoOfPath` (its folder) names a worktree
 * the caller made: its repository is the scope's, wherever the caller runs
 * now. A coordinator that made a worktree in another workspace
 * (terminal.create's worktree option, codara_worktree_create's workspace)
 * finds it again that way. A worktree someone else made leaves the scope as
 * it was.
 */
// A hint is a command an agent may paste: paths and branch names (git allows
// ';', spaces and quotes in both) go in single quotes.
function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

const NESTED_ROOTS_MAX = 10;
const NESTED_ROOTS_DEPTH = 2;

// Git repositories at most two folders below `folder` (a workspace that holds
// repositories instead of being one), at most ten, in name order. Hidden
// folders and dependency stores are skipped, and a repository's own insides
// are not searched.
export async function nestedGitRoots(folder: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (found.length >= NESTED_ROOTS_MAX) return;
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = join(dir, entry.name);
      if (await fsp.lstat(join(child, ".git")).then(() => true, () => false)) {
        found.push(child);
      } else if (depth < NESTED_ROOTS_DEPTH) {
        await walk(child, depth + 1);
      }
    }
  };
  await walk(folder, 1);
  return found;
}

export async function resolveWorktreeScope(
  caller: WorktreeCaller,
  deps: AgentWorktreeDeps,
  run?: RunState,
  options: { repoOf?: string; repoOfPath?: string } = {},
): Promise<WorktreeScope | WorktreeRefusal> {
  const state = await deps.loadState();
  let callerWorkspace: Workspace | undefined;
  if (caller.workspaceId) {
    callerWorkspace = state.workspaces.find((workspace) => workspace.id === caller.workspaceId);
    if (!callerWorkspace) return refusal("WORKTREE_NO_WORKSPACE");
  }
  if (!callerWorkspace && run) {
    callerWorkspace = state.workspaces.find((workspace) => workspace.id === run.workspaceId);
    const snapshotCwd = run.settingsSnapshot?.workspaceCwd;
    if (!callerWorkspace && typeof snapshotCwd === "string" && snapshotCwd) {
      const wanted = await realpathOrResolve(snapshotCwd);
      for (const workspace of state.workspaces) {
        if (workspace.cwd && (await realpathOrResolve(workspace.cwd)) === wanted) {
          callerWorkspace = workspace;
          break;
        }
      }
    }
  }
  if (!callerWorkspace && caller.paneId) {
    const workspaceId = await withTimeout(
      deps.paneWorkspaceId(caller.paneId).catch(() => null),
      PANE_LOOKUP_TIMEOUT_MS,
      null,
    );
    callerWorkspace = workspaceId
      ? state.workspaces.find((workspace) => workspace.id === workspaceId)
      : undefined;
    if (!callerWorkspace) {
      const cwd = deps.sessionCwd(caller.paneId);
      if (cwd && !isRemotePath(cwd)) callerWorkspace = await deepestWorkspaceContaining(state, cwd);
    }
  }
  if (!callerWorkspace) return refusal("WORKTREE_NO_WORKSPACE");
  if (callerWorkspace.remote || isRemotePath(callerWorkspace.cwd)) {
    return refusal("WORKTREE_REMOTE_UNSUPPORTED");
  }
  let made = options.repoOf ? state.workspaces.find((workspace) => workspace.id === options.repoOf) : undefined;
  if (!options.repoOf && options.repoOfPath && !isRemotePath(options.repoOfPath)) {
    const wanted = await realpathOrResolve(options.repoOfPath);
    for (const workspace of state.workspaces) {
      if (!workspace.copyBranch || !workspace.cwd || isRemotePath(workspace.cwd)) continue;
      if ((await realpathOrResolve(workspace.cwd)) === wanted) {
        made = workspace;
        break;
      }
    }
  }
  const removed = options.repoOf && !made ? removedRepos.get(options.repoOf) : undefined;
  const madeRepo =
    made?.copyBranch && !isRemotePath(made.copyBranch.repoCwd) && madeBy(made, caller)
      ? made.copyBranch.repoCwd
      : removed && createdByCaller(removed.createdBy, caller)
        ? removed.repoCwd
        : null;
  let folderRepo: string | null = null;
  if (caller.repoFolder) {
    if (
      isRemotePath(caller.repoFolder) ||
      !isAtOrUnder(await realpathOrResolve(caller.repoFolder), await realpathOrResolve(callerWorkspace.cwd))
    ) {
      return refusal("WORKTREE_FORBIDDEN", undefined, { reason: `the folder is not inside ${callerWorkspace.name}` });
    }
    folderRepo = caller.repoFolder;
    // A folder inside a managed worktree's own checkout means that worktree:
    // its repository is the recorded main checkout, which git's toplevel of
    // the folder (the worktree itself) is not.
    if (callerWorkspace.copyBranch) {
      const top = await fsp
        .realpath(caller.repoFolder)
        .then((real) => runGit(real, ["rev-parse", "--show-toplevel"]))
        .then((out) => out.stdout.trim())
        .catch(() => "");
      if (top && (await realpathOrResolve(top)) === (await realpathOrResolve(callerWorkspace.cwd))) folderRepo = null;
    }
  }
  const source = madeRepo ?? folderRepo ?? callerWorkspace.copyBranch?.repoCwd ?? callerWorkspace.cwd;
  let repoCwd: string;
  try {
    const sourceReal = await fsp.realpath(source);
    const top = (await runGit(sourceReal, ["rev-parse", "--show-toplevel"])).stdout.trim();
    if (!top) throw new Error("no toplevel");
    repoCwd = await fsp.realpath(top);
  } catch {
    const nested = await nestedGitRoots(source);
    if (!nested.length) return refusal("WORKTREE_NOT_A_REPO");
    return refusal("WORKTREE_NOT_A_REPO", `${WORKTREE_MESSAGES.WORKTREE_NOT_A_REPO}, but ${nested.length} folders inside it are`, {
      nestedRepositories: nested,
      hint: `pass workspace=${nested[0]} (or one of nestedRepositories)`,
      retryWith: { workspace: nested[0] },
    });
  }
  let parentWorkspace = callerWorkspace;
  for (const workspace of state.workspaces) {
    if (!workspace.cwd || isRemotePath(workspace.cwd) || workspace.copyBranch) continue;
    if ((await realpathOrResolve(workspace.cwd)) === repoCwd) {
      parentWorkspace = workspace;
      break;
    }
  }
  return {
    state,
    callerWorkspace,
    parentWorkspace,
    repoCwd,
    root: deps.worktreesRoot(repoCwd),
    headCwd: folderRepo ?? callerWorkspace.cwd,
    ...(run ? { run } : {}),
  };
}

async function managedWorkspaces(scope: WorktreeScope): Promise<Workspace[]> {
  const out: Workspace[] = [];
  for (const workspace of scope.state.workspaces) {
    const repo = workspace.copyBranch?.repoCwd;
    if (!repo || isRemotePath(repo) || isRemotePath(workspace.cwd)) continue;
    if ((await realpathOrResolve(repo)) === scope.repoCwd) out.push(workspace);
  }
  return out;
}

async function preferredRepoKey(scope: WorktreeScope): Promise<string> {
  return (await realpathOrResolve(scope.parentWorkspace.cwd)) === scope.repoCwd
    ? scope.parentWorkspace.cwd
    : scope.repoCwd;
}

// ── Create ─────────────────────────────────────────────────────────────────

export interface CreateWorktreeInput {
  branch?: string;
  base?: string;
  checkout?: boolean;
  purpose?: string;
  title?: string;
  fetch?: boolean;
  // Wait for the repository's setup before returning. Default: what
  // .codara/worktree.json says ("waitForSetup"), else false.
  waitForSetup?: boolean;
}

async function validateBranchName(
  repoCwd: string,
  branch: string,
): Promise<WorktreeRefusal | null> {
  const unusable = (why: string, code: WorktreeCode = "WORKTREE_INVALID_BRANCH") =>
    refusal(code, `'${cleanText(branch, MAX_BRANCH)}' is not a usable branch name: ${why}`, { branch });
  if (!branch || branch.length > MAX_BRANCH) return unusable(`it must be 1 to ${MAX_BRANCH} characters`);
  if (branch.startsWith("-") || branch.includes("@{") || /[\u0000-\u001f\u007f]/.test(branch)) {
    return unusable("it cannot start with '-' or contain '@{' or control characters");
  }
  if (branch === "HEAD" || branch === "main" || branch === "master") {
    return unusable("it names a primary branch", "WORKTREE_RESERVED_BRANCH");
  }
  try {
    const { stdout } = await runGit(repoCwd, ["check-ref-format", "--branch", branch]);
    if (stdout.trim() !== branch) return unusable("git normalizes it to a different name");
  } catch (err) {
    return unusable(cleanText(errorText(err), 200) || "git rejects it");
  }
  const defaultRef = await resolveDefaultBranch(repoCwd);
  const defaultShort = defaultRef.replace(/^[^/]+\//, "");
  if (branch === defaultShort || branch === defaultRef) {
    return unusable("it is the repository's default branch", "WORKTREE_RESERVED_BRANCH");
  }
  if (branch.startsWith("codara/pr/") || /^sandbox(-\d+)?$/.test(branch)) {
    return unusable("Codara uses that name for its own worktrees", "WORKTREE_RESERVED_BRANCH");
  }
  return null;
}

function defaultBranchName(input: CreateWorktreeInput, deps: AgentWorktreeDeps): string {
  const slug = slugify(input.purpose || input.title || "");
  const id = deps.randomId();
  return slug ? `agent/${slug}-${hexFrom(id, 4)}` : `agent/wt-${hexFrom(id, 6)}`;
}

function creatorFor(caller: WorktreeCaller, scope: WorktreeScope, purpose?: string): CopyBranchCreator {
  const client = cleanText(caller.client, COPY_BRANCH_CREATOR_LIMITS.client);
  // A caller acting in another workspace says where it came from; any other
  // caller was placed in the workspace it runs in.
  const from =
    caller.origin ??
    (caller.workspaceId ? null : { workspaceId: scope.callerWorkspace.id, workspaceName: scope.callerWorkspace.name });
  const fromId = from ? cleanText(from.workspaceId, COPY_BRANCH_CREATOR_LIMITS.fromWorkspaceId) : "";
  const fromName = from ? cleanText(from.workspaceName, COPY_BRANCH_CREATOR_LIMITS.fromWorkspaceName) : "";
  return {
    kind: "agent",
    ...(client ? { client } : {}),
    ...(caller.runId ? { runId: cleanText(caller.runId, COPY_BRANCH_CREATOR_LIMITS.runId) } : {}),
    ...(caller.paneId ? { paneId: cleanText(caller.paneId, COPY_BRANCH_CREATOR_LIMITS.paneId) } : {}),
    ...(caller.sessionKey ? { sessionKey: caller.sessionKey } : {}),
    ...(purpose ? { purpose } : {}),
    ...(fromId ? { fromWorkspaceId: fromId } : {}),
    ...(fromName ? { fromWorkspaceName: fromName } : {}),
  };
}

async function setupCommandFor(scope: WorktreeScope, deps: AgentWorktreeDeps): Promise<string | null> {
  try {
    const prefs = await deps.loadPreferences();
    const byRepo = prefs.copyBranchSetupCommandByRepo ?? {};
    const command = byRepo[scope.parentWorkspace.cwd] ?? byRepo[scope.repoCwd] ?? "";
    return command.trim() || null;
  } catch {
    return null;
  }
}

function createdResult(
  workspace: Workspace,
  scope: WorktreeScope,
  extra: {
    created: boolean;
    base?: string | null;
    baseRef?: string | null;
    baseCommit?: string | null;
    baseDrift?: { behind?: number; ahead?: number };
    fetch?: string;
    setupCommand: string | null;
    warnings: string[];
    setup?: Record<string, unknown> | null;
  },
): Record<string, unknown> {
  const copy = workspace.copyBranch!;
  const setupState = typeof extra.setup?.state === "string" ? extra.setup.state : null;
  const next = [
    "Work under `path` with absolute paths or `git -C <path>`; your own cwd does not change.",
    extra.setupCommand
      ? `Run setup with codara_terminal_create({cwd: path, command: setupCommand}).`
      : "",
    setupState === "awaiting-approval"
      ? "Setup is waiting for the user to approve the repository's setup command in Codara and has not run it: do not run it, or the setup file's terminal commands, yourself. Tell the user, then call codara_worktree_setup({workspaceId, wait: true})."
      : setupState === "failed" || setupState === "stopped"
        ? "Setup did not finish: read setup.error and setup.logTail and fix the cause before you build or test."
        : setupState && setupState !== "succeeded"
          ? "Codara is still setting it up: call codara_worktree_setup({workspaceId, wait: true}) before you build or test."
          : "",
    copy.createdBy?.sessionKey && copy.mode === "fork"
      ? copy.createdBy.checkoutId
        ? 'After merge use codara_worktree_cleanup({action:"mine", paths:[path]}) to keep the branch. Leave skipped worktrees in place.'
        : "Leave this checkout in place. Studio cannot verify it for automatic cleanup."
      : "After the branch is merged, call codara_worktree_remove({workspaceId}).",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    ok: true,
    created: extra.created,
    workspaceId: workspace.id,
    name: workspace.name,
    path: workspace.cwd,
    branch: copy.branch,
    mode: copy.mode ?? "fork",
    ...(extra.base ?? copy.baseBranch ? { base: extra.base ?? copy.baseBranch } : {}),
    ...(extra.baseRef ? { baseRef: extra.baseRef } : {}),
    ...(extra.baseCommit ? { baseCommit: extra.baseCommit } : {}),
    ...(extra.baseDrift?.behind ? { baseBehindRemote: extra.baseDrift.behind } : {}),
    ...(extra.baseDrift?.ahead ? { baseAheadOfRemote: extra.baseDrift.ahead } : {}),
    ...(extra.fetch ? { fetch: extra.fetch } : {}),
    repoCwd: scope.repoCwd,
    sourceWorkspaceId: scope.parentWorkspace.id,
    ...(typeof copy.fileCount === "number" ? { fileCount: copy.fileCount } : {}),
    setupCommand: extra.setupCommand,
    ...(extra.setup !== undefined ? { setup: extra.setup } : {}),
    ...(extra.warnings.length ? { warnings: extra.warnings } : {}),
    next,
  };
}

async function setupSummaryFor(
  runner: AgentWorktreeSetupRunner,
  worktreePath: string,
  logLines = SETUP_LOG_LINES_DEFAULT,
): Promise<Record<string, unknown> | null> {
  const status = await runner.get(worktreePath).catch(() => null);
  if (!status) return null;
  return runner.summary(status, await runner.tail(status.id, logLines).catch(() => ""));
}

// Starts the repository's setup in a worktree an agent just made: copies and
// links before this returns, the commands after it unless the setup file
// (or the caller) asks to wait. Null when nothing is configured.
async function runCreatedSetup(
  runner: AgentWorktreeSetupRunner,
  scope: WorktreeScope,
  workspace: Workspace,
  input: CreateWorktreeInput,
): Promise<Record<string, unknown> | null> {
  try {
    const started = await runner.start({
      sourceCwd: scope.repoCwd,
      worktreePath: workspace.cwd,
      trigger: "agent",
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      ...(workspace.copyBranch?.branch ? { branch: workspace.copyBranch.branch } : {}),
    });
    if (!started) return null;
    let status = (await runner.whenPrepared(started.id)) ?? started;
    const wait = typeof input.waitForSetup === "boolean" ? input.waitForSetup : status.waitForSetup;
    if (wait && !["succeeded", "failed", "stopped"].includes(status.state)) {
      status = (await runner.waitFor(started.id, SETUP_WAIT_ON_CREATE_MS)) ?? status;
    }
    const tail = status.state === "succeeded" ? "" : await runner.tail(status.id, SETUP_LOG_LINES_DEFAULT).catch(() => "");
    return runner.summary(status, tail);
  } catch (err) {
    return {
      state: "failed",
      error: `setup could not start: ${cleanText(errorText(err), 300)}`,
      hint: "Codara could not prepare this worktree. Copy the ignored files and run the setup yourself, or ask the user.",
    };
  }
}

export async function createAgentWorktree(
  caller: WorktreeCaller,
  input: CreateWorktreeInput,
  deps: AgentWorktreeDeps,
): Promise<Record<string, unknown> | WorktreeRefusal> {
  const result = await createAgentWorktreeInner(caller, input, deps);
  if (isRefusal(result)) {
    await deps
      .audit({
        action: "create",
        outcome: "refused",
        code: result.code,
        caller,
        repo: typeof result.repoCwd === "string" ? result.repoCwd : null,
        branch: typeof result.branch === "string" ? result.branch : input.branch ?? null,
      })
      .catch(() => undefined);
  }
  return result;
}

/**
 * terminal.create's worktree option. It never waits for the worktree's setup:
 * the MCP server gives the call room for the approval card, the worktree, the
 * terminal and a rollback (TERMINAL_WORKTREE_TIMEOUT_MS), not for a setup of
 * up to 5 minutes, and a command started after the caller gave up would run
 * unattended. A branch whose worktree another agent made is refused, so a
 * terminal never opens in someone else's checkout.
 */
export async function createTerminalWorktree(
  caller: WorktreeCaller,
  input: Pick<CreateWorktreeInput, "branch" | "base" | "purpose">,
  deps: AgentWorktreeDeps,
): Promise<Record<string, unknown> | WorktreeRefusal> {
  const made = await createAgentWorktree(caller, { ...input, waitForSetup: false }, deps);
  if (isRefusal(made) || made.created !== false) return made;
  const existing = (await deps.loadState()).workspaces.find((workspace) => workspace.id === made.workspaceId);
  if (existing && madeBy(existing, caller)) return made;
  const refused = refusal("WORKTREE_NOT_YOURS", `another agent's worktree is on ${String(made.branch)}; pick another branch`, {
    workspaceId: made.workspaceId,
    branch: made.branch,
  });
  await deps
    .audit({
      action: "create",
      outcome: "refused",
      code: refused.code,
      caller,
      repo: existing?.copyBranch?.repoCwd ?? null,
      workspaceId: typeof made.workspaceId === "string" ? made.workspaceId : undefined,
      branch: typeof made.branch === "string" ? made.branch : null,
    })
    .catch(() => undefined);
  return refused;
}

/**
 * Takes back the worktree createTerminalWorktree made when its terminal did
 * not open, through the same guarded removal as codara_worktree_remove. One
 * that existed before the call stays. Its setup is stopped first: it rarely
 * has finished (the call does not wait for it) and its commands would fail
 * the removal's process scan. Its card leaves the tray only with the
 * worktree, so a worktree that stays keeps a way to rerun its setup.
 */
export async function rollBackTerminalWorktree(
  caller: WorktreeCaller,
  made: Record<string, unknown>,
  deps: AgentWorktreeDeps,
): Promise<TerminalRollback> {
  if (made.created !== true || typeof made.workspaceId !== "string") {
    return { removed: false, reason: "it was there before this call" };
  }
  const setupPath = typeof made.path === "string" ? made.path : null;
  const setup = deps.worktreeSetup && setupPath ? await deps.worktreeSetup.get(setupPath).catch(() => null) : null;
  if (deps.worktreeSetup?.stop && setupPath) {
    const stopped = await deps.worktreeSetup.stop(setupPath, ROLLBACK_SETUP_STOP_MS).catch(() => false);
    // Every removal waits for the setup again (up to 30 s) and fails while it
    // runs, so trying would only hold the call past its budget.
    if (!stopped) {
      return { removed: false, setupRunning: true, reason: `its setup did not stop within ${ROLLBACK_SETUP_STOP_MS / 1000} s` };
    }
  }
  const removed = await removeAgentWorktree(caller, { workspaceId: made.workspaceId, deleteBranch: true }, deps).catch(
    (err: unknown) => refusal("WORKTREE_GIT_FAILED", cleanText(errorText(err), 300)),
  );
  if (isRefusal(removed)) return { removed: false, reason: `${removed.code}: ${removed.error}` };
  if (removed.removed === true && deps.worktreeSetup?.dismiss && setup) {
    await deps.worktreeSetup.dismiss(setup.id).catch(() => undefined);
  }
  return { removed: removed.removed === true };
}

export interface TerminalRollback {
  removed: boolean;
  reason?: string;
  /** Left in place because its setup was still running after the stop wait. */
  setupRunning?: boolean;
}

/** What terminal.create's error says about the worktree it made. */
export function terminalRollbackMessage(made: Record<string, unknown>, rollback: TerminalRollback): string {
  if (rollback.removed) return "the worktree made for it was removed";
  const workspaceId = String(made.workspaceId);
  const which = `${String(made.branch)} at ${String(made.path)} (workspaceId ${workspaceId})`;
  const remove = `codara_worktree_remove({ workspaceId: "${workspaceId}" })`;
  if (rollback.setupRunning) {
    return (
      `the worktree made for it, ${which}, was left in place because its setup was still running after ` +
      `${ROLLBACK_SETUP_STOP_MS / 1000} s: remove it with ${remove} once its setup has ended ` +
      `(codara_worktree_setup({ workspaceId: "${workspaceId}" }) shows its state)`
    );
  }
  return `the worktree made for it, ${which}, stays (${rollback.reason ?? "not removed"}): remove it with ${remove}`;
}

/**
 * The branches whose commits count as the repository's own: its default
 * branch and the branch checked out in its main checkout (which Codara
 * already trusts), unless that is a pull-request branch.
 */
async function ownBranchNames(repoCwd: string): Promise<Set<string>> {
  const names = new Set<string>();
  const remoteHead = await readGitText(repoCwd, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const defaultName = remoteHead.trim().replace(/^refs\/remotes\/origin\//, "");
  if (defaultName && defaultName !== remoteHead.trim()) names.add(defaultName);
  else {
    for (const candidate of ["main", "master"]) {
      if (await refExists(repoCwd, `refs/heads/${candidate}`)) {
        names.add(candidate);
        break;
      }
    }
  }
  const head = (await readGitText(repoCwd, ["symbolic-ref", "-q", "HEAD"])).trim();
  if (head.startsWith("refs/heads/") && !isPullRequestRef(head)) names.add(head.slice("refs/heads/".length));
  return names;
}

/**
 * True when a new worktree starts from pull-request code, which Codara never
 * trusts for Claude Code: it is made from a pull-request workspace, its base
 * or branch is a pull-request ref (`codara/pr/...`, `refs/codara/pr-import/...`),
 * or its starting commit is not on the repository's own branches (the
 * default branch, the main checkout's branch, and their remote-tracking
 * copies) while a pull-request ref, or a worktree branch already holding
 * pull-request code (`known`), has it. A commit on no ref at all, or one that
 * cannot be checked, counts as pull-request code too. A new branch name or
 * tag therefore does not make a pull request's commits trusted. This catches
 * mistakes and laundering through refs; it cannot stop an agent with a shell
 * from writing a pull request's files into a trusted folder. `ignoreRefs`
 * leaves out the branch just made for this worktree.
 */
export async function startsFromPullRequestCode(input: {
  repoCwd: string;
  workspaces: readonly Workspace[];
  names: readonly (string | null | undefined)[];
  commit?: string | null;
  ignoreRefs?: readonly string[];
  known?: readonly Workspace[];
}): Promise<boolean> {
  if (input.workspaces.some(holdsPullRequestCode)) return true;
  if (input.names.some(isPullRequestRef)) return true;
  if (input.commit === undefined) return false;
  if (!input.commit) return true;
  const ignored = new Set(input.ignoreRefs ?? []);
  const pullRequestBranches = new Set<string>();
  for (const workspace of input.known ?? []) {
    if (workspace.copyBranch && holdsPullRequestCode(workspace)) {
      pullRequestBranches.add(`refs/heads/${workspace.copyBranch.branch}`);
    }
  }
  const refs = (
    await readGitText(input.repoCwd, [
      "for-each-ref",
      "--contains",
      input.commit,
      "--format=%(refname)",
      "refs/heads",
      "refs/remotes",
      "refs/tags",
      "refs/codara/pr-import",
    ])
  )
    .split(/\r?\n/)
    .map((ref) => ref.trim())
    .filter((ref) => ref && !ignored.has(ref) && !ref.endsWith("/HEAD"));
  const own = await ownBranchNames(input.repoCwd);
  const onOwnBranch = refs.some((ref) => {
    if (isPullRequestRef(ref) || pullRequestBranches.has(ref)) return false;
    const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref)?.[1];
    return name !== undefined && own.has(name);
  });
  if (onOwnBranch) return false;
  if (refs.some((ref) => isPullRequestRef(ref) || pullRequestBranches.has(ref))) return true;
  return refs.length === 0;
}

async function createAgentWorktreeInner(
  caller: WorktreeCaller,
  input: CreateWorktreeInput,
  deps: AgentWorktreeDeps,
): Promise<Record<string, unknown> | WorktreeRefusal> {
  const gate = await gateCaller(caller, deps, { mutation: true });
  if (isRefusal(gate)) return gate;
  const scope = await resolveWorktreeScope(caller, deps, gate.run);
  if (isRefusal(scope)) return scope;
  const { repoCwd } = scope;

  const purpose = input.purpose ? cleanText(input.purpose, MAX_PURPOSE) : "";
  const title = input.title ? cleanText(input.title, MAX_TITLE) : "";
  const checkout = input.checkout === true;
  const explicitBranch = typeof input.branch === "string" && input.branch.trim() !== "";
  const branch = explicitBranch ? input.branch!.trim() : defaultBranchName({ ...input, purpose, title }, deps);
  const invalid = await validateBranchName(repoCwd, branch);
  if (invalid) return { ...invalid, repoCwd };
  if (checkout && !explicitBranch) {
    return refusal("WORKTREE_INVALID_BRANCH", "checkout:true needs the existing branch name in `branch`", { repoCwd });
  }

  const warnings: string[] = [];
  let baseName: string | null = null;
  let baseCommit: string | null = null;
  // Whether the base was refreshed from its remote first: "ok", "skipped"
  // (a base that tracks no remote branch, HEAD, or fetch:false) or "failed: <reason>", in
  // which case the base is the last fetched state of the remote branch.
  let fetchStatus = "skipped";
  // The ref the worktree forked from: the base itself, or the remote branch
  // a local base tracks, with what the local branch lacks or adds.
  let baseRef: string | null = null;
  const baseDrift: { behind?: number; ahead?: number } = {};
  if (!checkout) {
    const requested = typeof input.base === "string" ? input.base.trim() : "";
    if (requested.length > MAX_BASE) {
      return refusal("WORKTREE_BASE_NOT_FOUND", `base '${cleanText(requested, 60)}...' is too long`, { repoCwd });
    }
    if (requested === "HEAD") {
      baseName = "HEAD";
      baseCommit = await revParse(scope.headCwd, "HEAD^{commit}");
    } else {
      baseName = requested || (await resolveDefaultBranch(repoCwd));
      baseCommit = await revParse(repoCwd, `${baseName}^{commit}`);
    }
    if (!baseCommit) {
      const fallback = requested ? await resolveMergeDefaultBranch(repoCwd) : null;
      return refusal("WORKTREE_BASE_NOT_FOUND", `base '${cleanText(baseName, MAX_BASE)}' does not resolve to a commit`, {
        repoCwd,
        ...(fallback ? { retryWith: { base: fallback } } : {}),
      });
    }
    baseRef = baseName;
  }

  let outcome: Record<string, unknown> | WorktreeRefusal;
  let createdWorkspace: Workspace | null = null;
  try {
    outcome = await withRepoLock(repoCwd, async () => {
      const state = await deps.loadState();
      // Without the rows a folder one still names could be handed out.
      if (isUnreadableState(state)) {
        return refusal("WORKTREE_STATE_FAILED", "Codara could not read its workspaces, so no worktree was made");
      }
      const current: WorktreeScope = { ...scope, state };
      const registrations = await listWorktreeRegistrations(repoCwd).catch(() => [] as WorktreeRegistration[]);
      const registered = new Set<string>();
      for (const entry of registrations) registered.add(await realpathOrResolve(entry.path));
      const managed = await managedWorkspaces(current);
      for (const workspace of managed) {
        if (workspace.copyBranch?.branch !== branch) continue;
        if (!registered.has(await realpathOrResolve(workspace.cwd))) continue;
        return createdResult(workspace, current, {
          created: false,
          setupCommand: deps.worktreeSetup ? null : await setupCommandFor(current, deps),
          warnings: [],
          ...(deps.worktreeSetup ? { setup: await setupSummaryFor(deps.worktreeSetup, workspace.cwd) } : {}),
        });
      }
      const usedAt = await branchWorktreePath(repoCwd, branch);
      if (usedAt) {
        return refusal("WORKTREE_BRANCH_BUSY", `branch '${branch}' is checked out at ${usedAt}`, {
          branch,
          path: usedAt,
          repoCwd,
        });
      }
      const localExists = await refExists(repoCwd, `refs/heads/${branch}`);
      if (localExists && !checkout) {
        return refusal("WORKTREE_BRANCH_EXISTS", `branch '${branch}' already exists`, {
          branch,
          repoCwd,
          retryWith: { checkout: true },
        });
      }
      const agentCount = managed.filter((workspace) => workspace.copyBranch?.createdBy?.kind === "agent");
      const limit = (await deps.loadPreferences()).agentWorktreeLimit ?? DEFAULT_AGENT_WORKTREE_LIMIT;
      if (limit > 0 && agentCount.length >= limit) {
        const oldest = agentCount
          .slice()
          .sort((a, b) => (a.copyBranch!.createdAt < b.copyBranch!.createdAt ? -1 : 1))
          .slice(0, 5)
          .map((workspace) => ({
            workspaceId: workspace.id,
            branch: workspace.copyBranch!.branch,
            createdAt: workspace.copyBranch!.createdAt,
          }));
        return refusal("WORKTREE_LIMIT", `this repository has ${agentCount.length} agent worktrees (limit ${limit})`, {
          limit, oldest, repoCwd,
        });
      }

      let created: GitCopyWorktreeResult;
      if (checkout) {
        const remoteOnly = !localExists && (await refExists(repoCwd, `refs/remotes/origin/${branch}`));
        if (!localExists && !remoteOnly) {
          return refusal("WORKTREE_BRANCH_NOT_FOUND", `branch '${branch}' does not exist locally or on origin`, {
            branch,
            repoCwd,
          });
        }
        created = await createCheckoutWorktree({
          repoCwd,
          worktreesRoot: scope.root,
          branch: remoteOnly ? `origin/${branch}` : branch,
          isRemote: remoteOnly,
          takenPaths: rowPaths(state),
        });
      } else {
        const fullName = baseName && baseName !== "HEAD" ? await baseRefName(repoCwd, baseName) : "";
        // Only a base spelled as the branch: "@" or "@{-1}" name a commit
        // through HEAD, which stays as it is like base "HEAD".
        const localBranchBase =
          fullName.startsWith("refs/heads/") && [baseName, `refs/${baseName}`, `refs/heads/${baseName}`].includes(fullName);
        // A remote-tracking ref however spelled ("remotes/origin/main"); a
        // local branch named like a remote one ("origin/x") is no remote base.
        const trackingBase = fullName.startsWith("refs/remotes/");
        const remoteBase = trackingBase
          ? await splitRemoteRef(repoCwd, fullName.slice("refs/remotes/".length))
          : baseName && baseName !== "HEAD" && !localBranchBase
            ? await splitRemoteRef(repoCwd, baseName)
            : null;
        if (remoteBase && trackingBase) baseRef = `${remoteBase.remote}/${remoteBase.branch}`;
        if (remoteBase && input.fetch !== false) {
          const failure = await fetchRemoteBranch(repoCwd, remoteBase.remote, remoteBase.branch);
          fetchStatus = failure ? `failed: ${failure}` : "ok";
          if (failure) warnings.push(`fetch failed: ${failure}; forked from the last fetched ${baseName}`);
          baseCommit = (await revParse(repoCwd, `${trackingBase ? fullName : baseName}^{commit}`)) ?? baseCommit;
        }
        // A local branch that tracks a remote one ("main") is often behind
        // it: the main checkout is not pulled for the agent. Fork from the
        // remote branch, freshly fetched or else as last fetched; fetch:false
        // keeps the local branch as it is.
        const tracked = localBranchBase && input.fetch !== false ? await trackedRemoteBase(repoCwd, fullName) : null;
        if (tracked) {
          const failure = await fetchRemoteBranch(repoCwd, tracked.remote, tracked.branch);
          fetchStatus = failure ? `failed: ${failure}` : "ok";
          // Deleted on the remote but not pruned here: its tracking ref is
          // stale, and the local branch is all that is left of it.
          const gone = failure !== null && /couldn't find remote ref/i.test(failure);
          const remoteCommit = gone ? null : await revParse(repoCwd, `${tracked.trackingRef}^{commit}`);
          const shortName = tracked.trackingRef.replace(/^refs\/(?:remotes\/|heads\/)?/, "");
          // The short name, unless it resolves to another ref (a local branch
          // "origin/x" next to the tracking ref): the review diff and the
          // merge check read the recorded base by this name.
          const remoteName = (await baseRefName(repoCwd, shortName)) === tracked.trackingRef ? shortName : tracked.trackingRef;
          if (gone) {
            warnings.push(
              `${tracked.remote} no longer has the branch ${tracked.branch} that ${baseName} tracks, so forked from the local ${baseName}`,
            );
          } else if (remoteCommit) {
            const drift = await aheadBehind(repoCwd, baseCommit!, remoteCommit);
            if (failure) warnings.push(`fetch failed: ${failure}; forked from the last fetched ${remoteName}`);
            if (drift?.behind) baseDrift.behind = drift.behind;
            if (drift?.ahead) {
              baseDrift.ahead = drift.ahead;
              const commits = drift.ahead === 1 ? "1 commit" : `${drift.ahead} commits`;
              warnings.push(
                `the local ${baseName} has ${commits} ${remoteName} does not have; forked from ${remoteName} without them (pass fetch: false to fork from the local ${baseName})`,
              );
            }
            baseCommit = remoteCommit;
            baseRef = remoteName;
          } else {
            warnings.push(
              `${failure ? `fetch failed: ${failure}; ` : ""}${remoteName} does not exist here, so forked from the local ${baseName}, which may be behind`,
            );
          }
        }
        created = await createCopyWorktree({
          repoCwd,
          worktreesRoot: scope.root,
          baseBranch: baseName!,
          startPoint: baseCommit!,
          newBranch: branch,
          takenPaths: rowPaths(state),
        });
      }
      if (!created.ok) {
        return refusal("WORKTREE_GIT_FAILED", created.error, { branch, repoCwd });
      }

      const repoKey = await preferredRepoKey(current);
      const pullRequestCode = await startsFromPullRequestCode({
        repoCwd,
        workspaces: [scope.callerWorkspace, scope.parentWorkspace],
        known: current.state.workspaces,
        names: [baseName, checkout ? branch : null],
        ...(checkout
          ? { commit: await revParse(created.path, "HEAD^{commit}") }
          : { commit: baseCommit, ignoreRefs: [`refs/heads/${created.branch}`] }),
      });
      const createdBy = creatorFor(caller, scope, purpose || undefined);
      if (caller.sessionKey && !checkout && !pullRequestCode) {
        createdBy.checkoutId = await import("./worktree-cleanup/ownership")
          .then(({ checkoutIdentity }) => checkoutIdentity(created.path))
          .catch(() => undefined);
        if (!createdBy.checkoutId) warnings.push("Studio could not identify this checkout for automatic cleanup.");
      }
      const workspace: Workspace = {
        id: `ws-agent-${deps.randomId()}`,
        name: title || created.branch,
        cwd: created.path,
        color: scope.parentWorkspace.color,
        workers: [],
        ...(scope.parentWorkspace.groupId ? { groupId: scope.parentWorkspace.groupId } : {}),
        copyBranch: {
          repoCwd: repoKey,
          branch: created.branch,
          // The ref it forked from, so its review diff and merge check
          // compare against origin/main and not a local main left behind.
          ...(checkout ? {} : { baseBranch: baseRef ?? baseName! }),
          city: created.city,
          mode: created.mode,
          createdAt: deps.now().toISOString(),
          fileCount: created.fileCount,
          createdBy,
          ...(pullRequestCode ? { pullRequestCode: true as const } : {}),
        },
      };
      let next: AppState;
      try {
        next = await deps.updateState((latest) =>
          insertCopyWorkspace(latest, scope.parentWorkspace.id, workspace),
        );
      } catch (err) {
        const rolledBack = await rollbackCreatedWorktree(repoCwd, created, {
          removeCopyWorktree: (args) => removeCopyWorktree(args),
          forceDeleteBranch: (cwd, name): Promise<GitOpResult> => deleteBranch(cwd, name, { force: true }),
        });
        return refusal(
          "WORKTREE_STATE_FAILED",
          rolledBack
            ? `${WORKTREE_MESSAGES.WORKTREE_STATE_FAILED}: ${cleanText(errorText(err), 300)}`
            : `could not add the worktree to Codara and could not fully remove ${created.path}`,
          { rolledBack, branch, repoCwd },
        );
      }
      deps.publishState(next);
      deps.invalidateGitCache(repoCwd);
      if (!pullRequestCode) void deps.pretrustClaude?.(workspace.cwd, next.workspaces).catch(() => undefined);
      createdWorkspace = workspace;
      return createdResult(workspace, current, {
        created: true,
        base: baseName,
        baseRef,
        baseCommit,
        baseDrift,
        fetch: fetchStatus,
        // With worktree setup the user's command runs there, with the
        // repository's own; the agent must not run it a second time.
        setupCommand: deps.worktreeSetup ? null : await setupCommandFor(current, deps),
        warnings,
      });
    });
  } catch (err) {
    if (err instanceof RepoLockTimeoutError) return refusal("WORKTREE_REPO_BUSY", undefined, { repoCwd });
    throw err;
  }
  const made = createdWorkspace as Workspace | null;
  // The rail toast and the audit entry come first: the worktree exists now,
  // while its setup below may hold this call for minutes.
  if (made) {
    deps.sendAgentEvent({
      kind: "created",
      workspaceId: made.id,
      name: made.name,
      branch: made.copyBranch!.branch,
      client: caller.client,
    });
    await deps
      .audit({
        action: "create",
        outcome: "created",
        caller,
        repo: repoCwd,
        workspaceId: made.id,
        path: made.cwd,
        branch: made.copyBranch!.branch,
        tip: baseCommit,
      })
      .catch(() => undefined);
  }
  if (made && deps.worktreeSetup && !isRefusal(outcome)) {
    const setup = await runCreatedSetup(deps.worktreeSetup, scope, made, input);
    outcome = createdResult(made, scope, {
      created: true,
      base: baseName,
      baseRef,
      baseCommit,
      baseDrift,
      fetch: fetchStatus,
      setupCommand: null,
      warnings,
      setup,
    });
  }
  return outcome;
}

// ── Verification shared by list, dry run and remove ────────────────────────

interface VerifyContext {
  scope: WorktreeScope;
  caller: WorktreeCaller;
  deps: AgentWorktreeDeps;
  preferences: AppPreferences;
  registrations: WorktreeRegistration[];
  runs: Promise<RunState[] | null>;
  rendererTerminals: Promise<RendererTerminal[] | null>;
  fetchedTargets: Map<string, Promise<string | null>>;
  // Where each remote target is now, read from the remote (targetNow).
  remoteCommits: Map<string, Promise<RemoteCommit | null>>;
  // Prefetched merged pull requests for a whole list, or the error gh gave.
  mergedPullRequests?: { list: GitHubMergedPullRequest[] } | { error: string };
}

interface VerifyOptions {
  mine?: boolean;
  checkMerge: boolean;
  fetch: boolean;
  scanProcesses: boolean;
  target?: string;
  discardIgnoredFiles?: boolean;
  // Locked re-check: reuse the target commit and pull-request proof found
  // outside the lock instead of fetching or asking GitHub again.
  pinned?: { targetCommit: string; pullRequestTip?: string; givenUp?: NonNullable<RemovalVerdict["givenUp"]> };
}

/** How long the tab of the agent that made a worktree must be quiet before it stops holding finished work. */
export const MAKER_IDLE_MS = 30 * 60_000;

// Moves of a branch that commit nothing, by their words in its reflog.
const FOLLOWS_BASE = /: Fast-forward$|^reset: |^[Bb]ranch: |^rebase\b.*(?:\(finish\)|finished)/;

/**
 * Whether the worktree's own work is in its base: merged by a pull request
 * or by content, or merged as an ancestor with a commit of its own. A
 * worktree with no commit of its own yet reads as merged too, but its agent
 * has not started, so its open tab still holds it. Its own commit is a head
 * past the commit its branch was created at (the branch's reflog), reached
 * by more than following the base; a new branch in a used folder starts at
 * work already merged, however that was proved. Without
 * a reflog, a head committed in a later second than the worktree was made.
 */
export async function finishedWork(
  repoRoot: string,
  merge: { state: string; proof?: string; pullRequest?: { headRefName?: string } },
  head: string | null,
  branch: string | null,
  workspaces: readonly Workspace[],
): Promise<boolean> {
  if (merge.state !== "merged") return false;
  // Its own pull request says whose work it is, also after a move to a better name.
  if (branch && merge.proof === "pull-request" && merge.pullRequest?.headRefName === branch) return true;
  const reused = branch !== null && workspaces.length > 0 && workspaces.every((workspace) => workspace.copyBranch?.branch !== branch);
  if (merge.proof !== "ancestor" && !reused) return true;
  if (!head) return false;
  if (branch) {
    const log = await readGitText(repoRoot, ["reflog", "show", "--format=%H %gs", `refs/heads/${branch}`, "--"]);
    const moves = log.split("\n").map((line) => /^([0-9a-f]{40,64})(?: (.*))?$/i.exec(line)).filter((move) => move !== null);
    const start = moves.pop()?.[1];
    if (start) return start.toLowerCase() !== head.toLowerCase() && moves.some((move) => !FOLLOWS_BASE.test(move[2] ?? ""));
  }
  if (merge.proof !== "ancestor") return true;
  const made = workspaces.map((workspace) => Date.parse(workspace.copyBranch?.createdAt ?? "")).filter(Number.isFinite);
  if (!made.length) return false;
  const seconds = Number(await readGitText(repoRoot, ["log", "-1", "--format=%ct", head]));
  // Commit times are whole seconds: only a later second counts, so a base
  // commit made just before the worktree is never taken for its own.
  return Number.isFinite(seconds) && seconds > 0 && seconds * 1000 > Math.min(...made);
}

export interface RemovalVerdict {
  workspace: Workspace;
  path: string;
  branch: string;
  head: string | null;
  tip: string | null;
  target: string | null;
  targetCommit: string | null;
  proof?: MergeProof;
  pullRequest?: { number: number; url: string; headRefName?: string };
  mergeStatus: "merged" | "unmerged" | "unknown" | "unchecked";
  // Not merged, but given up by the agent that made it and asks to remove
  // it: its pull request was closed without merging, none is open, and the
  // remote branch holds the exact tip, so every commit lives on there (and
  // in the recovery ref). Its branch is never deleted.
  givenUp?: { pullRequest: { number: number; url: string }; remoteBranch: string; remoteCommit: string; tip: string };
  blockers: WorktreeCode[];
  details: Record<string, unknown>;
  warnings: string[];
  alreadyRemoved: boolean;
  // The worktree has another branch checked out than the recorded one: the
  // tip judged is that branch's, and the recorded branch's own tip is merged
  // or not.
  switched?: { branch: string; recordedTip: string | null; recordedMerged: boolean };
  dirty: { tracked: number; untracked: number; ignoredBlocking: string[]; inProgress: string | null };
  // Every kept ignored entry, copied to the archive before the removal.
  archive: string[];
  running: { paneIds: string[]; runIds: string[]; processes: number };
}

function parseStatusZ(output: string): { tracked: string[]; untracked: string[] } {
  const tracked: string[] = [];
  const untracked: string[] = [];
  const fields = output.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const path = field.slice(3);
    if (code === "??") untracked.push(path);
    else if (code !== "!!") tracked.push(path);
    // A rename or copy carries its source path in the next field.
    if (code[0] === "R" || code[0] === "C") i += 1;
  }
  return { tracked, untracked };
}

function isRunActive(run: RunState): boolean {
  return !TERMINAL_RUN_STATUSES.has(run.status);
}

async function runsUsing(
  ctx: VerifyContext,
  workspace: Workspace,
  realPath: string,
): Promise<string[]> {
  const runs = (await ctx.runs) ?? [];
  const ids: string[] = [];
  for (const run of runs) {
    if (!isRunActive(run)) continue;
    const snapshotCwd = run.settingsSnapshot?.workspaceCwd;
    const inside =
      run.workspaceId === workspace.id ||
      (typeof snapshotCwd === "string" && isAtOrUnder(await realpathOrResolve(snapshotCwd), realPath)) ||
      (run.workerAttempts ?? []).some(
        (attempt) =>
          typeof attempt.sandboxBaseRepo === "string" &&
          isAtOrUnder(resolve(attempt.sandboxBaseRepo), realPath),
      );
    if (inside) ids.push(run.id);
  }
  return ids;
}

async function panesUsing(
  ctx: VerifyContext,
  workspace: Workspace,
  path: string,
  realPath: string,
): Promise<string[]> {
  const ids = new Set<string>([
    ...ctx.deps.sessionsUnderCwd(path),
    ...(realPath !== path ? ctx.deps.sessionsUnderCwd(realPath) : []),
  ]);
  const terminals = await ctx.rendererTerminals;
  for (const terminal of terminals ?? []) {
    if (terminal.workspaceId === workspace.id) ids.add(terminal.paneId);
    else if (terminal.cwd && !isRemotePath(terminal.cwd)) {
      const cwd = isAbsolute(terminal.cwd) ? terminal.cwd : resolve(terminal.cwd);
      if (isAtOrUnder(cwd, path) || isAtOrUnder(await realpathOrResolve(cwd), realPath)) ids.add(terminal.paneId);
    }
  }
  return [...ids].sort();
}

async function resolveTarget(
  ctx: VerifyContext,
  name: string,
): Promise<{ name: string; commit: string | null }> {
  const repo = ctx.scope.repoCwd;
  let display = name.trim();
  if (!display.includes("/") && (await refExists(repo, `refs/remotes/origin/${display}`))) {
    display = `origin/${display}`;
  }
  return { name: display, commit: await revParse(repo, `${display}^{commit}`) };
}

async function refIsPresent(cwd: string, ref: string): Promise<boolean> {
  try {
    await runGit(cwd, ["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

// A caller-named merge target must be a branch, local or remote-tracking,
// other than the worktree's own or its copy pushed under another name. A
// commit id, a revision expression or the branch itself would make the
// ancestor proof hold for any tip, and removal would then delete unmerged
// work.
async function resolveExplicitTarget(
  ctx: VerifyContext,
  raw: string,
  ownBranch: string,
  recordedBase: string | null | undefined,
): Promise<{ name: string; ref: string | null; commit: string | null; problem?: string }> {
  const repo = ctx.scope.repoCwd;
  const name = raw.trim();
  let resolved: { name: string; ref: string; branch: string } | null = null;
  if (await refIsPresent(repo, `refs/remotes/origin/${name}`)) {
    resolved = { name: `origin/${name}`, ref: `refs/remotes/origin/${name}`, branch: name };
  } else {
    const remote = await splitRemoteRef(repo, name);
    if (remote && (await refIsPresent(repo, `refs/remotes/${name}`))) {
      resolved = { name, ref: `refs/remotes/${name}`, branch: remote.branch };
    } else if (await refIsPresent(repo, `refs/heads/${name}`)) {
      resolved = { name, ref: `refs/heads/${name}`, branch: name };
    }
  }
  if (!resolved) {
    return { name, ref: null, commit: null, problem: "it is not a local or remote-tracking branch" };
  }
  const problem = await ownBranchProblem(repo, resolved.branch, ownBranch, recordedBase);
  if (problem) return { name: resolved.name, ref: null, commit: null, problem };
  return { name: resolved.name, ref: resolved.ref, commit: await revParse(repo, `${resolved.ref}^{commit}`) };
}

async function fetchTargetOnce(ctx: VerifyContext, target: string): Promise<string | null> {
  const known = ctx.fetchedTargets.get(target);
  if (known) return known;
  const pending = (async () => {
    const remote = await splitRemoteRef(ctx.scope.repoCwd, target);
    if (!remote) return null;
    return fetchRemoteBranch(ctx.scope.repoCwd, remote.remote, remote.branch);
  })();
  ctx.fetchedTargets.set(target, pending);
  return pending;
}

// True only when the remote answers and does not have the branch; an
// unreachable remote says nothing.
async function remoteBranchGone(ctx: VerifyContext, target: string): Promise<boolean> {
  const remote = await splitRemoteRef(ctx.scope.repoCwd, target);
  if (!remote) return false;
  try {
    const { stdout } = await runGit(
      ctx.scope.repoCwd,
      ["ls-remote", "--heads", "--end-of-options", remote.remote, `refs/heads/${remote.branch}`],
      { timeout: FETCH_TIMEOUT_MS },
    );
    return !stdout.split(/\r?\n/).some((line) => line.endsWith(`\trefs/heads/${remote.branch}`));
  } catch {
    return false;
  }
}

// The branch name the worktree's branch tracks on origin, when it is not its
// own name (pushed as feat/y). Read from config, so it outlives the remote
// branch: GitHub deleting it once merged leaves it "gone", still named.
async function originUpstream(repo: string, branch: string): Promise<string | null> {
  const remote = await readGitText(repo, ["config", "--get", `branch.${branch}.remote`]).catch(() => "");
  const merge = await readGitText(repo, ["config", "--get", `branch.${branch}.merge`]).catch(() => "");
  if (remote !== "origin" || !merge.startsWith("refs/heads/")) return null;
  const name = merge.slice("refs/heads/".length);
  return name && name !== branch ? name : null;
}

// Why a branch, named by its name on the remote or locally, cannot be the
// merge target: it is the worktree's own, or its copy pushed under another
// name (its upstream), unless the recorded base or the default branch is
// that very branch on origin. A remote prefix is dropped only when it names
// a configured remote: a local feature/base is not origin's base.
async function ownBranchProblem(
  repo: string,
  candidate: string,
  ownBranch: string,
  recordedBase: string | null | undefined,
): Promise<string | null> {
  if (candidate === ownBranch) return "it is the worktree's own branch";
  const upstream = await originUpstream(repo, ownBranch);
  if (!upstream || candidate !== upstream) return null;
  for (const name of [recordedBase, await resolveMergeDefaultBranch(repo)]) {
    if (!name || name === "HEAD") continue;
    const remote = await splitRemoteRef(repo, name);
    if (remote ? remote.remote === "origin" && remote.branch === upstream : name === upstream) return null;
  }
  return "it is the worktree's own branch, pushed under another name";
}

// remoteCommitNow, asked once per name in a check.
function targetNow(ctx: VerifyContext, name: string): Promise<RemoteCommit | null> {
  let pending = ctx.remoteCommits.get(name);
  if (!pending) {
    pending = remoteCommitNow(ctx.scope.repoCwd, name);
    ctx.remoteCommits.set(name, pending);
  }
  return pending;
}

function shortBranch(target: string): string {
  return target.replace(/^[^/]+\//, "");
}

async function paneIsOpen(ctx: VerifyContext, paneId: string): Promise<boolean> {
  if (ctx.deps.sessionCwd(paneId) !== null) return true;
  const terminals = await ctx.rendererTerminals;
  return (terminals ?? []).some((terminal) => terminal.paneId === paneId);
}

// The ignored-file patterns the user marked regenerable for this worktree's repository.
function regenerableExtra(ctx: VerifyContext, workspace: Workspace): string[] {
  const byRepo = ctx.preferences.agentWorktreeRegenerableIgnoredByRepo;
  return [
    ...(byRepo?.[ctx.scope.parentWorkspace.cwd] ?? []),
    ...(byRepo?.[ctx.scope.repoCwd] ?? []),
    ...(byRepo?.[workspace.copyBranch!.repoCwd] ?? []),
  ];
}

export async function verifyRemovable(
  ctx: VerifyContext,
  workspace: Workspace,
  options: VerifyOptions,
): Promise<RemovalVerdict> {
  const { scope, deps, caller } = ctx;
  const copy = workspace.copyBranch!;
  const path = workspace.cwd;
  const verdict: RemovalVerdict = {
    workspace,
    path,
    branch: copy.branch,
    head: null,
    tip: null,
    target: null,
    targetCommit: null,
    mergeStatus: options.checkMerge ? "unknown" : "unchecked",
    blockers: [],
    details: {},
    warnings: [],
    alreadyRemoved: false,
    dirty: { tracked: 0, untracked: 0, ignoredBlocking: [], inProgress: null },
    archive: [],
    running: { paneIds: [], runIds: [], processes: 0 },
  };
  const block = (code: WorktreeCode, reason?: string) => {
    if (reason && !verdict.blockers.length) verdict.details.reason = reason;
    if (!verdict.blockers.includes(code)) verdict.blockers.push(code);
  };

  let switched: string | null = null;

  // Identity and eligibility.
  const createdBy = copy.createdBy;
  if (options.mine) {
    const sameAgent = createdBy?.kind === "agent" && caller.paneId && createdBy.paneId === caller.paneId && caller.sessionKey &&
      caller.sessionKey === createdBy.sessionKey && await deps.sessionKey?.(caller.paneId).catch(() => undefined) === caller.sessionKey;
    if (!sameAgent || copy.mode !== "fork" || copy.pullRequestCode || copy.origin || workspace.remote) {
      block("WORKTREE_NOT_YOURS");
      return verdict;
    }
  }
  if (createdBy?.kind !== "agent" && !ctx.preferences.agentsMayRemoveUserWorktrees) block("WORKTREE_USER_CREATED");
  if (copy.origin) block("WORKTREE_ORIGIN_MANAGED");
  if (createdBy?.runId && createdBy.runId !== caller.runId) {
    const owner = await deps.getRun(createdBy.runId).catch(() => null);
    if (owner && isRunActive(owner)) {
      block("WORKTREE_OWNED_BY_ACTIVE_RUN");
      verdict.details.ownerRunId = owner.id;
    }
  }
  // An agent in a pane works in its worktree through absolute paths and
  // `git -C`, so neither its pane nor its processes sit under the worktree
  // and the usage checks below cannot see it. Its pane being open is the
  // only sign that it may still be working there. Once its work is merged
  // it holds no more when its shell is in another folder or it has been
  // quiet for MAKER_IDLE_MS (judged at the end, with the merge and the usage).
  let ownerPane: string | null = null;
  // The agent asking is the one that made it: from its own tab, or its own
  // Cora run. Only it may count its closed pull request as given up.
  const callerMadeIt =
    createdBy?.kind === "agent" &&
    ((Boolean(createdBy.paneId) && createdBy.paneId === caller.paneId) || (Boolean(createdBy.runId) && createdBy.runId === caller.runId));
  if (createdBy?.paneId && createdBy.paneId !== caller.paneId && (await paneIsOpen(ctx, createdBy.paneId))) {
    block("WORKTREE_OWNED_BY_LIVE_AGENT");
    ownerPane = createdBy.paneId;
    verdict.details.ownerPaneId = createdBy.paneId;
  }
  // Kept ignored files go to the archive instead of blocking or being deleted.
  const canArchive = !options.mine && Boolean(deps.archiveRoot);

  // Only a path that does not exist reads as already removed; one that cannot
  // be read (permissions, a stalled mount) may still hold work.
  const stat = await fsp.lstat(path).catch((err: NodeJS.ErrnoException) =>
    err?.code === "ENOENT" || err?.code === "ENOTDIR" ? null : err,
  );
  if (stat instanceof Error) {
    block("WORKTREE_NOT_MANAGED");
    verdict.warnings.push(`cannot read the worktree: ${cleanText(stat.message, 200)}`);
    return verdict;
  }
  const realPath = await realpathOrResolve(path);
  const registration = await (async () => {
    for (const entry of ctx.registrations) {
      if ((await realpathOrResolve(entry.path)) === realPath) return entry;
    }
    return undefined;
  })();
  // Gone from disk, registered or not: nothing local is left to lose, and
  // removal drops this worktree's stale registration, never another's.
  if (!stat) {
    if (options.mine) block("WORKTREE_NOT_FOUND");
    verdict.alreadyRemoved = true;
    return verdict;
  }
  const realRoot = await realpathOrResolve(scope.root);
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (await realpathOrResolve(dirname(path))) !== realRoot ||
    isAtOrUnder(scope.repoCwd, realPath)
  ) {
    block("WORKTREE_NOT_MANAGED");
    return verdict;
  }
  if (!registration) {
    block("WORKTREE_NOT_MANAGED");
    return verdict;
  }
  if (options.mine) {
    const { selfCleanupBlocker } = await import("./worktree-cleanup/ownership");
    const held = await selfCleanupBlocker(deps, scope.state, workspace);
    if (held) {
      block(held.code, held.reason);
      return verdict;
    }
    if (!(await ctx.runs) || !(await ctx.rendererTerminals)) {
      block("WORKTREE_USAGE_UNKNOWN", "Studio could not check open terminals and active runs.");
    }
  }
  if (registration.locked) block("WORKTREE_LOCKED");
  if (registration.detached || !registration.branch) {
    block("WORKTREE_DETACHED_HEAD");
  } else if (registration.branch !== `refs/heads/${copy.branch}`) {
    // Its agent switched it to another branch: removable only once that
    // branch is proven merged too (below).
    const checkedOut = registration.branch.replace(/^refs\/heads\//, "");
    verdict.details.checkedOutBranch = checkedOut;
    // Never a long-lived branch, the base or the default branch: removal
    // would delete it.
    const base = copy.baseBranch ? shortBranch(copy.baseBranch) : null;
    const defaultBranch = await resolveDefaultBranch(scope.repoCwd);
    if (
      options.mine ||
      checkedOut === base ||
      checkedOut === copy.baseBranch ||
      checkedOut === defaultBranch ||
      checkedOut === shortBranch(defaultBranch) ||
      isKeptBranch(checkedOut, copy.baseBranch) ||
      PROTECTED_REMOTE_BRANCHES.has(checkedOut) ||
      (await validateBranchName(scope.repoCwd, checkedOut)) !== null
    ) {
      block("WORKTREE_BRANCH_MISMATCH");
    } else {
      switched = checkedOut;
    }
  }

  // Local work.
  try {
    const { stdout } = await runGit(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const status = parseStatusZ(stdout);
    // Cache folders git does not ignore stay blocking (this change adds no
    // way to delete files); the refusal names them.
    const cacheFiles = status.untracked.filter((file) => isRegenerableCachePath(file.split("/").filter(Boolean), false));
    if (cacheFiles.length && cacheFiles.length === status.untracked.length && !status.tracked.length) verdict.details.untrackedCaches = [...new Set(cacheFiles.map(cacheFolderOf))].slice(0, MAX_LISTED_PATHS);
    verdict.dirty.tracked = status.tracked.length;
    verdict.dirty.untracked = status.untracked.length;
    if (status.tracked.length || status.untracked.length) {
      block("WORKTREE_DIRTY");
      verdict.details.dirtyPaths = [...status.tracked, ...status.untracked].slice(0, MAX_LISTED_PATHS);
    }
  } catch (err) {
    block("WORKTREE_DIRTY");
    verdict.warnings.push(`status failed: ${cleanText(errorText(err), 200)}`);
  }
  try {
    const hidden = await hiddenLocalChanges(path);
    if (hidden.length) {
      verdict.dirty.tracked += hidden.length;
      block("WORKTREE_DIRTY");
      verdict.details.hiddenChanges = hidden.slice(0, MAX_LISTED_PATHS);
    }
  } catch (err) {
    block("WORKTREE_DIRTY");
    verdict.warnings.push(`assume-unchanged scan failed: ${cleanText(errorText(err), 200)}`);
  }
  const operation = await inProgressOperation(path);
  if (operation) {
    verdict.dirty.inProgress = operation;
    block("WORKTREE_OPERATION_IN_PROGRESS");
  }
  const extra = regenerableExtra(ctx, workspace);
  let ignored: string[] | null = null;
  try {
    // What worktree setup linked in or copied unchanged from the main
    // checkout loses nothing on removal; a linked folder is the main
    // checkout's own and is never scanned here.
    const all = await ignoredEntries(path);
    const provided = await setupProvidedEntries(realPath, all).catch(() => new Set<string>());
    ignored = all.filter((entry) => !provided.has(entry));
    const isPackageRoot = packageRootTester(realPath);
    const blocking: string[] = [];
    for (const entry of ignored) {
      if (isRegenerableIgnored(entry, extra, isPackageRoot)) continue;
      // git lists an ignored folder as one entry, so pkg/ holding only
      // pkg/__pycache__/ is one: it passes when every file in it is a cache.
      if (entry.endsWith("/") && (await holdsOnlyCaches(realPath, entry))) continue;
      blocking.push(entry);
    }
    verdict.archive = blocking;
    if (blocking.length) {
      verdict.dirty.ignoredBlocking = blocking.slice(0, MAX_LISTED_PATHS);
      if (canArchive) {
        verdict.warnings.push(`ignored files will be archived: ${blocking.slice(0, MAX_LISTED_PATHS).join(", ")}`);
      } else if (options.discardIgnoredFiles) {
        verdict.warnings.push(`ignored files will be deleted: ${blocking.slice(0, MAX_LISTED_PATHS).join(", ")}`);
      } else {
        block("WORKTREE_IGNORED_FILES");
      }
    }
  } catch (err) {
    block("WORKTREE_IGNORED_FILES");
    verdict.warnings.push(`ignored-file scan failed: ${cleanText(errorText(err), 200)}`);
  }
  try {
    const submodules = await populatedSubmodules(path);
    if (submodules.length) {
      block("WORKTREE_SUBMODULES");
      verdict.details.submodules = submodules.slice(0, MAX_LISTED_PATHS);
    }
  } catch (err) {
    block("WORKTREE_SUBMODULES");
    verdict.warnings.push(`submodule scan failed: ${cleanText(errorText(err), 200)}`);
  }
  // discardIgnoredFiles never covers these: a nested checkout can hold
  // commits and changes of its own that no status of this worktree shows.
  // A scan that could not see every ignored directory blocks as well, so a
  // nested checkout blocks removal even where the walk gave up.
  const nested: string[] = [];
  for (const entry of ctx.registrations) {
    const real = await realpathOrResolve(entry.path);
    if (real !== realPath && isAtOrUnder(real, realPath)) nested.push(real);
  }
  if (ignored) {
    const scan = await checkoutsInIgnored(realPath, ignored, extra, deps.nestedScanMaxDirs);
    nested.push(...scan.found);
    if (scan.incomplete) {
      block("WORKTREE_NESTED_SCAN_INCOMPLETE");
      verdict.details.unscannedFolder = scan.incomplete;
    }
    const hidden = scan.secrets.filter(
      (entry) => !verdict.dirty.ignoredBlocking.includes(entry) && !isRegenerableIgnored(entry, extra),
    );
    if (hidden.length) {
      verdict.dirty.ignoredBlocking = [...verdict.dirty.ignoredBlocking, ...hidden].slice(0, MAX_LISTED_PATHS);
      verdict.archive = [...verdict.archive, ...hidden];
      if (canArchive) verdict.warnings.push(`ignored files will be archived: ${hidden.join(", ")}`);
      else if (options.discardIgnoredFiles) verdict.warnings.push(`ignored files will be deleted: ${hidden.join(", ")}`);
      else block("WORKTREE_IGNORED_FILES");
    }
  }
  if (nested.length) {
    block("WORKTREE_NESTED_REPOSITORY");
    verdict.details.nestedRepositories = [...new Set(nested)].slice(0, MAX_LISTED_PATHS);
  }

  // Merge proof for the exact tip.
  verdict.tip = await revParse(scope.repoCwd, `refs/heads/${switched ?? copy.branch}`);
  verdict.head = await revParse(path, "HEAD");
  if (!verdict.tip || verdict.tip !== verdict.head) {
    block("WORKTREE_BRANCH_MISMATCH");
  }
  if (verdict.tip) await proveMerged(ctx, verdict, options, switched ?? undefined, callerMadeIt && !switched && !options.mine);
  if (options.mine) {
    if (switched) block("WORKTREE_BRANCH_MISMATCH");
    if (verdict.archive.length) block("WORKTREE_IGNORED_FILES");
    const finished = await finishedWork(
      scope.repoCwd, { state: verdict.mergeStatus, proof: verdict.proof, pullRequest: verdict.pullRequest }, verdict.tip, copy.branch, [workspace],
    ).catch(() => false);
    const kept = isKeptBranch(copy.branch, verdict.target);
    if (!finished || !verdict.proof || kept) {
      block("WORKTREE_NOT_MERGED", kept
        ? "This is a base or long-lived branch."
        : verdict.proof === "ancestor" ? "The branch is still at its starting commit." : undefined);
    }
  }
  if (switched) {
    // The branch checked out instead must be merged itself; the recorded
    // branch is kept unless its own tip is merged as well.
    if (verdict.mergeStatus !== "merged") block("WORKTREE_BRANCH_MISMATCH");
    const recordedTip = await revParse(scope.repoCwd, `refs/heads/${copy.branch}`);
    let recordedMerged = false;
    // Under the lock (pinned) the first answer stands: the recorded branch
    // is deleted only by compare-and-delete at the tip proven then.
    if (recordedTip && verdict.mergeStatus === "merged" && !options.pinned) {
      const recorded: RemovalVerdict = { ...verdict, tip: recordedTip, proof: undefined, blockers: [], details: {}, warnings: [] };
      await proveMerged(ctx, recorded, { ...options, pinned: undefined }, copy.branch);
      recordedMerged = recorded.mergeStatus === "merged";
    }
    verdict.switched = { branch: switched, recordedTip, recordedMerged };
  }

  // Nothing using it. The maker's tab quiet for MAKER_IDLE_MS, with its
  // shell inside, is judged as the maker below, not as a terminal or process.
  const ownerIdle = ownerPane !== null && (deps.paneIdleMs?.(ownerPane) ?? -1) >= MAKER_IDLE_MS;
  const ownerPid = ownerPane !== null ? (deps.sessionPid?.(ownerPane) ?? null) : null;
  const allPanes = await panesUsing(ctx, workspace, path, realPath);
  const paneIds = ownerIdle ? allPanes.filter((id) => id !== ownerPane) : allPanes;
  const runIds = await runsUsing(ctx, workspace, realPath);
  verdict.running.paneIds = paneIds;
  verdict.running.runIds = runIds;
  const callerInside =
    callerHomeId(ctx) === workspace.id ||
    (caller.paneId !== undefined && paneIds.includes(caller.paneId)) ||
    (caller.runId !== undefined && runIds.includes(caller.runId));
  const shell = options.mine && caller.paneId ? deps.sessionCwd(caller.paneId) : null;
  if (callerInside || (shell && isAtOrUnder(await folderIdentity(shell), realPath))) block("WORKTREE_CALLER_INSIDE");
  else {
    if (paneIds.length) block("WORKTREE_RUNNING_PANES");
    if (runIds.length) block("WORKTREE_ACTIVE_RUNS");
  }
  // Tabs are the renderer's alone: an editor tab with unsaved edits is in
  // no terminal, run or process list. A window that does not answer holds it.
  const held = await deps.workspaceHeld(workspace.id, [...new Set([path, realPath])]).catch(() => null);
  if (held !== false) {
    block("WORKTREE_OPEN_TABS");
    if (held === null) verdict.warnings.push("the window did not answer whether a tab shows the worktree");
  }
  let ownerShellInside = false;
  // Without a process scan the owner's shell may have moved in with cd.
  let processesKnown = false;
  if (options.scanProcesses) {
    const processes = await deps.processesUnderCwd(realPath).catch(() => null);
    processesKnown = !processUsageUnknown(processes);
    // Windows has no scan at all: git's own delete fails on an open file
    // there. Elsewhere a scan that failed, or saw only part of the open
    // files, cannot rule a program out, and removing deletes.
    if (!processesKnown && (options.mine || process.platform !== "win32")) block("WORKTREE_USAGE_UNKNOWN");
    if (processes === null) {
      verdict.warnings.push("the process scan is unavailable on this system");
    } else {
      const others = processes.filter((entry) => !(ownerIdle && entry.pid === ownerPid));
      if (others.length) {
        verdict.running.processes = others.length;
        verdict.details.processes = others.slice(0, 10);
        if (!callerInside) block("WORKTREE_RUNNING_PROCESSES");
      }
      if (ownerPid !== null && processes.some((entry) => entry.pid === ownerPid)) ownerShellInside = true;
    }
  }
  if (ownerPane !== null) {
    const ownerInside = allPanes.includes(ownerPane) || ownerShellInside || !processesKnown;
    const finished =
      (ownerIdle || !ownerInside) &&
      (await finishedWork(scope.repoCwd, { state: verdict.mergeStatus, proof: verdict.proof, pullRequest: verdict.pullRequest }, verdict.tip, switched ?? copy.branch, [workspace]).catch(
        () => false,
      ));
    if (finished) verdict.blockers = verdict.blockers.filter((code) => code !== "WORKTREE_OWNED_BY_LIVE_AGENT");
  }
  return verdict;
}

// The repository's default branch as the remote has it, fetched like any
// target, when it is not the target already judged and not the worktree's
// own branch. Null otherwise.
async function defaultBranchTarget(
  ctx: VerifyContext,
  judged: string,
  ownBranch: string,
  options: VerifyOptions,
): Promise<{ name: string; commit: string } | null> {
  const name = await resolveMergeDefaultBranch(ctx.scope.repoCwd);
  if (!name || shortBranch(name) === ownBranch || name === ownBranch) return null;
  let resolved = await resolveTarget(ctx, name);
  // Fetched before it is compared: a stale default branch can sit at the
  // judged commit while the remote's has moved on to include the work.
  if (resolved.commit && options.fetch && !options.pinned) {
    await fetchTargetOnce(ctx, resolved.name);
    resolved = await resolveTarget(ctx, name);
  }
  return resolved.commit && resolved.commit !== judged ? { name: resolved.name, commit: resolved.commit } : null;
}

// Merged pull requests that may have this exact tip as head under another
// branch name: the list's batch when there is one, else GitHub asked for the
// upstream's name and, when that finds no such head, for the commit. A
// lookup that fails gives none.
async function mergedUnderOtherName(
  ctx: VerifyContext,
  branch: string,
  tip: string,
  listed: readonly GitHubMergedPullRequest[] | null,
): Promise<GitHubMergedPullRequest[]> {
  const repo = ctx.scope.repoCwd;
  const exact = (pr: GitHubMergedPullRequest) => pr.headRefOid.toLowerCase() === tip.toLowerCase();
  if (listed) return listed.filter(exact);
  const github = ctx.deps.github;
  const found: GitHubMergedPullRequest[] = [];
  const upstream = await originUpstream(repo, branch);
  if (upstream) {
    const named = await github.listPullRequestsForHead(repo, upstream).catch(() => [] as GitHubMergedPullRequest[]);
    found.push(...named.filter((pr) => pr.headRefName === upstream));
  }
  if (!found.some(exact) && github.listPullRequestsForCommit) {
    found.push(...(await github.listPullRequestsForCommit(repo, tip).catch(() => [] as GitHubMergedPullRequest[])));
  }
  return found;
}

async function proveMerged(
  ctx: VerifyContext,
  verdict: RemovalVerdict,
  options: VerifyOptions,
  // The branch whose tip is judged: the recorded one, or the one the
  // worktree has checked out instead.
  ownBranch?: string,
  // Its maker asks: a branch it gave up may count (proveGivenUp).
  makerAsks = false,
): Promise<void> {
  const { scope, deps } = ctx;
  const repo = scope.repoCwd;
  const tip = verdict.tip!;
  const copy = verdict.workspace.copyBranch!;
  const branch = ownBranch ?? copy.branch;
  const explicitTarget = options.target?.trim() || null;
  const block = (code: WorktreeCode) => {
    if (!verdict.blockers.includes(code)) verdict.blockers.push(code);
  };

  // Candidate pull requests: the list's one batched call, or a per-branch
  // call when removing.
  let candidates: GitHubMergedPullRequest[] = [];
  let ghError: string | null = null;
  const wantPullRequests = options.checkMerge && !options.pinned;
  if (wantPullRequests) {
    if (ctx.mergedPullRequests) {
      if ("list" in ctx.mergedPullRequests) candidates = ctx.mergedPullRequests.list;
      else ghError = ctx.mergedPullRequests.error;
    } else {
      try {
        candidates = await deps.github.listPullRequestsForHead(repo, branch);
      } catch (err) {
        ghError = cleanText(err instanceof Error ? err.message : String(err), 300);
      }
    }
  }
  // Merged pull requests by head branch, for following a stack: the list
  // already holds them; a removal asks GitHub per branch.
  const listed = ctx.mergedPullRequests && "list" in ctx.mergedPullRequests ? ctx.mergedPullRequests.list : null;
  const own = candidates;
  const mergedFor = async (head: string): Promise<GitHubMergedPullRequest[]> => {
    if (listed) return listed.filter((pr) => pr.headRefName === head);
    if (head === branch) return own;
    return deps.github.listPullRequestsForHead(repo, head);
  };
  candidates = candidates.filter((pr) => pr.headRefName === branch && !pr.isCrossRepository);

  let targetName = explicitTarget ?? copy.baseBranch ?? null;
  if (!targetName && candidates.length) targetName = candidates[0].baseRefName;
  // With no default branch either, origin/HEAD names nothing: not found.
  if (!targetName || targetName === "HEAD") targetName = (await resolveMergeDefaultBranch(repo)) ?? "origin/HEAD";
  let target: { name: string; ref?: string | null; commit: string | null; problem?: string } = explicitTarget
    ? await resolveExplicitTarget(ctx, explicitTarget, branch, copy.baseBranch)
    : await resolveTarget(ctx, targetName);
  if (target.problem) {
    verdict.target = target.name;
    verdict.details.targetProblem = target.problem;
    verdict.mergeStatus = "unknown";
    block("WORKTREE_TARGET_NOT_FOUND");
    return;
  }
  if (!explicitTarget && !target.commit) {
    // The recorded base is gone (a stacked pull request's branch, deleted
    // once merged): the default branch is where its work went, if anywhere.
    const fallbackName = await resolveMergeDefaultBranch(repo);
    const fallback =
      fallbackName && shortBranch(fallbackName) !== branch && fallbackName !== branch ? await resolveTarget(ctx, fallbackName) : null;
    if (fallback?.commit) {
      verdict.warnings.push(`the recorded base '${target.name}' is gone; judged against ${fallback.name}`);
      target = fallback;
    }
  }
  // A target that could not be fetched (deleted on the remote, say) may be
  // a stale copy: it proves no merge into it beyond what it already held.
  let targetFetchFailed = false;
  if (options.pinned) {
    target = { name: target.name, commit: options.pinned.targetCommit };
  } else if (options.fetch && target.commit) {
    const failure = await fetchTargetOnce(ctx, target.name);
    if (failure) verdict.warnings.push(`fetch failed: ${failure}`);
    targetFetchFailed = failure !== null;
    target = target.ref
      ? { ...target, commit: await revParse(repo, `${target.ref}^{commit}`) }
      : await resolveTarget(ctx, target.name);
    // Deleted on the remote: its tracking ref is a stale copy that may hold
    // merges the branch never landed anywhere. Judged as a gone base: the
    // default branch, fetched.
    if (failure && !explicitTarget && (await remoteBranchGone(ctx, target.name))) {
      const fallbackName = await resolveMergeDefaultBranch(repo);
      if (fallbackName && shortBranch(fallbackName) !== branch && fallbackName !== shortBranch(target.name)) {
        verdict.warnings.push(`the recorded base '${target.name}' is gone on the remote; judged against ${fallbackName}`);
        const fetched = await fetchTargetOnce(ctx, fallbackName);
        if (fetched) verdict.warnings.push(`fetch failed: ${fetched}`);
        targetFetchFailed = fetched !== null;
        target = await resolveTarget(ctx, fallbackName);
      }
    }
  }
  verdict.target = target.name;
  verdict.targetCommit = target.commit;
  if (!target.commit) {
    verdict.mergeStatus = "unknown";
    block("WORKTREE_TARGET_NOT_FOUND");
    return;
  }
  // The target as the remote has it now, read from the remote (a HEAD alias
  // resolved to its branch). It only adds conditions: a proof against the
  // target must hold against it too, and the proof through another branch
  // name's pull request lands nowhere else. Unreadable, every other proof
  // judges the target as above, and that one is not tried.
  const remoteTarget =
    options.fetch && !options.pinned && !target.ref?.startsWith("refs/heads/") && (await splitRemoteRef(repo, target.name))
      ? await targetNow(ctx, target.name)
      : null;
  if (remoteTarget) {
    const problem = await ownBranchProblem(repo, remoteTarget.branch, branch, copy.baseBranch);
    if (problem) {
      verdict.details.targetProblem = `${target.name} names ${remoteTarget.remote}/${remoteTarget.branch}: ${problem}`;
      verdict.mergeStatus = "unknown";
      block("WORKTREE_TARGET_NOT_FOUND");
      return;
    }
  }
  const holdsTip = async (judge: (commit: string) => Promise<boolean>): Promise<boolean> =>
    (await judge(target.commit!)) && (!remoteTarget || remoteTarget.commit === target.commit || (await judge(remoteTarget.commit)));

  if (await holdsTip((commit) => isAncestor(repo, tip, commit))) {
    verdict.proof = "ancestor";
  } else if (options.pinned?.pullRequestTip === tip) {
    verdict.proof = "pull-request";
  } else {
    // The branch the target names: a local branch keeps its whole name
    // (feat/release is not release); a remote-tracking one drops its remote.
    const targetRef = target.ref ?? ((await refIsPresent(repo, `refs/remotes/${target.name}`)) ? `refs/remotes/${target.name}` : null);
    const targetBranch = targetRef?.startsWith("refs/remotes/")
      ? shortBranch(targetRef.slice("refs/remotes/".length))
      : targetRef?.startsWith("refs/heads/")
        ? targetRef.slice("refs/heads/".length)
        : target.name;
    const targetIsRemote = Boolean(targetRef?.startsWith("refs/remotes/"));
    // The worktree's own base on the remote: the target when it is remote,
    // or the remote's copy of a base recorded by its local name, fetched
    // first before a removal.
    // Pull requests are origin's: a base on another remote (upstream/feat/x,
    // a fork) is not the branch they merged into and proves nothing.
    const targetOnOrigin = Boolean(targetRef?.startsWith("refs/remotes/origin/"));
    let ownBaseCommit: string | null = targetOnOrigin && !targetFetchFailed ? target.commit : null;
    if (!explicitTarget && !targetIsRemote && (await refIsPresent(repo, `refs/remotes/origin/${targetBranch}`))) {
      // A fetch that fails (the branch was deleted) leaves a stale copy: no proof.
      const failure = options.fetch && !options.pinned ? await fetchTargetOnce(ctx, `origin/${targetBranch}`) : null;
      ownBaseCommit = failure ? null : await revParse(repo, `refs/remotes/origin/${targetBranch}^{commit}`);
    }
    // A recorded base other than the default branch (a stacked pull
    // request's branch, often deleted once merged) can lag behind where
    // the work went: the default branch counts too, unless the caller
    // named the target.
    const fallback = explicitTarget ? null : await defaultBranchTarget(ctx, target.commit, branch, options);
    const defaultCommit = explicitTarget ? target.commit : (fallback?.commit ?? target.commit);
    const defaultName = explicitTarget ? targetBranch : shortBranch(fallback?.name ?? (await resolveMergeDefaultBranch(repo)) ?? targetBranch);
    // The default branch as the remote has it now: only adds conditions, like remoteTarget.
    const defaultRef = explicitTarget || !options.fetch || options.pinned ? null : await resolveMergeDefaultBranch(repo);
    const remoteDefault = defaultRef && (await splitRemoteRef(repo, defaultRef)) ? await targetNow(ctx, defaultRef) : null;
    if (
      fallback &&
      (await isAncestor(repo, tip, fallback.commit)) &&
      (!remoteDefault || remoteDefault.commit === fallback.commit || (await isAncestor(repo, tip, remoteDefault.commit)))
    ) {
      verdict.proof = "ancestor";
      verdict.target = fallback.name;
      verdict.targetCommit = fallback.commit;
    } else if (wantPullRequests && !ghError) {
      // A merged pull request whose head holds the tip and that landed:
      // into the default branch (or the named target), into a base that
      // still holds its merge on the remote, or up a stack of them.
      const stacked = await proveByMergedPullRequestStack({
        repo,
        tip,
        branch: branch,
        mergedFor,
        landedBases: new Set([defaultName]),
        defaultCommit,
        // The worktree's own base, fetched above when it is a remote branch,
        // counts while it holds the merge; another branch's tracking ref may
        // be stale and proves nothing.
        ...(explicitTarget
          ? {}
          : { remoteCommit: async (base: string) => (base === targetBranch ? ownBaseCommit : null) }),
      });
      if (stacked) {
        verdict.proof = "pull-request";
        verdict.pullRequest = stacked.pullRequest;
        if (stacked.via.length) verdict.details.via = stacked.via;
      } else {
        // Opened from another branch name: lands only in a commit the remote
        // gave in this check, the target's (when it is origin's) or the
        // default branch's. Without one, this proof is not tried.
        const landing = [
          remoteTarget?.remote === "origin" ? remoteTarget.commit : null,
          remoteDefault?.remote === "origin" ? remoteDefault.commit : null,
        ].filter((commit): commit is string => Boolean(commit));
        const byHead = landing.length
          ? await proveByMergedHead({
              repo,
              tip,
              candidates: await mergedUnderOtherName(ctx, branch, tip, listed),
              landing,
              contentIn: (from, into) => contentInTarget(repo, from, into),
              treeOf: (commit) => revParse(repo, `${commit}^{tree}`),
            })
          : null;
        if (byHead?.kind === "landed") {
          verdict.proof = "pull-request";
          verdict.pullRequest = byHead.pullRequest;
          verdict.details.headProof = { pullRequest: byHead.pullRequest.number, remoteEvidence: landing };
        } else if (byHead) {
          verdict.details.mergedInto = { branch: byHead.base, pullRequest: byHead.pullRequest };
        }
      }
    }
    if (!verdict.proof) {
      let unsupported = false;
      const content = await holdsTip(async (commit) => {
        const result = await contentInTarget(repo, tip, commit);
        if (result === "unsupported") unsupported = true;
        return result === true;
      });
      if (content) verdict.proof = "content-in-target";
      else if (unsupported) verdict.warnings.push("git 2.38 or newer is needed for the squash-merge proof");
    }
  }
  if (verdict.proof) {
    if (options.mine && !options.pinned) {
      // A stale remote ref can still contain a merge that was undone.
      // A local-only repository has no remote answer to wait for.
      const name = verdict.target!;
      const ref = await baseRefName(repo, name);
      const remote = ref.startsWith("refs/remotes/") ? ref.slice("refs/remotes/".length) : null;
      const live = remote ? await targetNow(ctx, remote) : null;
      if ((!remote && !ref.startsWith("refs/heads/")) ||
          (remote && (!live || (verdict.proof === "ancestor" && !await isAncestor(repo, tip, live.commit))))) {
        if (!verdict.blockers.length) verdict.details.reason = `Studio could not verify the current tip of ${name}.`;
        block("WORKTREE_TARGET_NOT_FOUND");
        return;
      }
      // A commit followed by a revert can look identical to a squash.
      // The unpushed pair has never landed anywhere.
      if (verdict.proof === "content-in-target") {
        const upstream = await originUpstream(repo, branch);
        const pushed = await targetNow(ctx, `origin/${upstream ?? branch}`);
        if (!pushed || !(await isAncestor(repo, tip, pushed.commit))) {
          if (!verdict.blockers.length) verdict.details.reason = "The files match the base, but Studio could not verify that this tip was pushed.";
          block("WORKTREE_NOT_MERGED");
          return;
        }
      }
    }
    verdict.mergeStatus = "merged";
    return;
  }
  if (!options.checkMerge) {
    verdict.mergeStatus = "unchecked";
    return;
  }
  const ahead = await aheadCount(repo, target.commit, tip);
  // Pushed under its own name or the one it tracks; a tracked branch the
  // remote deleted is named with gone, since what it held cannot be read.
  const upstream = await originUpstream(repo, branch);
  const upstreamTip = upstream ? await revParse(repo, `refs/remotes/origin/${upstream}`) : null;
  const pushedTip = await revParse(repo, `refs/remotes/origin/${branch}`);
  verdict.details.aheadOfTarget = ahead;
  verdict.details.commits = await commitSubjectsBetween(repo, target.commit, tip, 10);
  verdict.details.pushed = pushedTip === tip || upstreamTip === tip;
  if (upstream) verdict.details.upstream = { branch: `origin/${upstream}`, gone: upstreamTip === null };
  // Another branch on origin that already holds the tip (a release branch the
  // work was merged into): naming it as the target proves the merge.
  const holders = (
    await readGitText(repo, ["for-each-ref", "--contains", tip, "--format=%(refname:short)", "refs/remotes/origin"]).catch(() => "")
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (name) =>
        name &&
        name !== "origin" &&
        name !== "origin/HEAD" &&
        name !== `origin/${branch}` &&
        name !== (upstream ? `origin/${upstream}` : null) &&
        name !== target.name,
    );
  if (holders.length) verdict.details.containedIn = holders.slice(0, 3);
  if (ghError) {
    verdict.mergeStatus = "unknown";
    verdict.details.github = ghError;
  } else {
    verdict.mergeStatus = "unmerged";
    const givenUp = makerAsks ? await proveGivenUp(ctx, tip, branch, upstream, options) : null;
    if (givenUp) {
      verdict.givenUp = givenUp;
      return;
    }
  }
  block("WORKTREE_NOT_MERGED");
}

// A branch its maker gave up: the remote has a branch of that name whose tip
// holds this exact tip (asked of the remote, not a tracking ref), and
// GitHub's last pull request from it, in origin's repository, was closed
// without merging, with none open, and its head is this tip or behind it (a
// branch name reused after an old closed pull request is not given up).
// Under the lock both are asked again and must give the same answer, so a
// pull request reopened or a force-push while the removal waited refuses.
async function proveGivenUp(
  ctx: VerifyContext,
  tip: string,
  branch: string,
  upstream: string | null,
  options: VerifyOptions,
): Promise<RemovalVerdict["givenUp"] | null> {
  const pinned = options.pinned;
  if (pinned && pinned.givenUp?.tip !== tip) return null;
  const lookup = ctx.deps.github.listPullRequestStatesForHead;
  if (!options.checkMerge || !(options.fetch || pinned) || !lookup) return null;
  const repo = ctx.scope.repoCwd;
  const repository = await originGitHubRepository(repo);
  if (!repository) return null;
  for (const name of [...new Set([branch, upstream].filter((entry): entry is string => Boolean(entry)))]) {
    const remote = pinned ? await remoteCommitNow(repo, `origin/${name}`) : await targetNow(ctx, `origin/${name}`);
    if (!remote || remote.remote !== "origin" || !(await isAncestor(repo, tip, remote.commit))) continue;
    const pulls = (await lookup(repo, name, repository).catch(() => null))?.filter((pr) => pr.headRefName === name && !pr.isCrossRepository);
    if (!pulls?.length || pulls.some((pr) => pr.state === "open")) return null;
    const last = pulls.reduce((latest, pr) => (pr.number > latest.number ? pr : latest));
    if (last.state !== "closed" || !(await isAncestor(repo, last.headRefOid, tip))) return null;
    const found = {
      pullRequest: { number: last.number, url: last.url },
      remoteBranch: `origin/${name}`,
      remoteCommit: remote.commit,
      tip,
    };
    if (
      pinned &&
      (found.pullRequest.number !== pinned.givenUp!.pullRequest.number ||
        found.remoteBranch !== pinned.givenUp!.remoteBranch ||
        found.remoteCommit !== pinned.givenUp!.remoteCommit)
    ) {
      return null;
    }
    return found;
  }
  return null;
}

// origin's GitHub repository as gh's --repo takes it (HOST/OWNER/NAME), from
// its configured URL; null when origin is missing or not on GitHub.
async function originGitHubRepository(repo: string): Promise<string | null> {
  const url = await readGitText(repo, ["config", "--get", "remote.origin.url"]).catch(() => "");
  const parsed = url ? parseGitHubRemoteUrl(url) : null;
  return parsed ? `${parsed.host}/${parsed.repository}` : null;
}

const ONLY_CACHES_MAX_ENTRIES = 5_000;

// Read-only: every file under the ignored folder `entry` lies in an
// allowlisted cache folder. Anything else, a link, or a folder too large to
// look through, is not "only caches".
async function holdsOnlyCaches(root: string, entry: string): Promise<boolean> {
  let budget = ONLY_CACHES_MAX_ENTRIES;
  const walk = async (relative: string[]): Promise<boolean> => {
    const children = await fsp.readdir(join(root, ...relative), { withFileTypes: true }).catch(() => null);
    if (!children) return false;
    for (const child of children) {
      budget -= 1;
      if (budget < 0) return false;
      const next = [...relative, child.name];
      if (isRegenerableCachePath(next, child.isDirectory())) continue;
      if (!child.isDirectory() || !(await walk(next))) return false;
    }
    return true;
  };
  return walk(entry.split("/").filter(Boolean));
}

// The allowlisted cache folder a path lies in, as a path from the root.
function cacheFolderOf(file: string): string {
  const parts = file.split("/").filter(Boolean);
  for (let end = 1; end < parts.length; end += 1) {
    if (isRegenerableCachePath(parts.slice(0, end), true)) return `${parts.slice(0, end).join("/")}/`;
  }
  return file;
}

function blockerMessage(verdict: RemovalVerdict, code: WorktreeCode): string {
  const d = verdict.details;
  if (typeof d.reason === "string" && code === verdict.blockers[0]) return d.reason;
  switch (code) {
    case "WORKTREE_DIRTY": {
      const files = [d.dirtyPaths, d.hiddenChanges].filter(Array.isArray).flat().slice(0, 3).join(", ");
      const { tracked, untracked } = verdict.dirty;
      if (!tracked && !untracked) return "Studio could not check for local changes.";
      return `${tracked + untracked} uncommitted or untracked files (${tracked} tracked, ${untracked} untracked)${files ? ` including ${files}` : ""}`;
    }
    case "WORKTREE_OPERATION_IN_PROGRESS":
      if (verdict.dirty.inProgress?.endsWith("autostash")) return `Git still holds a ${verdict.dirty.inProgress} in this checkout.`;
      return `a ${verdict.dirty.inProgress ?? "git operation"} is in progress`;
    case "WORKTREE_IGNORED_FILES":
      return `ignored files that cannot be regenerated: ${verdict.dirty.ignoredBlocking.join(", ")}`;
    case "WORKTREE_NOT_MERGED": {
      const commits = Array.isArray(d.commits) ? (d.commits as string[]) : [];
      const shown = commits.slice(0, 3).map((subject) => `"${cleanText(subject, 80)}"`);
      const more = typeof d.aheadOfTarget === "number" && d.aheadOfTarget > shown.length ? `, and ${d.aheadOfTarget - shown.length} more` : "";
      const name = typeof d.checkedOutBranch === "string" ? d.checkedOutBranch : verdict.branch;
      return `'${name}' has ${d.aheadOfTarget ?? "some"} commits not in ${verdict.target} and no merged PR has head ${verdict.tip}${shown.length ? `: ${shown.join(", ")}${more}` : ""}`;
    }
    case "WORKTREE_TARGET_NOT_FOUND":
      return d.targetProblem
        ? `'${verdict.target}' cannot be the merge target: ${String(d.targetProblem)}`
        : `merge target '${verdict.target}' not found`;
    case "WORKTREE_NESTED_REPOSITORY":
      return `a git checkout or worktree is nested inside this worktree: ${(d.nestedRepositories as string[]).join(", ")}`;
    case "WORKTREE_NESTED_SCAN_INCOMPLETE":
      return `the ignored folder ${String(d.unscannedFolder)} is too large or unreadable to check for nested checkouts`;
    case "WORKTREE_RUNNING_PANES":
      return `${verdict.running.paneIds.length} terminals use the worktree`;
    case "WORKTREE_ACTIVE_RUNS":
      return `${verdict.running.runIds.length} active runs use the worktree`;
    case "WORKTREE_RUNNING_PROCESSES":
      return `${verdict.running.processes} processes use the worktree`;
    case "WORKTREE_OWNED_BY_ACTIVE_RUN":
      return `the worktree belongs to active run ${String(d.ownerRunId)}`;
    case "WORKTREE_OWNED_BY_LIVE_AGENT":
      return `the worktree belongs to the agent in terminal ${String(d.ownerPaneId)}, which is still open`;
    case "WORKTREE_DETACHED_HEAD":
    case "WORKTREE_BRANCH_MISMATCH": {
      if (code === "WORKTREE_DETACHED_HEAD") return `the worktree has a detached HEAD, not its recorded branch '${verdict.branch}'`;
      if (typeof d.checkedOutBranch === "string") {
        return `the worktree has '${d.checkedOutBranch}' checked out instead of its recorded branch '${verdict.branch}'${verdict.mergeStatus === "merged" ? "" : ", and that branch is not merged"}`;
      }
      return `the worktree's HEAD (${String(verdict.head).slice(0, 8)}) is not the tip of '${verdict.branch}' (${String(verdict.tip).slice(0, 8)})`;
    }
    default:
      return WORKTREE_MESSAGES[code];
  }
}

// The workspace the caller runs in: a caller acting in another workspace
// runs in its origin, not there.
function callerHomeId(ctx: VerifyContext): string {
  return ctx.caller.origin?.workspaceId ?? ctx.scope.callerWorkspace.id;
}

function verdictItem(ctx: VerifyContext, verdict: RemovalVerdict): Record<string, unknown> {
  const copy = verdict.workspace.copyBranch!;
  const removable =
    verdict.blockers.length === 0 && (verdict.alreadyRemoved || verdict.mergeStatus === "merged" || Boolean(verdict.givenUp));
  return {
    workspaceId: verdict.workspace.id,
    name: verdict.workspace.name,
    path: verdict.path,
    branch: verdict.branch,
    ...(verdict.head ? { head: verdict.head } : {}),
    mode: copy.mode ?? "fork",
    ...(copy.baseBranch ? { baseBranch: copy.baseBranch } : {}),
    createdAt: copy.createdAt,
    createdBy: copy.createdBy ?? { kind: "user" },
    ...(callerHomeId(ctx) === verdict.workspace.id ? { isCaller: true } : {}),
    ...(verdict.alreadyRemoved ? { missing: true } : {}),
    dirty: verdict.dirty,
    running: verdict.running,
    merge: {
      status: verdict.mergeStatus,
      ...(verdict.proof ? { proof: verdict.proof } : {}),
      ...(verdict.target ? { target: verdict.target } : {}),
      ...(verdict.pullRequest ? { pullRequest: verdict.pullRequest } : {}),
      ...(verdict.givenUp
        ? { givenUp: { closedPullRequest: verdict.givenUp.pullRequest, remoteBranch: verdict.givenUp.remoteBranch } }
        : {}),
    },
    removable,
    blockers: verdict.blockers,
    ...(Object.keys(verdict.details).length ? { details: verdict.details } : {}),
    ...(verdict.warnings.length ? { warnings: verdict.warnings } : {}),
  };
}

function newContext(
  scope: WorktreeScope,
  caller: WorktreeCaller,
  deps: AgentWorktreeDeps,
  preferences: AppPreferences,
  registrations: WorktreeRegistration[],
): VerifyContext {
  return {
    scope,
    caller,
    deps,
    preferences,
    registrations,
    runs: deps.listRuns().catch(() => null),
    rendererTerminals: deps.listRendererTerminals().catch(() => null),
    fetchedTargets: new Map(),
    remoteCommits: new Map(),
  };
}

// ── Setup status ───────────────────────────────────────────────────────────

export interface WorktreeSetupQueryInput {
  workspaceId?: string;
  path?: string;
  wait?: boolean;
  timeoutSeconds?: number;
  logLines?: number;
}

/**
 * The setup status and log tail of a worktree of the caller's repository:
 * the one named, or the caller's own. Read-only; `wait` blocks until setup
 * ends or the timeout passes.
 */
export async function getAgentWorktreeSetup(
  caller: WorktreeCaller,
  input: WorktreeSetupQueryInput,
  deps: AgentWorktreeDeps,
): Promise<Record<string, unknown> | WorktreeRefusal> {
  const gate = await gateCaller(caller, deps, { mutation: false });
  if (isRefusal(gate)) return gate;
  const scope = await resolveWorktreeScope(caller, deps, gate.run, {
    repoOf: input.workspaceId,
    repoOfPath: input.path,
  });
  if (isRefusal(scope)) return scope;
  const managed = await managedWorkspaces(scope);
  let workspace: Workspace | undefined;
  if (input.workspaceId) {
    workspace = managed.find((candidate) => candidate.id === input.workspaceId);
  } else if (input.path) {
    const wanted = await realpathOrResolve(input.path);
    for (const candidate of managed) {
      if ((await realpathOrResolve(candidate.cwd)) === wanted) {
        workspace = candidate;
        break;
      }
    }
  } else if (managed.some((candidate) => candidate.id === scope.callerWorkspace.id)) {
    workspace = scope.callerWorkspace;
  }
  if (!workspace) {
    return refusal(
      "WORKTREE_NOT_FOUND",
      input.workspaceId || input.path ? undefined : "you are not in a Codara-managed worktree; pass workspaceId or path",
    );
  }
  const base = {
    ok: true,
    workspaceId: workspace.id,
    path: workspace.cwd,
    ...(workspace.copyBranch?.branch ? { branch: workspace.copyBranch.branch } : {}),
  };
  const runner = deps.worktreeSetup;
  let status = runner ? await runner.get(workspace.cwd).catch(() => null) : null;
  if (!runner || !status) {
    return {
      ...base,
      setup: null,
      hint: "No setup ran for this worktree: the repository has no .worktreeinclude or .codara/worktree.json, and the user set no setup command.",
    };
  }
  if (input.wait && !["succeeded", "failed", "stopped"].includes(status.state)) {
    const seconds = Math.min(Math.max(1, Math.floor(input.timeoutSeconds ?? 300)), SETUP_WAIT_MAX_SECONDS);
    // An agent that asked to wait also waits while the user decides on a
    // command that needs their approval.
    status = (await runner.waitFor(status.id, seconds * 1000, { throughApproval: true })) ?? status;
  }
  const lines = Math.min(Math.max(1, Math.floor(input.logLines ?? SETUP_LOG_LINES_DEFAULT)), SETUP_LOG_LINES_MAX);
  return { ...base, setup: runner.summary(status, await runner.tail(status.id, lines).catch(() => "")) };
}

// ── List ───────────────────────────────────────────────────────────────────

export async function listAgentWorktrees(
  caller: WorktreeCaller,
  input: { checkMerge?: boolean },
  deps: AgentWorktreeDeps,
): Promise<Record<string, unknown> | WorktreeRefusal> {
  const gate = await gateCaller(caller, deps, { mutation: false });
  if (isRefusal(gate)) return gate;
  const scope = await resolveWorktreeScope(caller, deps, gate.run);
  if (isRefusal(scope)) {
    // A coordinator in a plain folder still sees the worktrees it made.
    if (scope.code !== "WORKTREE_NOT_A_REPO") return scope;
    const elsewhere = await worktreesMadeElsewhere(await deps.loadState(), caller, null);
    return elsewhere.length ? { ok: true, repoCwd: null, worktrees: [], unmanaged: [], elsewhere } : scope;
  }
  const checkMerge = input.checkMerge === true;
  const registrations = await listWorktreeRegistrations(scope.repoCwd).catch(() => [] as WorktreeRegistration[]);
  const ctx = newContext(scope, caller, deps, gate.preferences, registrations);
  if (checkMerge) {
    try {
      ctx.mergedPullRequests = { list: await deps.github.listMergedPullRequests(scope.repoCwd, 100) };
    } catch (err) {
      ctx.mergedPullRequests = { error: cleanText(err instanceof Error ? err.message : String(err), 300) };
    }
  }
  const managed = await managedWorkspaces(scope);
  const items: Record<string, unknown>[] = new Array(managed.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < managed.length) {
      const index = cursor;
      cursor += 1;
      const workspace = managed[index];
      const verdict = await withTimeout(
        verifyRemovable(ctx, workspace, { checkMerge, fetch: checkMerge, scanProcesses: true }),
        LIST_ITEM_BUDGET_MS,
        null,
      );
      items[index] = verdict
        ? verdictItem(ctx, verdict)
        : {
            workspaceId: workspace.id,
            name: workspace.name,
            path: workspace.cwd,
            branch: workspace.copyBranch!.branch,
            merge: { status: "unknown" },
            removable: false,
            blockers: [],
            warnings: ["the check did not finish in time"],
          };
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, managed.length) }, worker));
  const managedPaths = new Set<string>();
  for (const workspace of managed) managedPaths.add(await realpathOrResolve(workspace.cwd));
  const unmanaged: Array<Record<string, unknown>> = [];
  for (const entry of registrations) {
    const real = await realpathOrResolve(entry.path);
    if (real === scope.repoCwd || managedPaths.has(real)) continue;
    unmanaged.push({
      path: entry.path,
      ...(entry.branch ? { branch: entry.branch.replace(/^refs\/heads\//, "") } : { detached: true }),
      head: entry.head,
    });
  }
  const elsewhere = await worktreesMadeElsewhere(scope.state, caller, scope.repoCwd);
  return {
    ok: true,
    repoCwd: scope.repoCwd,
    defaultBranch: await resolveDefaultBranch(scope.repoCwd),
    worktrees: items,
    unmanaged,
    ...(elsewhere.length ? { elsewhere } : {}),
  };
}

// Worktrees the caller made in other repositories than `repoCwd`, which
// setup and remove reach by workspaceId.
async function worktreesMadeElsewhere(
  state: AppState,
  caller: WorktreeCaller,
  repoCwd: string | null,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (const workspace of state.workspaces) {
    const copy = workspace.copyBranch;
    if (!copy || isRemotePath(copy.repoCwd) || !madeBy(workspace, caller)) continue;
    const repo = await realpathOrResolve(copy.repoCwd);
    if (repo === repoCwd) continue;
    out.push({ workspaceId: workspace.id, name: workspace.name, path: workspace.cwd, branch: copy.branch, repoCwd: repo });
  }
  return out;
}

// ── Remove ─────────────────────────────────────────────────────────────────

export interface RemoveWorktreeInput {
  /** Self-cleanup only. Never accepted as a worktree.remove tool argument. */
  mine?: boolean;
  workspaceId?: string;
  path?: string;
  target?: string;
  deleteBranch?: boolean;
  discardIgnoredFiles?: boolean;
  dryRun?: boolean;
}

// The newest recovery ref saved for a workspace: the latest day, and on that
// day the highest suffix (a removal cut short leaves the plain name, the next
// one of that day takes -2, ...).
// How to get a removed worktree back from its recovery ref: on its branch
// when the branch still holds the saved commit, a new branch when it is
// gone, and detached when the branch moved on (it is never reset).
async function recoverCommand(repo: string, path: string, branch: string, ref: string, oid: string): Promise<string> {
  const tip = await revParse(repo, `refs/heads/${branch}`);
  if (!tip) return `git -C ${repo} worktree add ${path} -b ${branch} ${ref}`;
  if (tip === oid) return `git -C ${repo} worktree add ${path} ${branch}`;
  return `git -C ${repo} worktree add --detach ${path} ${ref}`;
}

async function findRecoveryRef(repoCwd: string, workspaceId: string): Promise<{ ref: string; oid: string } | null> {
  const out = await readGitText(repoCwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    `${RECOVERY_REF_PREFIX}/`,
  ]);
  let best: { ref: string; oid: string; day: string; n: number } | null = null;
  for (const line of out.split(/\r?\n/)) {
    const [ref, oid] = line.trim().split(" ");
    if (!ref || !oid) continue;
    const [day, name] = ref.slice(RECOVERY_REF_PREFIX.length + 1).split("/");
    if (!day || !name?.startsWith(workspaceId)) continue;
    const rest = name.slice(workspaceId.length);
    const n = rest === "" ? 1 : /^-\d+$/.test(rest) ? Number(rest.slice(1)) : null;
    if (n === null) continue;
    if (!best || day > best.day || (day === best.day && n > best.n)) best = { ref, oid, day, n };
  }
  return best ? { ref: best.ref, oid: best.oid } : null;
}

export async function pruneRecoveryRefs(repoCwd: string, now: Date): Promise<void> {
  const out = await readGitText(repoCwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    `${RECOVERY_REF_PREFIX}/`,
  ]);
  const cutoff = now.getTime() - RECOVERY_REF_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const line of out.split(/\r?\n/)) {
    const [ref, oid] = line.trim().split(" ");
    if (!ref || !oid) continue;
    const date = ref.slice(RECOVERY_REF_PREFIX.length + 1).split("/")[0];
    // The name gives only the UTC day it was saved; counting from the end of
    // that day keeps a ref saved at 23:00 the full 30 days.
    const at = Date.parse(`${date}T00:00:00Z`) + 24 * 60 * 60 * 1000;
    if (!Number.isFinite(at) || at >= cutoff) continue;
    await runGit(repoCwd, ["update-ref", "-d", ref, oid]).catch(() => undefined);
  }
}

function mapRemoveError(message: string): WorktreeCode {
  if (/submodule/i.test(message)) return "WORKTREE_SUBMODULES";
  if (/uncommitted|modified or untracked|untracked files/i.test(message)) return "WORKTREE_DIRTY";
  if (/locked/i.test(message)) return "WORKTREE_LOCKED";
  if (/(unable to remove|permission denied|being used by another process|directory not empty|resource busy|EBUSY)/i.test(message)) {
    return "WORKTREE_BUSY";
  }
  return "WORKTREE_GIT_FAILED";
}

// Merged, and held back only by the open tab of the agent that made it: an
// agent never removes it on its own, but the user may, through the cleanup
// tool's approval (which a process scan that could not run does not stop:
// the user is the one deciding there).
const OWNED_BUT_MERGED_HINT =
  "it is merged and nothing else holds it: call codara_worktree_cleanup, then call it again with action:\"remove\" and this path; the user approves the removal in Codara";

async function refusalFromVerdict(ctx: VerifyContext, verdict: RemovalVerdict): Promise<WorktreeRefusal> {
  const code = verdict.blockers[0];
  const item = verdictItem(ctx, verdict);
  const ownedButMerged =
    verdict.mergeStatus === "merged" &&
    verdict.blockers.includes("WORKTREE_OWNED_BY_LIVE_AGENT") &&
    verdict.blockers.every((blocker) => blocker === "WORKTREE_OWNED_BY_LIVE_AGENT" || blocker === "WORKTREE_USAGE_UNKNOWN");
  const contained = Array.isArray(verdict.details.containedIn) ? (verdict.details.containedIn as string[]) : [];
  // Naming the branch it merged into helps only when that is not the target already judged.
  const mergedInto = verdict.details.mergedInto as { branch: string; pullRequest: { number: number } } | undefined;
  const otherBranch =
    mergedInto && mergedInto.branch !== verdict.target && `origin/${mergedInto.branch}` !== verdict.target ? mergedInto : undefined;
  const defaultTarget = code === "WORKTREE_TARGET_NOT_FOUND" ? await resolveMergeDefaultBranch(ctx.scope.repoCwd) : null;
  const dynamic: { hint?: string; retryWith?: Record<string, unknown> } = {};
  if (ownedButMerged) dynamic.hint = OWNED_BUT_MERGED_HINT;
  else if (
    code === "WORKTREE_DIRTY" &&
    Array.isArray(verdict.details.untrackedCaches) &&
    verdict.blockers.length === 1
  ) {
    dynamic.hint = `these are cache folders git does not ignore: delete them or add them to .gitignore, then retry (${(verdict.details.untrackedCaches as string[]).join(", ")})`;
  } else if (code === "WORKTREE_IGNORED_FILES") dynamic.retryWith = { discardIgnoredFiles: true };
  else if (code === "WORKTREE_NOT_MERGED") {
    if (otherBranch) {
      // No retryWith: that branch may itself be an open pull request's, and
      // removing the worktree would then leave the work only there.
      dynamic.hint = `pull request #${otherBranch.pullRequest.number} merged this exact commit into ${otherBranch.branch}, not ${verdict.target}: if ${otherBranch.branch} is itself merged or is where the work belongs, pass target:"${otherBranch.branch}"; otherwise merge ${otherBranch.branch} first`;
    } else if (contained.length) {
      dynamic.retryWith = { target: contained[0] };
      dynamic.hint = `its commits are already in ${contained[0]}: pass target:"${contained[0]}" if that is where the work was merged; otherwise push it and merge its PR into ${verdict.target}`;
    } else {
      dynamic.hint = `merge its PR into ${verdict.target} (or pass target:<branch> if it was merged into another branch), or ask the user to delete it from the workspace rail`;
    }
  } else if (code === "WORKTREE_TARGET_NOT_FOUND" && defaultTarget && defaultTarget !== verdict.target) {
    dynamic.retryWith = { target: defaultTarget };
  } else if (code === "WORKTREE_DETACHED_HEAD" || code === "WORKTREE_BRANCH_MISMATCH") {
    dynamic.hint = `run git -C ${shellQuote(verdict.path)} switch ${shellQuote(verdict.branch)} to put it back on its branch, then retry`;
  }
  return refusal(code, blockerMessage(verdict, code), {
    ...dynamic,
    blockers: verdict.blockers,
    workspaceId: verdict.workspace.id,
    path: verdict.path,
    branch: verdict.branch,
    ...(verdict.tip ? { tip: verdict.tip } : {}),
    ...(verdict.target ? { target: verdict.target } : {}),
    merge: item.merge,
    dirty: verdict.dirty,
    running: verdict.running,
    ...(Object.keys(verdict.details).length ? { details: verdict.details } : {}),
    ...(verdict.warnings.length ? { warnings: verdict.warnings } : {}),
  });
}

// A retried removal answers with the first result. Keyed by repository too,
// so a caller in another repository learns nothing about this one.
const recentRemovals = new Map<string, Record<string, unknown>>();
// Which repository a removed worktree was in and who made it, so its maker
// retrying from another workspace (resolveWorktreeScope's repoOf) reaches
// the entry above instead of its own folder's repository.
const removedRepos = new Map<string, { repoCwd: string; createdBy: NonNullable<Workspace["copyBranch"]>["createdBy"] }>();

function removalKey(repoCwd: string, workspaceId: string): string {
  return `${repoCwd}\0${workspaceId}`;
}

function rememberRemoval(repoCwd: string, workspace: Workspace, result: Record<string, unknown>): void {
  if (recentRemovals.size >= 200) {
    const first = recentRemovals.keys().next().value;
    if (first !== undefined) recentRemovals.delete(first);
  }
  if (removedRepos.size >= 200) {
    const first = removedRepos.keys().next().value;
    if (first !== undefined) removedRepos.delete(first);
  }
  recentRemovals.set(removalKey(repoCwd, workspace.id), result);
  removedRepos.set(workspace.id, { repoCwd, createdBy: workspace.copyBranch?.createdBy });
}

/** One path per answer, including a failed check in the middle of a batch. */
export async function cleanupOwnWorktree(
  caller: WorktreeCaller,
  path: string,
  dryRun: boolean,
  deps: AgentWorktreeDeps,
): Promise<Record<string, unknown>> {
  const outcome = await removeAgentWorktree(caller, { path, mine: true, dryRun }, deps)
    .catch((err) => refusal("WORKTREE_GIT_FAILED", errorText(err)));
  if (!isRefusal(outcome)) {
    if (dryRun) return { path, dryRun, wouldRemove: outcome.wouldRemove === true, branch: outcome.branch, merge: outcome.merge };
    return { path, ...outcome };
  }
  const { SELF_CLEANUP_NEXT } = await import("./worktree-cleanup/ownership");
  return {
    path,
    skipped: true,
    ...(dryRun ? { dryRun, wouldRemove: false } : {}),
    code: outcome.code,
    blockers: outcome.blockers ?? [outcome.code],
    reason: outcome.error,
    next: SELF_CLEANUP_NEXT[outcome.code] ?? WORKTREE_HINTS[outcome.code] ?? "Leave this checkout in place for review.",
  };
}

export async function removeAgentWorktree(
  caller: WorktreeCaller,
  input: RemoveWorktreeInput,
  deps: AgentWorktreeDeps,
): Promise<Record<string, unknown> | WorktreeRefusal> {
  const gate = await gateCaller(caller, deps, { mutation: true });
  if (isRefusal(gate)) {
    await auditRefusal(deps, caller, gate, input);
    return gate;
  }
  const scope = await resolveWorktreeScope(caller, deps, gate.run, {
    repoOf: input.workspaceId,
    repoOfPath: input.path,
  });
  if (isRefusal(scope)) {
    await auditRefusal(deps, caller, scope, input);
    return scope;
  }
  const managed = await managedWorkspaces(scope);
  let workspace: Workspace | undefined;
  if (input.mine) {
    // Never follow a caller-supplied link or a path containing ".." to a
    // different folder. The creator was given the exact stored path.
    workspace = managed.find((candidate) => candidate.cwd === input.path);
  } else if (input.workspaceId) {
    workspace = managed.find((candidate) => candidate.id === input.workspaceId);
  } else if (input.path) {
    const wanted = await realpathOrResolve(input.path);
    for (const candidate of managed) {
      if ((await realpathOrResolve(candidate.cwd)) === wanted || resolve(candidate.cwd) === resolve(input.path)) {
        workspace = candidate;
        break;
      }
    }
  }
  if (!workspace && input.mine) {
    const notFound = refusal("WORKTREE_NOT_FOUND");
    await auditRefusal(deps, caller, notFound, input, scope.repoCwd);
    return notFound;
  }
  if (!workspace) {
    const id = input.workspaceId;
    const remembered = id ? recentRemovals.get(removalKey(scope.repoCwd, id)) : undefined;
    const recovery = id ? await findRecoveryRef(scope.repoCwd, id) : null;
    if (remembered) {
      // A later attempt, even a failed one, may have saved a newer ref than
      // the remembered result names: the newest save is the answer.
      const newer = recovery && recovery.ref !== remembered.recoveryRef ? recovery : null;
      return {
        ...remembered,
        alreadyRemoved: true,
        removed: false,
        ...(newer
          ? {
              recoveryRef: newer.ref,
              verifiedCommit: newer.oid,
              recoverWith: await recoverCommand(scope.repoCwd, String(remembered.path), String(remembered.branch), newer.ref, newer.oid),
            }
          : {}),
      };
    }
    if (id && recovery) {
      return {
        ok: true,
        removed: false,
        alreadyRemoved: true,
        workspaceId: id,
        recoveryRef: recovery.ref,
        verifiedCommit: recovery.oid,
      };
    }
    // A path in the managed folder that is gone from disk, from git's list and
    // from the rail has nothing left to remove: asking again is not an error.
    if (input.path && isAbsolute(input.path)) {
      const wanted = resolve(input.path);
      const absent = await fsp.lstat(wanted).then(
        () => false,
        (err: NodeJS.ErrnoException) => err?.code === "ENOENT" || err?.code === "ENOTDIR",
      );
      if (absent && (await sameFolder(dirname(wanted), scope.root))) {
        const listed = await listWorktreeRegistrations(scope.repoCwd).catch(() => null);
        if (listed && !listed.some((entry) => resolve(entry.path) === wanted)) {
          return { ok: true, removed: false, alreadyRemoved: true, path: wanted };
        }
      }
    }
    const notFound = refusal("WORKTREE_NOT_FOUND");
    await auditRefusal(deps, caller, notFound, input, scope.repoCwd);
    return notFound;
  }

  const registrations = await listWorktreeRegistrations(scope.repoCwd).catch(() => [] as WorktreeRegistration[]);
  const ctx = newContext(scope, caller, deps, gate.preferences, registrations);
  const verdict = await verifyRemovable(ctx, workspace, {
    mine: input.mine,
    checkMerge: true,
    fetch: true,
    scanProcesses: true,
    ...(input.target ? { target: input.target } : {}),
    discardIgnoredFiles: input.discardIgnoredFiles === true,
  });
  const auditBase = {
    action: "remove" as const,
    caller,
    repo: scope.repoCwd,
    workspaceId: workspace.id,
    path: workspace.cwd,
    branch: workspace.copyBranch!.branch,
    tip: verdict.tip,
    target: verdict.target,
    proof: verdict.proof ?? null,
    givenUp: verdict.givenUp ? { pr: verdict.givenUp.pullRequest.number, remoteCommit: verdict.givenUp.remoteCommit } : null,
    blockers: verdict.blockers,
  };
  if (input.dryRun) {
    if (input.mine && !verdict.blockers.length) {
      const mounted = await (deps.mountRefusal ?? mountRefusal)(workspace.cwd);
      if (mounted) {
        verdict.blockers.push("WORKTREE_MOUNT_INSIDE");
        verdict.details.reason = mounted;
      }
    }
    await deps.audit({ ...auditBase, outcome: "dry-run" }).catch(() => undefined);
    if (input.mine && verdict.blockers.length) {
      return { ...(await refusalFromVerdict(ctx, verdict)), dryRun: true, wouldRemove: false };
    }
    const item = verdictItem(ctx, verdict);
    return { ok: true, dryRun: true, wouldRemove: item.removable === true, ...item };
  }
  if (verdict.blockers.length) {
    await deps.audit({ ...auditBase, outcome: "refused", code: verdict.blockers[0] }).catch(() => undefined);
    return await refusalFromVerdict(ctx, verdict);
  }
  await deps.afterVerify?.();

  const target = workspace;
  const deleteBranchWanted = input.mine ? false : input.deleteBranch ?? target.copyBranch!.mode !== "checkout";
  let outcome: Record<string, unknown> | WorktreeRefusal;
  try {
    outcome = await withRepoLock(scope.repoCwd, () =>
      removeLocked(ctx, target, verdict, { ...input, deleteBranch: deleteBranchWanted }),
    );
  } catch (err) {
    if (err instanceof RepoLockTimeoutError) outcome = refusal("WORKTREE_REPO_BUSY");
    else throw err;
  }
  if (isRefusal(outcome)) {
    // Where the user's held links sit is kept, not only in the reply.
    const heldLinks = Array.isArray(outcome.heldLinks)
      ? { heldLinks: outcome.heldLinks as NonNullable<AgentWorktreeAuditEntry["heldLinks"]> }
      : {};
    await deps.audit({ ...auditBase, outcome: "refused", code: outcome.code, ...heldLinks }).catch(() => undefined);
    return outcome;
  }
  // A retry that saved a newer ref (only the branch was left) replaces what
  // a later retry is told, so it never reports the older commit.
  if (outcome.removed !== true && typeof outcome.recoveryRef === "string") {
    const before = recentRemovals.get(removalKey(scope.repoCwd, target.id));
    if (before) rememberRemoval(scope.repoCwd, target, { ...before, ...outcome, removed: true, alreadyRemoved: false });
  }
  if (outcome.removed === true) {
    rememberRemoval(scope.repoCwd, target, outcome);
    deps.sendAgentEvent({
      kind: "removed",
      workspaceId: target.id,
      name: target.name,
      branch: target.copyBranch!.branch,
      client: caller.client,
      ...(verdict.pullRequest ? { pullRequest: verdict.pullRequest } : {}),
    });
  }
  await deps
    .audit({
      ...auditBase,
      outcome: "removed",
      recoveryRef: typeof outcome.recoveryRef === "string" ? outcome.recoveryRef : null,
      ...(Array.isArray(outcome.links) ? { links: outcome.links as NonNullable<AgentWorktreeAuditEntry["links"]> } : {}),
    })
    .catch(() => undefined);
  return outcome;
}

async function auditRefusal(
  deps: AgentWorktreeDeps,
  caller: WorktreeCaller,
  result: WorktreeRefusal,
  input: RemoveWorktreeInput,
  repo: string | null = null,
): Promise<void> {
  await deps
    .audit({
      action: "remove",
      outcome: input.dryRun ? "dry-run" : "refused",
      code: result.code,
      caller,
      repo,
      workspaceId: input.workspaceId ?? null,
      path: input.path ?? null,
      blockers: [result.code],
    })
    .catch(() => undefined);
}

// The last check, on the folder moved aside where nothing new can open it
// by its path: the same files and HEAD as before the checks, and nothing
// using it under either name. A reason puts it back.
async function changedWhileAside(
  ctx: VerifyContext,
  workspace: Workspace,
  realBefore: string,
  aside: string,
  before: string,
  mine: boolean,
): Promise<string | null> {
  const { deps } = ctx;
  const regenerable = fingerprintRegenerable(aside, regenerableExtra(ctx, workspace));
  if ((await worktreeFingerprint(aside, undefined, regenerable)) !== before) {
    return "it changed while it was being removed, so it was put back";
  }
  const realAside = await realpathOrResolve(aside);
  const fresh: VerifyContext = {
    ...ctx,
    runs: deps.listRuns().catch(() => null),
    rendererTerminals: deps.listRendererTerminals().catch(() => null),
  };
  // The maker's quiet tab with its shell inside was judged by the check.
  const owner = workspace.copyBranch?.createdBy?.paneId;
  const ownerIdle = owner !== undefined && owner !== ctx.caller.paneId && (deps.paneIdleMs?.(owner) ?? -1) >= MAKER_IDLE_MS;
  const ownerPid = ownerIdle ? (deps.sessionPid?.(owner!) ?? null) : null;
  const panes = [
    ...(await panesUsing(fresh, workspace, workspace.cwd, realBefore)),
    ...(await panesUsing(fresh, workspace, aside, realAside)),
  ].filter((id) => !(ownerIdle && id === owner));
  const runs = [...(await runsUsing(fresh, workspace, realBefore)), ...(await runsUsing(fresh, workspace, realAside))];
  if (panes.length || runs.length) return "a terminal or run started in it while it was being removed, so it was put back";
  const held = await deps.workspaceHeld(workspace.id, [...new Set([workspace.cwd, realBefore, aside])]).catch(() => null);
  if (held !== false) return "a tab of it was opened while it was being removed, or the window did not answer, so it was put back";
  const processes = await deps.processesUnderCwd(realAside).catch(() => null);
  if (processes?.some((entry) => !(ownerPid !== null && entry.pid === ownerPid))) return "a process runs in it, so it was put back";
  if (processUsageUnknown(processes) && (mine || process.platform !== "win32")) {
    return "what runs in it could not be read, so it was put back; try again in a minute";
  }
  if (mine) {
    const { caller } = ctx;
    const { changedCheckout, otherWorkspaceUsing, studioUse } = await import("./worktree-cleanup/ownership");
    const state = await deps.loadState();
    const row = state.workspaces.find((candidate) => candidate.id === workspace.id);
    const changed = await changedCheckout(workspace, row, aside);
    if (changed) return changed;
    const busy = await studioUse(deps, workspace, [realBefore, realAside]);
    if (busy) return busy;
    if (state.activeWorkspaceId === workspace.id || await otherWorkspaceUsing(state, workspace, [realBefore, realAside])) {
      return "A workspace now uses this checkout. Studio put it back.";
    }
    if (!(await fresh.runs) || !(await fresh.rendererTerminals)) return "Studio could not recheck terminals and runs. It put the checkout back.";
    if (!caller.paneId || await deps.sessionKey?.(caller.paneId) !== caller.sessionKey) {
      return "The owning session changed. Studio put the checkout back.";
    }
  }
  return null;
}

async function removeLocked(
  ctx: VerifyContext,
  workspace: Workspace,
  verdict: RemovalVerdict,
  input: RemoveWorktreeInput & { deleteBranch: boolean },
): Promise<Record<string, unknown> | WorktreeRefusal> {
  const { deps, scope } = ctx;
  const repo = scope.repoCwd;
  const branch = workspace.copyBranch!.branch;
  let removedLinks: Array<{ path: string; text: string }> = [];
  const latestState = await deps.loadState();
  // A removal Studio did not finish may have left a folder aside: it goes
  // back first, and the unlocked check, which may have seen it gone, is
  // not trusted then. One that cannot go back blocks this removal.
  const aside = await restoreAsideWorktrees(repo);
  if (aside.restored.length || aside.stuck.length) {
    return refusal(
      "WORKTREE_CHANGED",
      aside.stuck.length
        ? `an earlier removal left a folder aside that could not be put back: ${aside.stuck.join(", ")}`
        : "an earlier removal left a folder aside and it was put back; check again",
      { workspaceId: workspace.id },
    );
  }
  const stillListed = latestState.workspaces.find((candidate) => candidate.id === workspace.id);
  if (!stillListed) {
    return { ok: true, removed: false, alreadyRemoved: true, workspaceId: workspace.id, path: workspace.cwd, branch };
  }
  if (input.mine) {
    const { changedCheckout } = await import("./worktree-cleanup/ownership");
    const changed = await changedCheckout(workspace, stillListed);
    if (changed) return refusal("WORKTREE_CHANGED", changed);
  }
  // The row asked for must still be the only one at its folder: another row
  // there (a new worktree made in the folder of one removed outside Studio)
  // would have its worktree judged, and deleted, in this row's name.
  for (const other of latestState.workspaces) {
    if (other.id === workspace.id || other.remote || !other.cwd) continue;
    if (await sameFolder(other.cwd, stillListed.cwd)) {
      return refusal("WORKTREE_CHANGED", `another workspace (${other.name}) now uses this folder; nothing was removed`, {
        workspaceId: workspace.id,
      });
    }
  }
  const warnings = [...verdict.warnings];
  let recoveryRef: string | null = null;
  // The commit `recoveryRef` holds, when the removal saved one without a
  // verified tip of its own (only the branch was left).
  let savedTip: string | null = null;
  let branchDeleted = false;
  let branchKept: string | null = null;
  let archived = undefined as { path: string; files: number; bytes: number } | undefined;

  if (!verdict.alreadyRemoved) {
    // The decisive checks again, against the refs already fetched, so a
    // commit, edit or new terminal since the unlocked check cannot slip by.
    // Taken before the checks, so whatever is written after them shows once
    // the folder is moved aside.
    const regenerable = fingerprintRegenerable(workspace.cwd, regenerableExtra(ctx, stillListed));
    const before = await worktreeFingerprint(workspace.cwd, undefined, regenerable).catch(() => null);
    if (before === null) {
      return refusal("WORKTREE_GIT_FAILED", "git could not read the worktree, so nothing was removed", {
        workspaceId: workspace.id,
      });
    }
    const realBefore = await realpathOrResolve(workspace.cwd);
    const recheckCtx: VerifyContext = {
      ...ctx,
      registrations: await listWorktreeRegistrations(repo).catch(() => [] as WorktreeRegistration[]),
      scope: { ...scope, state: latestState },
      runs: deps.listRuns().catch(() => null),
      rendererTerminals: deps.listRendererTerminals().catch(() => null),
    };
    const again = await verifyRemovable(recheckCtx, stillListed, {
      mine: input.mine,
      checkMerge: true,
      fetch: false,
      // A process started while the removal waited for the lock counts.
      scanProcesses: true,
      ...(input.target ? { target: input.target } : {}),
      discardIgnoredFiles: input.discardIgnoredFiles === true,
      pinned: {
        targetCommit: verdict.targetCommit!,
        ...(verdict.proof === "pull-request" ? { pullRequestTip: verdict.tip! } : {}),
        ...(verdict.givenUp ? { givenUp: verdict.givenUp } : {}),
      },
    });
    if (again.blockers.length || again.tip !== verdict.tip || !(again.proof || (verdict.givenUp && again.givenUp))) {
      const reason = input.mine && again.blockers.length ? blockerMessage(again, again.blockers[0]) : undefined;
      return refusal("WORKTREE_CHANGED", reason, {
        workspaceId: workspace.id,
        ...(again.blockers.length ? { blockers: again.blockers } : {}),
      });
    }

    // Before anything is copied or deleted: git would delete through a mount.
    const mounted = await (deps.mountRefusal ?? mountRefusal)(workspace.cwd);
    if (mounted) return refusal("WORKTREE_MOUNT_INSIDE", mounted, { workspaceId: workspace.id });

    recoveryRef = await saveRecoveryRef(repo, `${RECOVERY_REF_PREFIX}/${dateStamp(deps.now())}/${workspace.id}`, verdict.tip!);
    if (!recoveryRef) {
      return refusal("WORKTREE_GIT_FAILED", "could not save the recovery ref, so nothing was removed", {
        workspaceId: workspace.id,
      });
    }
    // Copied from the folder moved aside, after its last check: nothing new
    // can be written there by its path, so the copy is what git deletes.
    const archiveRoot = again.archive.length ? deps.archiveRoot?.() : undefined;
    let archiveError = null as string | null;
    const archiveFrom = async (aside: string): Promise<string | null> => {
      if (!archiveRoot) return null;
      try {
        const done = await archiveIgnoredFiles({
          worktree: aside,
          entries: again.archive,
          root: archiveRoot,
          repoName: basename(repo),
          branch: verdict.switched?.branch ?? branch,
          now: deps.now(),
        });
        archived = { path: done.dir, files: done.files, bytes: done.bytes };
        // A file written or a program started while the copy ran is in
        // neither the copy nor the check: all of it is checked again.
        const changed = await changedWhileAside(recheckCtx, stillListed, realBefore, aside, before, false);
        if (changed) {
          archived = undefined;
          await fsp.rm(done.dir, { recursive: true, force: true }).catch(() => undefined);
          return changed;
        }
        return null;
      } catch (err) {
        archiveError = `${WORKTREE_MESSAGES.WORKTREE_ARCHIVE_FAILED}: ${cleanText(errorText(err), 200)}`;
        return archiveError;
      }
    };
    // No onBusy hook: Codara never kills anything on an agent's behalf.
    const removed = await removeCopyWorktree({
      repoCwd: repo,
      worktreePath: workspace.cwd,
      branch,
      force: false,
      deleteBranch: false,
      removeOrphanDir: false,
      aside: {
        recheck: async (aside) =>
          (await changedWhileAside(recheckCtx, stillListed, realBefore, aside, before, input.mine === true)) ?? archiveFrom(aside),
      },
    });
    // Held links are listed apart from the message, which may be cut.
    const heldLinks = !removed.ok && removed.held?.length ? { heldLinks: removed.held } : {};
    if (!removed.ok && archiveError) {
      return refusal("WORKTREE_ARCHIVE_FAILED", archiveError, { workspaceId: workspace.id, recoveryRef, ...heldLinks });
    }
    if (!removed.ok && removed.changed) {
      return refusal("WORKTREE_CHANGED", removed.error, { workspaceId: workspace.id, recoveryRef, ...heldLinks });
    }
    if (!removed.ok) {
      // The recovery ref stays. git deletes files before it gives up on one
      // it cannot delete, and drops the registration even then, so the ref
      // may be the only copy of the last commit left. It expires like the
      // others.
      return refusal(mapRemoveError(removed.error), removed.error, {
        workspaceId: workspace.id,
        path: workspace.cwd,
        recoveryRef,
        ...heldLinks,
      });
    }
    // The user's own node_modules links went with it: what each read is
    // said, and kept in the audit log.
    removedLinks = removed.links ?? [];
    for (const link of removedLinks) warnings.push(`the link ${link.path} (to ${cleanText(link.text, 200)}) went with it`);
  } else {
    const dropped = await dropMissingWorktreeRegistration(repo, workspace.cwd);
    if (!dropped.ok) warnings.push(`the stale worktree registration was kept: ${cleanText(dropped.error, 200)}`);
  }

  // The branch whose tip was verified: the one checked out, when the agent
  // switched away from the recorded one.
  const ownBranch = verdict.switched?.branch ?? branch;
  let recordedOutcome: { branch: string; deleted: boolean; keptReason?: string; recoveryRef?: string } | null = null;
  if (input.deleteBranch) {
    const currentTip = await revParse(repo, `refs/heads/${ownBranch}`);
    if (!currentTip) {
      branchKept = verdict.alreadyRemoved ? null : "BRANCH_MISSING";
    } else if (verdict.givenUp) {
      // Not merged: the branch stays, beside its copy on the remote.
      branchKept = "NOT_MERGED";
    } else if (!verdict.alreadyRemoved && currentTip !== verdict.tip) {
      branchKept = "BRANCH_MOVED";
    } else {
      let provenTip = verdict.alreadyRemoved ? null : verdict.tip;
      if (verdict.alreadyRemoved) {
        // Only the branch is left: delete it only when its current tip is
        // itself merged.
        const recordedBase = workspace.copyBranch!.baseBranch;
        // Never HEAD or the main checkout's branch: detached at this tip, it
        // would prove the branch merged. No default branch keeps it.
        const baseName =
          recordedBase && recordedBase !== "HEAD" ? recordedBase : await resolveMergeDefaultBranch(repo);
        const target = input.target?.trim()
          ? await resolveExplicitTarget(ctx, input.target, branch, recordedBase)
          : baseName
            ? await resolveTarget(ctx, baseName)
            : { name: "origin/HEAD", commit: null };
        if (target.commit) {
          const merged =
            (await isAncestor(repo, currentTip, target.commit)) ||
            (await contentInTarget(repo, currentTip, target.commit)) === true;
          if (merged) provenTip = currentTip;
        }
        if (!provenTip) branchKept = "NOT_MERGED";
      }
      if (provenTip && !recoveryRef) {
        // An earlier removal of this worktree cut short today may hold the
        // plain name with an older commit; the branch goes only once its own
        // tip is saved.
        recoveryRef = await saveRecoveryRef(repo, `${RECOVERY_REF_PREFIX}/${dateStamp(deps.now())}/${workspace.id}`, provenTip);
        if (recoveryRef) savedTip = provenTip;
        else {
          branchKept = "RECOVERY_REF_FAILED";
          provenTip = null;
        }
      }
      if (provenTip) {
        const deleted = await deleteBranchIfAt(repo, ownBranch, provenTip);
        if (deleted.ok) branchDeleted = true;
        else branchKept = deleted.reason;
      }
    }
    if (branchKept && branchKept !== "BRANCH_MISSING") {
      warnings.push(`branch '${ownBranch}' was kept (${branchKept})`);
    }
    if (verdict.switched) {
      // The recorded branch goes only when its own tip was proven merged and
      // it has not moved since (compare-and-delete).
      const { recordedTip, recordedMerged } = verdict.switched;
      if (!recordedTip) recordedOutcome = { branch, deleted: false, keptReason: "BRANCH_MISSING" };
      else if (!recordedMerged) recordedOutcome = { branch, deleted: false, keptReason: "NOT_MERGED" };
      else {
        // Its tip saved first, as for the branch checked out; a name of its
        // own, so the worktree's recovery ref stays the one to restore from.
        const saved = await saveRecoveryRef(repo, `${RECOVERY_REF_PREFIX}/${dateStamp(deps.now())}/${workspace.id}-recorded`, recordedTip);
        if (!saved) recordedOutcome = { branch, deleted: false, keptReason: "RECOVERY_REF_FAILED" };
        else {
          const deleted = await deleteBranchIfAt(repo, branch, recordedTip);
          recordedOutcome = deleted.ok
            ? { branch, deleted: true, recoveryRef: saved }
            : { branch, deleted: false, keptReason: deleted.reason };
        }
      }
      if (recordedOutcome.keptReason && recordedOutcome.keptReason !== "BRANCH_MISSING") {
        warnings.push(`branch '${branch}' was kept (${recordedOutcome.keptReason})`);
      }
    }
  }

  if (verdict.alreadyRemoved && !recoveryRef) {
    // An earlier attempt could not drop the row: the ref it saved is what is
    // left to recover from.
    const earlier = await findRecoveryRef(repo, workspace.id);
    if (earlier) {
      recoveryRef = earlier.ref;
      savedTip = earlier.oid;
    }
  }

  await pruneRecoveryRefs(repo, deps.now()).catch(() => undefined);

  try {
    const next = await deps.updateState((state) =>
      removeWorkspaceFromAppState(state, workspace.id, scope.parentWorkspace.id),
    );
    deps.publishState(next);
  } catch {
    warnings.push("state update failed; delete the rail row manually");
  }
  deps.invalidateGitCache(repo);

  const savedCommit = savedTip ?? verdict.tip;
  const recoverWith = recoveryRef && savedCommit ? await recoverCommand(repo, workspace.cwd, ownBranch, recoveryRef, savedCommit) : null;
  return {
    ok: true,
    removed: !verdict.alreadyRemoved,
    alreadyRemoved: verdict.alreadyRemoved,
    workspaceId: workspace.id,
    path: workspace.cwd,
    branch,
    branchDeleted,
    ...(branchKept ? { branchKeptReason: branchKept } : {}),
    // Switched to another branch: branchDeleted is about that one, and both are listed.
    ...(verdict.switched
      ? {
          checkedOutBranch: ownBranch,
          branches: [
            { branch: ownBranch, deleted: branchDeleted, ...(branchKept ? { keptReason: branchKept } : {}) },
            recordedOutcome ?? { branch, deleted: false, keptReason: "NOT_ASKED" },
          ],
        }
      : {}),
    ...(savedCommit ? { verifiedCommit: savedCommit } : {}),
    ...(verdict.proof ? { proof: verdict.proof } : {}),
    ...(verdict.target ? { target: verdict.target } : {}),
    ...(verdict.pullRequest ? { pullRequest: verdict.pullRequest } : {}),
    ...(verdict.givenUp
      ? { givenUp: { closedPullRequest: verdict.givenUp.pullRequest, remoteBranch: verdict.givenUp.remoteBranch } }
      : {}),
    ...(recoveryRef ? { recoveryRef } : {}),
    ...(recoverWith ? { recoverWith } : {}),
    ...(archived ? { archived } : {}),
    ...(removedLinks.length ? { links: removedLinks } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

// ── Process scan ───────────────────────────────────────────────────────────

// Processes whose working directory is the worktree or inside it, and on
// Linux those with a file open inside it (an editor, a tail -f, a server
// holding a log or a database). Codara's own process tree is excluded (its
// helpers, git children, the MCP servers) except below a terminal session,
// where the user's and agents' commands run. Best effort: null when the
// platform offers no scan or the listing timed out. When only the open-file
// part ran out of time or budget, the working-directory hits are kept and
// the result says `openFilesUnknown`: a caller that deletes must treat it as
// unknown (processUsageUnknown).
export async function scanProcessesUnderCwd(
  dir: string,
  options: ProcessScanOptions,
): Promise<ProcessUseList | null> {
  const found = await scanProcessesUnderCwds([dir], options);
  if (!found) return null;
  // Those whose folder could not be placed count here as uses too: this
  // list holds a folder, and before, a deleted folder's text matched it.
  // Not once the folder is gone: then they point into a deleted folder.
  const placed = found.get(dir) ?? [];
  const gone = await fsp.stat(dir).then(
    () => false,
    (err: NodeJS.ErrnoException) => err?.code === "ENOENT",
  );
  const unplaced = gone ? [] : (found.cwdUnknown?.get(dir) ?? []).filter((entry) => !placed.some((seen) => seen.pid === entry.pid));
  const list: ProcessUseList = [...placed, ...unplaced];
  if (found.openFilesUnknown) list.openFilesUnknown = true;
  return list;
}

export type ProcessUseList = ProcessUse[] & { openFilesUnknown?: boolean };
export type ProcessScan = Map<string, ProcessUse[]> & {
  openFilesUnknown?: boolean;
  /**
   * Linux: the user's own processes whose working directory could not be
   * placed (unreadable, or a folder deleted since), under each directory
   * they may be in. Only the worktree cleanup reads it, as a use it cannot
   * judge: never stopped, and the worktree stays.
   */
  cwdUnknown?: Map<string, ProcessUse[]>;
  /**
   * Linux: the user's own processes whose working directory cannot be read
   * at all (sandboxed or non-dumpable: a browser sandbox, ssh-agent). Nothing
   * places them in any folder, so they hold none; named here only.
   */
  cwdUnreadable?: ProcessUse[];
};

/** A cwd reading: the folders placed, and the user's processes whose folder could not be (with the link text when there was one). */
export type CwdReading = Map<number, string> & { unknown?: Map<number, string | null> };

/** True when a scan could not say everything that uses the folder: none ran, or its open-file part did not finish. */
export function processUsageUnknown(scan: { openFilesUnknown?: boolean } | null | undefined): boolean {
  return !scan || scan.openFilesUnknown === true;
}

export interface ProcessScanOptions {
  appPid: number;
  sessionPids: readonly number[];
  timeoutMs?: number;
  /** Open files read per scan; tests lower it to reach the cap. */
  openFileBudget?: number;
  /** Tests stand in for the system here. */
  readers?: Partial<ProcessScanReaders>;
}

export interface ProcessScanReaders {
  platform: NodeJS.Platform;
  list(): Promise<readonly { pid: number; parentPid: number; command: string }[] | null>;
  cwds(pids: number[]): Promise<CwdReading | null>;
  /** Linux: a /proc/<pid>/fd folder's entries, and one entry's target. */
  readdir(path: string): Promise<string[]>;
  readlink(path: string): Promise<string>;
}

// Open files read in one scan, across every process. Past it the scan
// cannot say what is open, so it answers "unknown" (null) as a timeout does.
export const OPEN_FILE_SCAN_MAX = 50_000;
const OPEN_FILE_SCAN_CONCURRENCY = 32;

const systemProcessScanReaders: ProcessScanReaders = {
  platform: process.platform,
  list: () => listProcessesWithCommands(0),
  cwds: (pids) => processCwds(pids),
  readdir: (path) => fsp.readdir(path),
  readlink: (path) => readlink(path),
};

// The paths each process has open, from /proc/<pid>/fd. A process that is
// gone or not ours (ENOENT, EACCES) has none we can see. Sockets, pipes and
// anonymous inodes are not paths. Null when the budget ran out.
export async function openPathsOf(
  pids: readonly number[],
  readers: Pick<ProcessScanReaders, "readdir" | "readlink">,
  budget = OPEN_FILE_SCAN_MAX,
  deadline = Number.POSITIVE_INFINITY,
): Promise<Map<number, string[]> | null> {
  const out = new Map<number, string[]>();
  let left = budget;
  for (let i = 0; i < pids.length; i += OPEN_FILE_SCAN_CONCURRENCY) {
    if (Date.now() > deadline) return null;
    const batch = pids.slice(i, i + OPEN_FILE_SCAN_CONCURRENCY);
    const fds = await Promise.all(batch.map((pid) => readers.readdir(`/proc/${pid}/fd`).catch(() => [] as string[])));
    const count = fds.reduce((sum, names) => sum + names.length, 0);
    if (count > left) return null;
    left -= count;
    const paths = await Promise.all(
      batch.map(async (pid, index) => {
        const targets = await Promise.all(
          fds[index].map((fd) => readers.readlink(`/proc/${pid}/fd/${fd}`).catch(() => null)),
        );
        return targets
          .filter((target): target is string => typeof target === "string" && target.startsWith("/"))
          .map((target) => target.replace(/ \(deleted\)$/, ""));
      }),
    );
    batch.forEach((pid, index) => {
      if (paths[index].length) out.set(pid, paths[index]);
    });
  }
  return out;
}

// The same scan for many directories from one process listing, so the
// worktree cleanup screen does not list every process once per worktree.
export async function scanProcessesUnderCwds(
  dirs: readonly string[],
  options: ProcessScanOptions,
): Promise<ProcessScan | null> {
  const readers: ProcessScanReaders = { ...systemProcessScanReaders, ...options.readers };
  if (readers.platform === "win32") return null;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const deadline = Date.now() + timeoutMs;
  // The listing and the working directories: without them nothing is known.
  const base = await withTimeout(
    (async () => {
      const listed = await readers.list();
      if (!listed) return null;
      const cwds = await readers.cwds(listed.map((entry) => entry.pid));
      return cwds ? { listed, cwds } : null;
    })().catch(() => null),
    timeoutMs,
    null,
  );
  if (!base) return null;
  const { listed, cwds } = base;
  const sessions = new Set(options.sessionPids);
  const appAncestors = new Set(processChainIn(listed, options.appPid) ?? [options.appPid]);
  const parentOf = new Map(listed.map((entry) => [entry.pid, entry.parentPid]));
  // Codara's own processes, the main one with them, are not counted
  // unless they run below a terminal session: walking up, a session
  // reached before the app counts it.
  const counted = listed.filter((entry) => {
    if (appAncestors.has(entry.pid)) return false;
    const seen = new Set<number>();
    for (let pid: number | undefined = entry.pid; pid !== undefined && pid > 0 && !seen.has(pid); pid = parentOf.get(pid)) {
      if (sessions.has(pid)) return true;
      if (pid === options.appPid) return false;
      seen.add(pid);
    }
    return true;
  });
  // Linux only: macOS would need lsof over every process, too slow here.
  // Past its budget or the time left, the open files are unknown but the
  // working-directory hits still stand.
  const open =
    readers.platform === "linux"
      ? await withTimeout(
          openPathsOf(
            counted.map((entry) => entry.pid),
            readers,
            options.openFileBudget ?? OPEN_FILE_SCAN_MAX,
            deadline,
          ).catch(() => null),
          Math.max(0, deadline - Date.now()),
          null,
        )
      : new Map<number, string[]>();
  const out: ProcessScan = new Map<string, ProcessUse[]>(dirs.map((dir) => [dir, []]));
  if (!open) out.openFilesUnknown = true;
  if (cwds.unknown?.size) {
    // Where it may be: under the link's text (a deleted folder's text still
    // starts with where it was). With no text at all, nothing places it.
    const unknown = new Map<string, ProcessUse[]>();
    const unreadable: ProcessUse[] = [];
    for (const entry of counted) {
      if (!cwds.unknown.has(entry.pid)) continue;
      const hint = cwds.unknown.get(entry.pid) ?? null;
      if (hint === null) {
        unreadable.push({ pid: entry.pid, command: cleanText(entry.command, 200) });
        continue;
      }
      const under = (dir: string) => {
        const rest = hint.slice(dir.length);
        // The folder itself, below it, or the folder deleted: never a
        // sibling whose name only starts the same ("wt 2", "wt-2").
        return hint.startsWith(dir) && (rest === "" || rest.startsWith("/") || rest === " (deleted)");
      };
      for (const dir of dirs.filter(under)) {
        const list = unknown.get(dir) ?? [];
        list.push({ pid: entry.pid, command: cleanText(entry.command, 200) });
        unknown.set(dir, list);
      }
    }
    if (unknown.size) out.cwdUnknown = unknown;
    if (unreadable.length) out.cwdUnreadable = unreadable;
  }
  for (const entry of counted) {
    const cwd = cwds.get(entry.pid);
    const paths = open?.get(entry.pid) ?? [];
    const inside = dirs.filter(
      (dir) => (cwd !== undefined && isAtOrUnder(cwd, dir)) || paths.some((path: string) => isAtOrUnder(path, dir)),
    );
    for (const dir of inside) out.get(dir)!.push({ pid: entry.pid, command: cleanText(entry.command, 200) });
  }
  return out;
}

function goneError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

/**
 * Linux: a process's working directory, placed only when the link's text
 * names that very folder (same device and inode). A folder deleted since
 * reads as some text that names nothing, or another folder: unknown, never
 * matched by its spelling. Null when the process is gone, or is another
 * user's (its folder is not readable, and it is not Codara's to stop).
 */
export async function linuxCwdOf(pid: number): Promise<{ cwd: string } | { unknown: string | null } | null> {
  const mine = async () => {
    const uid = process.getuid?.();
    const owner = await fsp.stat(`/proc/${pid}`).then((info) => info.uid, () => null);
    return owner !== null && owner === uid;
  };
  let text: string;
  try {
    text = await readlink(`/proc/${pid}/cwd`);
  } catch (err) {
    if (goneError(err)) return null;
    return (await mine()) ? { unknown: null } : null;
  }
  let here: import("node:fs").Stats;
  try {
    here = await fsp.stat(`/proc/${pid}/cwd`);
  } catch (err) {
    if (goneError(err) && !existsSync(`/proc/${pid}`)) return null;
    return (await mine()) ? { unknown: text } : null;
  }
  const named = await fsp.stat(text).catch(() => null);
  if (named && named.dev === here.dev && named.ino === here.ino) return { cwd: text };
  return (await mine()) ? { unknown: text } : null;
}

async function processCwds(pids: number[]): Promise<CwdReading | null> {
  if (process.platform === "linux") {
    const read = await Promise.all(pids.map(async (pid) => [pid, await linuxCwdOf(pid).catch(() => null)] as const));
    const out: CwdReading = new Map();
    const unknown = new Map<number, string | null>();
    for (const [pid, entry] of read) {
      if (!entry) continue;
      if ("cwd" in entry) out.set(pid, entry.cwd);
      else unknown.set(pid, entry.unknown);
    }
    if (unknown.size) out.unknown = unknown;
    return out;
  }
  if (process.platform !== "darwin") return null;
  return new Promise((done) => {
    execFile(
      "/usr/sbin/lsof",
      ["-a", "-d", "cwd", "-Fpn"],
      { timeout: 2_500, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        // Killed at the timeout, lsof leaves a partial list: unknown, not
        // "nothing runs there". (It exits 1 on processes it may not read;
        // that list is still whole.)
        if (error && (error.killed || error.signal)) {
          done(null);
          return;
        }
        if (!stdout) {
          done(error ? null : new Map());
          return;
        }
        const result = new Map<number, string>();
        let pid = 0;
        for (const field of stdout.split(/\r?\n/)) {
          if (/^p\d+$/.test(field)) pid = Number(field.slice(1));
          else if (pid && field.startsWith("n/")) result.set(pid, field.slice(1));
        }
        done(result);
      },
    );
  });
}

// ── Audit log ──────────────────────────────────────────────────────────────

const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;

// Append-only JSONL, mode 600, rotated once to `.1` at 5 MB. Entries carry
// ids, paths and outcomes only: never tokens or environment values.
export function createWorktreeAuditLog(
  file: string,
  options: { now?: () => Date; randomId?: () => string } = {},
): (entry: AgentWorktreeAuditEntry) => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  const now = options.now ?? (() => new Date());
  const randomId = options.randomId ?? randomUUID;
  return (entry) => {
    const line = JSON.stringify({
      id: `wta-${randomId()}`,
      ts: now().toISOString(),
      action: entry.action,
      outcome: entry.outcome,
      code: entry.code ?? null,
      caller: {
        client: cleanText(entry.caller.client, 40) || null,
        role: entry.caller.role,
        paneId: entry.caller.paneId ? cleanText(entry.caller.paneId, 120) : null,
        runId: entry.caller.runId ? cleanText(entry.caller.runId, 120) : null,
      },
      repo: entry.repo ? cleanText(entry.repo, 1_000) : null,
      workspaceId: entry.workspaceId ? cleanText(entry.workspaceId, 120) : null,
      path: entry.path ? cleanText(entry.path, 1_000) : null,
      branch: entry.branch ? cleanText(entry.branch, 200) : null,
      tip: entry.tip ?? null,
      target: entry.target ? cleanText(entry.target, 200) : null,
      proof: entry.proof ?? null,
      blockers: entry.blockers ?? [],
      recoveryRef: entry.recoveryRef ?? null,
      ...(entry.givenUp ? { givenUp: { pr: entry.givenUp.pr, remoteCommit: entry.givenUp.remoteCommit } } : {}),
      ...(entry.message ? { message: cleanText(entry.message, 300) } : {}),
      // Verbatim, every one: what a removed link read is the one record of it.
      ...(entry.links?.length ? { links: entry.links.map((link) => ({ path: link.path, text: link.text })) } : {}),
      ...(entry.heldLinks?.length ? { heldLinks: entry.heldLinks.map((link) => ({ path: link.path, held: link.held })) } : {}),
    });
    const write = chain.then(async () => {
      await fsp.mkdir(dirname(file), { recursive: true });
      const size = (await fsp.stat(file).catch(() => null))?.size ?? 0;
      if (size >= AUDIT_ROTATE_BYTES) await fsp.rename(file, `${file}.1`).catch(() => undefined);
      await fsp.appendFile(file, `${line}\n`, { mode: 0o600 });
      await fsp.chmod(file, 0o600).catch(() => undefined);
    });
    chain = write.catch(() => undefined);
    return write;
  };
}
