import { app } from "electron";
import path from "node:path";
import os from "node:os";
import { promises as fsp, realpathSync } from "node:fs";
import { isRemotePath } from "@shared/remote";
import type { PaneFolderAnswer } from "@shared/explorer-follow";
import { codaraHome } from "./codara-home";
import { claudeConfigDir } from "./orchestration/claude-paths";
import { defaultPersonalCodexHomeDir } from "./orchestration/codex-cli-account-profiles";

// Read-path allowlist for fs:* IPC handlers. Defence-in-depth only — if the
// renderer is compromised, this stops a hostile script from reading arbitrary
// files off the user's disk by limiting the surface to the active workspace
// roots plus a handful of well-known config dirs.
//
// Limitations (knowingly accepted for this quick-win):
//   * Does NOT follow symlinks. A workspace root containing a symlink that
//     points outside the allowlist would let a reader escape. The allowlist
//     is a coarse defence, not a security boundary; real isolation would
//     also need OS-level sandboxing.
//   * Only gates read primitives (fs:list, fs:listFiles, fs:readText,
//     fs:readEx, fs:addWatchRoot). Write/create/
//     delete handlers have a different attack surface and are untouched.
//
// The runs root narrows the symlink limitation above, because it is the one
// allowlisted directory whose contents are written by a semi-trusted process:
// run-store hands each worker attempt write access to its own attempt dir. A
// worker that planted a symlink there would otherwise turn every read primitive
// into a general filesystem reader. So reads under the runs root are
// additionally confined by REAL path — see assertAllowedReadPathResolved, which
// mirrors what run-store's readWorkerAttemptPrompt already does for its own
// narrow reader. HARDLINKS remain a residual gap there: a hardlink shares its
// target's inode and its path genuinely IS inside the runs tree, so no amount
// of path resolution can spot one. Closing that needs inode/device checks
// against an expected artifact set, which is out of scope for a coarse
// allowlist; the exposure is bounded because a worker that can create the
// hardlink can already read the target with its own tools.
//
// Two distinct lists, both consulted on every check:
//   * seededRoots — populated once at boot from spark-state.json before the
//     window is created. Survives every renderer push so FileTree/
//     ChatComposer's first fs:list (which fires before App.tsx's
//     ui:setAllowedRoots effect, because child effects run before parent
//     effects) can't trip the assertion just because the renderer hasn't
//     pushed yet.
//   * workspaceRoots — replaced by every ui:setAllowedRoots push. Reflects
//     the renderer's authoritative live set as workspaces are added/removed
//     at runtime.
// Either match grants access. The seed never shrinks; runtime removals
// don't revoke prior seed entries, which is fine for a defence-in-depth
// sandbox (no UI calls fs:* against removed workspaces anyway).

let seededRoots: string[] = [];
let workspaceRoots: string[] = [];

// Cache resolved root realpaths for 5 s so repeated ui:setAllowedRoots state
// syncs do not block the main loop with redundant realpathSync calls.
const REALPATH_CACHE_TTL_MS = 5_000;
const MAX_REALPATH_CACHE = 256;
const realSpellingCache = new Map<string, { at: number; paths: string[] }>();
const nativeSpellingCache = new Map<string, { at: number; paths: string[] }>();
let lastSeededInput: string[] | null = null;
let lastAllowedInput: string[] | null = null;

function rememberSpelling(
  cache: Map<string, { at: number; paths: string[] }>,
  key: string,
  paths: string[],
  now: number,
): void {
  cache.delete(key);
  cache.set(key, { at: now, paths });
  while (cache.size > MAX_REALPATH_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function sameStringList(a: readonly string[] | null, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeInputRoots(roots: string[]): string[] {
  return roots
    .filter((r): r is string => typeof r === "string" && r.length > 0)
    // ssh:// remote roots are not local filesystem paths: path.resolve would
    // turn them into garbage relative to cwd. Remote fs access is authorized
    // by its own remote-root check (see isAllowedReadPath), not this list.
    .filter((r) => !isRemotePath(r))
    .map((r) => path.resolve(r));
}

function resolveAll(resolvedInputs: string[], previousInputs: string[] | null): string[] {
  const now = Date.now();
  const prevSet = previousInputs ? new Set(previousInputs) : null;
  if (prevSet) {
    const nextSet = new Set(resolvedInputs);
    for (const oldRoot of prevSet) {
      if (!nextSet.has(oldRoot)) realSpellingCache.delete(oldRoot);
    }
  }
  return resolvedInputs.flatMap((r) => {
    const fresh = !prevSet || !prevSet.has(r);
    return withRealSpelling(r, now, fresh);
  });
}

// A root and its canonical spelling are the same folder, and callers that
// resolve symlinks first (the share offer, the verify gate) ask with the
// canonical one: on macOS /tmp and /var/folders live under /private. Adding the
// real path widens nothing; links inside a root are still not followed.
function withRealSpelling(root: string, now = Date.now(), bypassCache = false): string[] {
  if (!bypassCache) {
    const cached = realSpellingCache.get(root);
    if (cached && now - cached.at < REALPATH_CACHE_TTL_MS) return cached.paths;
  }
  let paths: string[];
  try {
    const real = realpathSync(root);
    paths = real === root ? [root] : [root, real];
  } catch {
    paths = [root];
  }
  rememberSpelling(realSpellingCache, root, paths, now);
  return paths;
}

export function setSeededRoots(roots: string[]): void {
  const normalized = normalizeInputRoots(roots);
  const now = Date.now();
  if (
    sameStringList(lastSeededInput, normalized) &&
    normalized.every((r) => {
      const cached = realSpellingCache.get(r);
      return cached !== undefined && now - cached.at < REALPATH_CACHE_TTL_MS;
    })
  ) {
    return;
  }
  seededRoots = resolveAll(normalized, lastSeededInput);
  lastSeededInput = normalized;
}

export function setAllowedRoots(roots: string[]): void {
  const normalized = normalizeInputRoots(roots);
  const now = Date.now();
  if (
    sameStringList(lastAllowedInput, normalized) &&
    normalized.every((r) => {
      const cached = realSpellingCache.get(r);
      return cached !== undefined && now - cached.at < REALPATH_CACHE_TTL_MS;
    })
  ) {
    return;
  }
  workspaceRoots = resolveAll(normalized, lastAllowedInput);
  lastAllowedInput = normalized;
}

// Single files outside every root that an agent opened in the editor for the
// user (codara_open_file), or the user picked in Quick Open. Main adds them
// after checking the file; the renderer cannot. Exact paths only, never their
// folders, and only for this run of the app. Each spelling keeps the real
// path it had when granted: a read refuses it once a link swapped in later
// (the file or a folder above it) points somewhere else.
const grantedFiles = new Map<string, string>();
const MAX_GRANTED_FILES = 512;

export function grantReadFile(file: string): void {
  if (typeof file !== "string" || file.length === 0 || isRemotePath(file)) return;
  const abs = path.resolve(file);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return;
  }
  grantResolvedFile(abs, real);
}

/**
 * The same grant for a caller that already resolved the real path off the main
 * thread: a file on a drive that stopped answering must not freeze the app in
 * a synchronous lookup here.
 */
export function grantResolvedFile(file: string, real: string): void {
  for (const spelling of new Set([path.resolve(file), real])) {
    grantedFiles.delete(spelling);
    if (grantedFiles.size >= MAX_GRANTED_FILES) grantedFiles.delete(grantedFiles.keys().next().value as string);
    grantedFiles.set(spelling, real);
  }
}

// Folders a terminal pane works in, outside every workspace root, that the
// user asked the Explorer to show (DESIGN.md, "Parent folders and agents
// elsewhere"). Main resolves the folder from the pane itself (its agent's last
// hook or its foreground process); the renderer only names the pane. Only for
// this run of the app, and a few at most (each folder may take two spellings).
const paneRoots: string[] = [];
const MAX_PANE_ROOTS = 32;

// On macOS and Windows a folder answers to any case, and the JS realpath keeps
// the case it was given: a refusal compared case-sensitively would let
// /users/me past the guard on /Users/me.
const foldsCase = () => process.platform === "darwin" || process.platform === "win32";

const holds = (outer: string, inner: string, fold = false): boolean => {
  const rel = fold ? path.relative(outer.toLowerCase(), inner.toLowerCase()) : path.relative(outer, inner);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

// The native realpath gives the case on disk (macOS) and long names (Windows 8.3).
function withNativeSpelling(root: string, allowCache = false): string[] {
  const now = Date.now();
  if (allowCache) {
    const cached = nativeSpellingCache.get(root);
    if (cached && now - cached.at < REALPATH_CACHE_TTL_MS) return cached.paths;
  }
  let paths: string[];
  try {
    const real = realpathSync.native(root);
    paths = real === root ? [root] : [root, real];
  } catch {
    paths = [root];
  }
  if (allowCache) rememberSpelling(nativeSpellingCache, root, paths, now);
  return paths;
}

/** The spellings to grant for `folder`, or null when it is refused. */
function paneFolderSpellings(folder: string): string[] | null {
  if (typeof folder !== "string" || !path.isAbsolute(folder) || isRemotePath(folder)) return null;
  const fold = foldsCase();
  const spellings = withNativeSpelling(path.resolve(folder));
  const codara = withNativeSpelling(path.resolve(codaraHome()), true);
  const guarded = [...withNativeSpelling(path.resolve(os.homedir()), true), ...codara];
  const worktrees = codara.map((dir) => path.join(dir, "worktrees"));
  for (const spelling of spellings) {
    if (path.parse(spelling).root.toLowerCase() === spelling.toLowerCase()) return null;
    if (guarded.some((dir) => holds(spelling, dir, fold))) return null;
    // The worktree exception matches exactly: only the refusals widen with case.
    const inWorktree = worktrees.some((dir) => spelling !== dir && holds(dir, spelling));
    if (codara.some((dir) => holds(dir, spelling, fold)) && !inWorktree) return null;
  }
  return spellings;
}

/**
 * Lets the Explorer read the folder a pane works in. Refuses, and returns
 * false for, a folder that is the file system root or holds the user's home
 * folder or the Codara home (a pane sitting in ~ must not open every file in
 * it), and any folder inside the Codara home but a worktree (its key and token
 * folders stay sealed), by either spelling and in any case where the file
 * system ignores case.
 */
export function grantPaneFolder(folder: string): boolean {
  const spellings = paneFolderSpellings(folder);
  if (!spellings) return false;
  for (const spelling of spellings) {
    const at = paneRoots.indexOf(spelling);
    if (at >= 0) paneRoots.splice(at, 1);
    if (paneRoots.length >= MAX_PANE_ROOTS) paneRoots.shift();
    paneRoots.push(spelling);
  }
  return true;
}

/**
 * Answers the Explorer's Show it for a pane main knows works in `cwd`, inside
 * repository `repo` (null when none). The folder offered is the repository,
 * else the pane's own folder when the repository is refused. Main grants it
 * only when it is the folder the row `named`; otherwise it answers with its
 * own choice ("moved") and grants nothing, so the row names that one first.
 */
export function showPaneFolder(cwd: string | null, repo: string | null, named: unknown): PaneFolderAnswer {
  if (!cwd || !path.isAbsolute(cwd) || isRemotePath(cwd)) return { status: "unknown", folder: null };
  const choice = repo && paneFolderSpellings(repo) ? path.resolve(repo) : paneFolderSpellings(cwd) ? path.resolve(cwd) : null;
  if (!choice) return { status: "refused", folder: null };
  if (typeof named !== "string" || !path.isAbsolute(named) || path.resolve(named) !== choice) return { status: "moved", folder: choice };
  return grantPaneFolder(choice) ? { status: "shown", folder: choice } : { status: "refused", folder: null };
}

function home(seg: string): string {
  return path.join(os.homedir(), seg);
}

// Computed once on first use — every entry derives from paths that are fixed
// for the process lifetime (homedir, userData, temp), and this runs on every
// fs:* IPC call.
let staticAllowedCache: string[] | null = null;

function staticAllowed(): string[] {
  staticAllowedCache ??= [
    claudeConfigDir(),
    defaultPersonalCodexHomeDir(),
    home(".cache/spark"),
    // Cora memory files (MEMORY.md and workspaces/<id>.md) open in ordinary
    // editor tabs, and they live outside every workspace root. Deliberately
    // scoped to the memory subdirectory only: the Codara home also holds
    // auth tokens (pi-agent/auth.json) AND the Remote Access key material
    // in remote/ (identity.json is the computer's private key; see
    // src/main/remote-access/) and the share key in share/ (see
    // src/main/share/identity.ts). Neither the home root, remote/ nor share/
    // may EVER be allowlisted here.
    path.join(codaraHome(), "memory"),
    // Run artifacts (worker stdout/raw logs, prompts, final reports under
    // runs/<runId>/...) are rendered by the automations live feed, the Runs
    // inspector, and the worker peek panes via fs:readTextTail/fs:readText.
    // Scoped to the runs subdirectory for the same reason memory is: the
    // sensitive siblings (pi-agent/auth.json, remote/) stay sealed.
    path.join(codaraHome(), "runs"),
    app.getPath("userData"),
    app.getPath("temp"),
  ].flatMap((p) => withRealSpelling(path.resolve(p)));
  return staticAllowedCache;
}

// Allow an exact root match AND any descendant. path.relative returns "" for an
// exact match and a relative path starting with ".." when `abs` lies outside
// `root`. Anything else (a plain relative segment) means `abs` is inside `root`.
// Deliberately NOT a string prefix test: "<root>-evil" starts with "<root>" but
// is a sibling, not a descendant.
function isInside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isAllowedReadPath(target: string): boolean {
  if (typeof target !== "string" || target.length === 0) return false;
  // Remote (ssh://) paths bypass the local-path allowlist entirely — they are
  // gated per-host by the remote fs layer, and path.resolve/relative below are
  // meaningless for a virtual path. Any ssh:// target that reaches a fs:*
  // handler was routed there for an active remote workspace.
  if (isRemotePath(target)) return true;
  const abs = path.resolve(target);
  return grantedFiles.has(abs) || insideAllowedRoot(abs);
}

/** True when `target` is an open workspace folder or below one (not the static config folders). */
export function isInsideWorkspaceRoot(target: string): boolean {
  if (typeof target !== "string" || target.length === 0 || isRemotePath(target)) return false;
  const abs = path.resolve(target);
  return [...seededRoots, ...workspaceRoots].some((root) => isInside(root, abs));
}

function insideAllowedRoot(abs: string): boolean {
  const roots = [...seededRoots, ...workspaceRoots, ...paneRoots, ...staticAllowed()];
  return roots.some((root) => isInside(root, abs));
}

export function assertAllowedReadPath(target: string): void {
  if (!isAllowedReadPath(target)) {
    throw new Error(`Path not allowed: ${target}`);
  }
}

let runsRootCache: string | null = null;
function runsRoot(): string {
  runsRootCache ??= path.resolve(path.join(codaraHome(), "runs"));
  return runsRootCache;
}

// The deepest ancestor of `abs` that exists on disk, with symlinks resolved. A
// path component that does not exist cannot BE a symlink, so resolving the
// deepest existing ancestor catches every planted link without requiring the
// target itself to exist (a log tail can start one tick before its file does).
async function realpathDeepestExisting(abs: string): Promise<string> {
  let current = abs;
  for (;;) {
    try {
      return await fsp.realpath(current);
    } catch {
      const parent = path.dirname(current);
      // Reached the filesystem root without resolving anything: nothing on this
      // path exists, so there is no link to follow and the lexical answer holds.
      if (parent === current) return abs;
      current = parent;
    }
  }
}

/**
 * The read gate for handlers that actually open a path. Runs the lexical
 * allowlist check first (unchanged, fail-fast), then — for targets under the
 * runs root only — re-checks containment against the REAL path so a SYMLINK
 * planted by a worker cannot read out of the run tree. Hardlinks are not
 * covered (see the header). Non-runs paths cost one realpath of the runs root
 * and are otherwise checked exactly as before.
 *
 * Like every path-based check this is TOCTOU-racy against a process that can
 * plant a link between the check and the open; it closes the standing hole, not
 * the race, and the sandbox remains defence-in-depth rather than a boundary.
 */
export async function assertAllowedReadPathResolved(target: string): Promise<void> {
  assertAllowedReadPath(target);
  if (isRemotePath(target)) return;
  const abs = path.resolve(target);
  const grantedReal = grantedFiles.get(abs);
  if (grantedReal !== undefined && !insideAllowedRoot(abs)) {
    let real: string | null = null;
    try {
      real = await fsp.realpath(abs);
    } catch {
      real = null;
    }
    if (real !== grantedReal) throw new Error(`Path not allowed: ${target}`);
    return;
  }
  // The allowlist admits the runs root by its real spelling too (a linked home
  // or ~/.codarastudio, a home under macOS /var/folders), so a target under
  // either spelling gets the real-path check.
  const realRoot = await realpathDeepestExisting(runsRoot());
  if (!isInside(runsRoot(), abs) && !isInside(realRoot, abs)) return;
  const realTarget = await realpathDeepestExisting(abs);
  if (!isInside(realRoot, realTarget)) {
    throw new Error(`Path not allowed: ${target}`);
  }
}
