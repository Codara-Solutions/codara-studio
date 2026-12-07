import { execFile } from "node:child_process";
import { open, readFile, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRemotePath } from "@shared/remote";
import type {
  GitDiff,
  GitDiffLine,
  GitDiffStats,
  GitFileChange,
  GitFileDiffStat,
  GitFileStatus,
  GitLog,
  GitLogRow,
  GitOpResult,
  GitStatus,
} from "@shared/types";
import { gitChildEnv } from "./git-env";
import {
  NETWORK_TIMEOUT_MS,
  errorText,
  isNotARepo,
  runGit,
} from "./git-exec";
import { limitUntracked, MAX_LISTED_UNTRACKED } from "./git-untracked-limit";
import { getNativeAccel } from "./native-accel";

const execFileAsync = promisify(execFile);
const STATUS_TIMEOUT_MS = 20_000;
const STATUS_MAX_BUFFER = 16 * 1024 * 1024;

async function runGitBuffer(
  cwd: string,
  args: string[],
  opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  if (isRemotePath(cwd)) {
    const res = await runGit(cwd, args, opts);
    return {
      stdout: Buffer.from(res.stdout, "utf8"),
      stderr: Buffer.from(res.stderr, "utf8"),
    };
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      ["-C", cwd, "-c", "credential.interactive=false", ...args],
      {
        encoding: "buffer",
        windowsHide: true,
        maxBuffer: STATUS_MAX_BUFFER,
        timeout: opts.timeout ?? STATUS_TIMEOUT_MS,
        env: gitChildEnv(opts.env ?? process.env),
      },
    );
    return {
      stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, "utf8"),
      stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr, "utf8"),
    };
  } catch (err) {
    const e = err as { stderr?: unknown };
    if (Buffer.isBuffer(e?.stderr)) e.stderr = e.stderr.toString("utf8");
    throw err;
  }
}

// The git backend for the Source Control panel: cached status / log reads
// plus the mutating operations (stage, commit, push, …). Every git call goes
// through `runGit` (in git-exec.ts), shared with the branch / stash / inspect
// / apply / commit-message modules so they all spawn git the same hardened way.

// Upper bound on rendered diff / untracked-file lines so a monster file can
// neither blow the IPC payload nor lock up the renderer.
const MAX_DIFF_LINES = 4000;

// History depth. Deep enough to cover real branching history without paging,
// bounded so an enormous repo can't blow the IPC payload or the lane renderer.
const MAX_LOG_COMMITS = 200;

// `git log` field layout — a leading 0x1f leaves room for the old graph field,
// then one 0x1f-separated field per commit datum. 0x1f never appears in commit
// text, so splitting on it is unambiguous.
const FIELD_SEP = String.fromCharCode(0x1f);
const LOG_FORMAT = `%x1f%H%x1f%P%x1f%h%x1f%s%x1f%an%x1f%ar%x1f%D`;

const BRANCH_OID = "# branch.oid ";
const BRANCH_HEAD = "# branch.head ";
const BRANCH_UPSTREAM = "# branch.upstream ";
const BRANCH_AB = "# branch.ab ";

// ── Per-cwd TTL cache ────────────────────────────────────────────────────────

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const MAX_CACHED_READER_ENTRIES = 64;

// A bounded LRU + TTL cache that also coalesces concurrent callers onto one
// computation: the panel polls on a timer and several effects can ask at once.
function makeCachedReader<T>(ttlMs: number, compute: (cwd: string) => Promise<T>) {
  const cache = new Map<string, CacheEntry<T>>();
  const inFlight = new Map<string, Promise<T>>();

  function evictExpiredAndBound(now: number): void {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(key);
    }
    while (cache.size >= MAX_CACHED_READER_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function read(cwd: string): Promise<T> {
    const now = Date.now();
    const hit = cache.get(cwd);
    if (hit) {
      if (hit.expiresAt > now) {
        // Refresh LRU recency.
        cache.delete(cwd);
        cache.set(cwd, hit);
        return Promise.resolve(hit.value);
      }
      cache.delete(cwd);
    }

    const pending = inFlight.get(cwd);
    if (pending) return pending;

    const promise = compute(cwd)
      .then((value) => {
        const storedAt = Date.now();
        cache.delete(cwd);
        if (cache.size >= MAX_CACHED_READER_ENTRIES) {
          evictExpiredAndBound(storedAt);
        }
        cache.set(cwd, { value, expiresAt: storedAt + ttlMs });
        return value;
      })
      .finally(() => {
        inFlight.delete(cwd);
      });
    inFlight.set(cwd, promise);
    return promise;
  }

  function invalidate(cwd: string): void {
    cache.delete(cwd);
    inFlight.delete(cwd);
  }

  return { read, invalidate };
}

const statusReader = makeCachedReader<GitStatus>(2000, computeGitStatus);
const logReader = makeCachedReader<GitLog>(3000, computeGitLog);
const diffStatsReader = makeCachedReader<GitDiffStats>(2000, computeDiffStats);

export function getGitStatus(cwd: string): Promise<GitStatus> {
  return statusReader.read(cwd);
}

export function getGitLog(cwd: string): Promise<GitLog> {
  return logReader.read(cwd);
}

export function getGitDiffStats(cwd: string): Promise<GitDiffStats> {
  return diffStatsReader.read(cwd);
}

// Drop cached reads for a cwd so the next poll reflects a mutation at once.
// Exported as the canonical cache-bust hook for the sibling mutation modules
// (git-branches, git-stash, git-apply) — they call this after a change so the
// panel's next poll sees fresh state.
export function invalidateGitCache(cwd: string): void {
  statusReader.invalidate(cwd);
  logReader.invalidate(cwd);
  diffStatsReader.invalidate(cwd);
}

// ── Per-file diff stats (+added / −removed) ──────────────────────────────────

// `git diff --numstat -z` per side. Rename entries carry the counts in the
// header token and their two paths as the following NUL-separated tokens; the
// stat is filed under the NEW path (what the change lists render). Binary
// files report "-" counts and surface as `binary: true`.
function parseNumstatZ(stdout: string, into: Map<string, GitFileDiffStat>): void {
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(token);
    if (!match) continue;
    const binary = match[1] === "-" || match[2] === "-";
    const stat: GitFileDiffStat = {
      additions: binary ? 0 : Number(match[1]),
      deletions: binary ? 0 : Number(match[2]),
      binary,
    };
    let path = match[3];
    if (!path) {
      // Rename/copy: the two following tokens are old path, new path.
      i += 2;
      path = tokens[i] ?? "";
    }
    if (path) into.set(path, stat);
  }
}

// Untracked files never appear in `git diff`, but a review list without their
// line counts reads as "empty change". Count the lines ourselves; NUL bytes
// mark a binary. Strict per-file, file-count, concurrency, and total-byte caps
// keep a large untracked tree from exhausting memory or file descriptors.
const MAX_UNTRACKED_STAT_BYTES = 512 * 1024;
const MAX_UNTRACKED_STAT_FILES = 500;
const MAX_UNTRACKED_TOTAL_BYTES = 16 * 1024 * 1024;
const UNTRACKED_STAT_CONCURRENCY = 8;

async function statUntracked(
  cwd: string,
  relPath: string,
  budget: { remaining: number },
): Promise<GitFileDiffStat | null> {
  try {
    const abs = join(cwd, relPath);
    const size = (await stat(abs)).size;
    if (size > MAX_UNTRACKED_STAT_BYTES) return { additions: 0, deletions: 0, binary: true };
    if (size > budget.remaining) return null;
    budget.remaining -= size;
    const buffer = await readFile(abs);
    if (buffer.includes(0)) return { additions: 0, deletions: 0, binary: true };
    if (buffer.length === 0) return { additions: 0, deletions: 0, binary: false };
    let lines = 0;
    let pos = -1;
    while ((pos = buffer.indexOf(10, pos + 1)) !== -1) lines++;
    if (buffer[buffer.length - 1] !== 10) lines++;
    return { additions: lines, deletions: 0, binary: false };
  } catch {
    return { additions: 0, deletions: 0, binary: true };
  }
}

async function computeDiffStats(cwd: string): Promise<GitDiffStats> {
  const staged = new Map<string, GitFileDiffStat>();
  const unstaged = new Map<string, GitFileDiffStat>();
  try {
    // Only the untracked files the status lists get counted: reading every
    // file of a folder with a hundred thousand of them is what stalls.
    const [stagedOut, unstagedOut, status] = await Promise.all([
      runGit(cwd, ["diff", "--cached", "--numstat", "-z", "--no-ext-diff"]).then((r) => r.stdout).catch(() => ""),
      runGit(cwd, ["diff", "--numstat", "-z", "--no-ext-diff"]).then((r) => r.stdout).catch(() => ""),
      getGitStatus(cwd).catch(() => null),
    ]);
    parseNumstatZ(stagedOut, staged);
    parseNumstatZ(unstagedOut, unstaged);
    const untrackedPaths = (status?.unstaged ?? []).filter((file) => file.untracked).map((file) => file.path);
    // Status paths are from the repository root, which is above a workspace
    // opened in a subfolder.
    const root = join(cwd, ...(status?.prefix ?? "").split("/").filter(Boolean).map(() => ".."));
    if (untrackedPaths.length > 0 && !isRemotePath(cwd)) {
      let handledByNative = false;
      const accel = getNativeAccel();
      if (accel) {
        try {
          const stats = accel.countUntrackedLinesAsync
            ? await accel.countUntrackedLinesAsync(
                root,
                untrackedPaths,
                MAX_UNTRACKED_STAT_BYTES,
                MAX_UNTRACKED_STAT_FILES,
                MAX_UNTRACKED_TOTAL_BYTES,
              )
            : accel.countUntrackedLinesFast(
                root,
                untrackedPaths,
                MAX_UNTRACKED_STAT_BYTES,
                MAX_UNTRACKED_STAT_FILES,
                MAX_UNTRACKED_TOTAL_BYTES,
              );
          for (const entry of stats) {
            if (entry.skipped) continue;
            unstaged.set(entry.path, {
              additions: entry.insertions,
              deletions: 0,
              binary: entry.binary,
            });
          }
          handledByNative = true;
        } catch {
          // Fall back to bounded JS counting below.
        }
      }
      if (!handledByNative) {
        const capped = untrackedPaths.slice(0, MAX_UNTRACKED_STAT_FILES);
        const budget = { remaining: MAX_UNTRACKED_TOTAL_BYTES };
        let cursor = 0;
        const workerCount = Math.min(UNTRACKED_STAT_CONCURRENCY, capped.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (cursor < capped.length) {
              if (budget.remaining <= 0) break;
              const path = capped[cursor++];
              const fileStat = await statUntracked(root, path, budget);
              if (fileStat !== null) unstaged.set(path, fileStat);
            }
          }),
        );
      }
    }
  } catch {
    // Stats are decoration: a failure must never break the change lists.
  }
  return {
    staged: Object.fromEntries(staged),
    unstaged: Object.fromEntries(unstaged),
  };
}

// ── Status ───────────────────────────────────────────────────────────────────

function emptyStatus(isRepo: boolean, error?: string): GitStatus {
  return {
    isRepo,
    detached: false,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    hasConflicts: false,
    error,
  };
}

// Exported so the commit-message module can read parsed status without going
// through the cache (it needs a point-in-time snapshot for the prompt).
export async function computeGitStatus(cwd: string): Promise<GitStatus> {
  // The prefix is where the workspace sits below the repository root ("" at
  // the root, "src/" for a workspace opened at src). Status paths are from
  // the root, so the panel needs it to tell the workspace's files apart.
  let prefix = "";
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
    prefix = stdout.split("\n")[1]?.trim() ?? "";
  } catch (err) {
    const message = errorText(err);
    return isNotARepo(message) ? emptyStatus(false) : emptyStatus(false, message);
  }
  try {
    // --untracked-files=all: git's default collapses a whole new directory
    // into one "dir/" entry, which the Changes panel would render as a
    // nameless row. Listing every file matches what the user expects to
    // commit and what the diff view can actually open.
    const { stdout } = await runGitBuffer(cwd, [
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=all",
      "-z",
    ]);
    return { ...parseStatus(stdout), prefix };
  } catch (err) {
    return emptyStatus(true, errorText(err));
  }
}

// Map a porcelain-v2 status code (the X or Y of the two-letter XY field) to
// our coarser `GitFileStatus`. Copies are surfaced as renames — both carry an
// origin path and the distinction does not matter to the panel.
function mapStatusCode(code: string): GitFileStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
    case "C":
      return "renamed";
    case "T":
      return "typechange";
    case "U":
      return "conflicted";
    case "M":
    default:
      return "modified";
  }
}

// Split one porcelain-v2 changed entry into its staged (X) and unstaged (Y)
// halves. A file can land in both lists at once — e.g. `MM` is a staged edit
// with further unstaged edits on top.
function addEntry(
  staged: GitFileChange[],
  unstaged: GitFileChange[],
  xy: string,
  path: string,
  oldPath: string | undefined,
): void {
  const x = xy[0];
  const y = xy[1];
  if (x && x !== ".") {
    staged.push({ path, oldPath, status: mapStatusCode(x), staged: true, untracked: false });
  }
  if (y && y !== ".") {
    unstaged.push({ path, oldPath, status: mapStatusCode(y), staged: false, untracked: false });
  }
}

// localeCompare with options builds a collator on every call; one shared
// collator gives the same order at a fraction of the cost.
const PATH_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });
const NATIVE_PORCELAIN_MIN_BYTES = 32 * 1024;

function sortChanges(list: GitFileChange[]): void {
  list.sort((a, b) => PATH_COLLATOR.compare(a.path, b.path));
}

// Exported for the tests, which time it on synthetic git output.
export function parseStatus(stdout: string | Buffer): GitStatus {
  const isBuf = Buffer.isBuffer(stdout);
  if (isBuf || stdout.length > NATIVE_PORCELAIN_MIN_BYTES) {
    const accel = getNativeAccel();
    if (accel?.parsePorcelainV2LimitedFast) {
      try {
        const parsed = accel.parsePorcelainV2LimitedFast(
          isBuf ? stdout : Buffer.from(stdout, "utf8"),
          MAX_LISTED_UNTRACKED,
        );
        const staged = parsed.staged as GitFileChange[];
        const unstaged = parsed.unstaged as GitFileChange[];
        sortChanges(staged);
        sortChanges(unstaged);
        return {
          isRepo: true,
          branch: parsed.branch || undefined,
          detached: Boolean(parsed.detached),
          upstream: parsed.upstream || undefined,
          ahead: parsed.ahead,
          behind: parsed.behind,
          staged,
          unstaged,
          hasConflicts: Boolean(parsed.hasConflicts),
          ...(parsed.untrackedNotListed ? { untrackedNotListed: parsed.untrackedNotListed } : {}),
        };
      } catch {
        // Fall back to JS parser below.
      }
    }
  }
  const text = isBuf ? stdout.toString("utf8") : stdout;
  // `-z` makes every record (headers included) NUL-terminated and leaves
  // paths literal/unquoted.
  const records = text.split("\0");
  const staged: GitFileChange[] = [];
  const unstaged: GitFileChange[] = [];
  // Git prints untracked entries after every tracked one, so appending them
  // after the loop keeps the order the stable sort sees.
  const untracked: string[] = [];
  let oid: string | undefined;
  let head: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  let hasConflicts = false;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const type = record[0];

    if (type === "#") {
      if (record.startsWith(BRANCH_OID)) oid = record.slice(BRANCH_OID.length).trim();
      else if (record.startsWith(BRANCH_HEAD)) head = record.slice(BRANCH_HEAD.length).trim();
      else if (record.startsWith(BRANCH_UPSTREAM)) {
        upstream = record.slice(BRANCH_UPSTREAM.length).trim();
      } else if (record.startsWith(BRANCH_AB)) {
        const m = record.slice(BRANCH_AB.length).match(/\+(-?\d+)\s+-(-?\d+)/);
        if (m) {
          ahead = Math.abs(Number(m[1]));
          behind = Math.abs(Number(m[2]));
        }
      }
      continue;
    }

    if (type === "1") {
      const m = record.match(/^1 (\S\S) \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m) addEntry(staged, unstaged, m[1], m[2], undefined);
      continue;
    }

    if (type === "2") {
      // A rename/copy record is followed by its origin-path record.
      const m = record.match(/^2 (\S\S) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      const origPath = records[i + 1];
      i += 1;
      if (m) addEntry(staged, unstaged, m[1], m[2], origPath || undefined);
      continue;
    }

    if (type === "u") {
      const m = record.match(/^u \S\S \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/);
      if (m) {
        unstaged.push({ path: m[1], status: "conflicted", staged: false, untracked: false });
        hasConflicts = true;
      }
      continue;
    }

    if (type === "?") {
      const path = record.slice(2);
      if (path) untracked.push(path);
      continue;
    }
    // type "!" — ignored files, skipped.
  }

  let branch: string | undefined;
  let detached = false;
  if (head && head !== "(detached)") {
    branch = head;
  } else if (oid && oid !== "(initial)") {
    branch = oid.slice(0, 7);
    detached = true;
  }

  const { listed, notListed } = limitUntracked(untracked);
  for (const path of listed) {
    unstaged.push({ path, status: "untracked", staged: false, untracked: true });
  }
  sortChanges(staged);
  sortChanges(unstaged);

  return {
    isRepo: true,
    branch,
    detached,
    upstream: upstream || undefined,
    ahead,
    behind,
    staged,
    unstaged,
    hasConflicts,
    ...(notListed ? { untrackedNotListed: notListed } : {}),
  };
}

// ── Log ──────────────────────────────────────────────────────────────────────

async function computeGitLog(cwd: string): Promise<GitLog> {
  try {
    // --all would walk every ref including refs/spark/runs/* (the hidden
    // checkpoint refs Codara writes to back chat undo). We deliberately scope
    // to the namespaces users care about so internal plumbing commits never
    // leak into History.
    const { stdout } = await runGit(cwd, [
      "log",
      "--branches",
      "--tags",
      "--remotes",
      "HEAD",
      "--topo-order",
      "--decorate=short",
      "--color=never",
      `--max-count=${MAX_LOG_COMMITS}`,
      `--pretty=format:${LOG_FORMAT}`,
    ]);
    return { isRepo: true, rows: parseLog(stdout) };
  } catch (err) {
    const message = errorText(err);
    if (isNotARepo(message)) return { isRepo: false, rows: [] };
    // Empty repo / unborn branch — a repo, just nothing to show yet.
    if (/does not have any commits|bad default revision|unknown revision/i.test(message)) {
      return { isRepo: true, rows: [] };
    }
    return { isRepo: true, rows: [], error: message };
  }
}

// Turn `%D` ("HEAD -> main, origin/main, tag: v1") into clean ref names and a
// HEAD flag. Tag prefixes are stripped; the `HEAD ->` arrow is unwrapped.
function parseDecoration(value: string): { refs: string[]; isHead: boolean } {
  if (!value) return { refs: [], isHead: false };
  let isHead = false;
  const refs: string[] = [];
  for (const raw of value.split(",")) {
    const item = raw.trim();
    if (!item) continue;
    if (item === "HEAD") {
      isHead = true;
      continue;
    }
    if (item.includes(" -> ")) {
      isHead = true;
      const target = item.split(" -> ")[1]?.trim();
      if (target) refs.push(target);
      continue;
    }
    refs.push(item.replace(/^tag:\s*/, ""));
  }
  return { refs, isHead };
}

function parseLog(stdout: string): GitLogRow[] {
  const rows: GitLogRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const sep = line.indexOf(FIELD_SEP);
    if (sep === -1) {
      // A pure connector line — the lanes git draws between commits.
      rows.push({ graph: line });
      continue;
    }
    const graph = line.slice(0, sep);
    const [hash, parents, shortHash, subject, author, relativeDate, decoration] = line
      .slice(sep + 1)
      .split(FIELD_SEP);
    const { refs, isHead } = parseDecoration(decoration ?? "");
    rows.push({
      graph,
      hash,
      parentHashes: parents ? parents.split(" ").filter(Boolean) : [],
      shortHash,
      subject,
      author,
      relativeDate,
      refs,
      isHead,
    });
  }
  return rows;
}

// ── Mutations ────────────────────────────────────────────────────────────────

// Run one git mutation and report success/failure. The cwd's cached reads are
// always dropped afterwards — even on failure, since a partial op (a revert
// that hit conflicts, say) still changed the working tree.
async function mutate(
  cwd: string,
  args: string[],
  opts: { timeout?: number } = {},
): Promise<GitOpResult> {
  try {
    await runGit(cwd, args, opts);
    invalidateGitCache(cwd);
    return { ok: true };
  } catch (err) {
    invalidateGitCache(cwd);
    return { ok: false, error: errorText(err) };
  }
}

// Paths handed to git by the panel are names, never patterns, and they are
// the status read's paths, which git gives from the repository root:
// - `literal`: a folder named "[ab]" or a file named "*.ts" matches only
//   itself (`--` ends options; it does not turn off pathspec magic, and a
//   name starting with ":" would otherwise be read as magic too);
// - `top`: the path is taken from the root, so a workspace opened in a
//   folder below it stages, unstages and discards the file the row shows.
export function exactPath(path: string): string {
  return `:(top,literal)${path}`;
}

// Paths per git call: a folded folder can hold thousands of files, past
// what one command line takes on Windows.
const PATHS_PER_CALL = 200;

function chunks<T>(items: readonly T[], size = PATHS_PER_CALL): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// One listed file and nothing under it: if the file became a folder after it
// was listed, the exclude keeps whatever is inside that folder.
function onlyThisFile(path: string): string[] {
  return [exactPath(path), `:(top,literal,exclude)${path}/`];
}

async function listNew(cwd: string, dir: string): Promise<string[]> {
  const { stdout } = await runGit(cwd, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "--full-name",
    "-z",
    "--",
    exactPath(`${dir}/`),
  ]);
  return stdout.split("\0").filter(Boolean);
}

export async function stageFiles(cwd: string, paths: string[]): Promise<GitOpResult> {
  if (paths.length === 0) return { ok: true };
  for (const part of chunks(paths)) {
    const result = await mutate(cwd, ["add", "--", ...part.map(exactPath)]);
    if (!result.ok) return result;
  }
  return { ok: true };
}

/**
 * Deletes the new files of a folded folder, exactly the ones the panel showed.
 * Git lists the folder's untracked files again first; if that list is not
 * the one the row showed (an agent wrote a file since), nothing is deleted
 * and the caller is told to look again. Ignored files and nested
 * repositories stay, and a folder is removed only once it is empty.
 */
export async function discardNewFolder(cwd: string, dir: string, shown: string[]): Promise<GitOpResult> {
  try {
    const now = (await listNew(cwd, dir)).sort();
    const expected = [...shown].sort();
    if (now.length !== expected.length || now.some((path, i) => path !== expected[i])) {
      invalidateGitCache(cwd);
      return { ok: false, error: `${dir}/ changed since it was shown. Nothing was deleted: check it again.` };
    }
    // A "path/" entry is a nested repository: git clean keeps those.
    const files = now.filter((path) => !path.endsWith("/"));
    let deleted = 0;
    for (const part of chunks(files, PATHS_PER_CALL / 2)) {
      try {
        const { stdout } = await runGit(cwd, ["clean", "-f", "--", ...part.flatMap(onlyThisFile)]);
        deleted += stdout.split("\n").filter((line) => line.startsWith("Removing ")).length;
      } catch (err) {
        invalidateGitCache(cwd);
        return {
          ok: false,
          error: `${errorText(err)} (${deleted} of the ${files.length} files in ${dir}/ were already deleted)`,
        };
      }
    }
    // A listed file that turned into a folder meanwhile was kept, with what
    // it holds; say which.
    const left = await listNew(cwd, dir);
    const kept = files.filter((path) => left.some((other) => other === path || other.startsWith(`${path}/`)));
    if (!isRemotePath(cwd)) {
      const root = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).stdout.trim();
      const dirs = new Set<string>();
      for (const file of files) {
        const parts = file.split("/");
        for (let i = parts.length - 1; i > 0; i -= 1) {
          const parent = parts.slice(0, i).join("/");
          if (parent.length < dir.length) break;
          dirs.add(parent);
        }
      }
      // Deepest first; rmdir refuses a folder that still holds anything.
      for (const folder of [...dirs].sort((a, b) => b.length - a.length)) {
        await rmdir(join(root, folder)).catch(() => undefined);
      }
    }
    invalidateGitCache(cwd);
    if (kept.length > 0) {
      return {
        ok: false,
        error: `Deleted ${files.length - kept.length} of ${files.length} files in ${dir}/. Kept ${kept.join(", ")}: it changed while deleting.`,
      };
    }
    return { ok: true };
  } catch (err) {
    invalidateGitCache(cwd);
    return { ok: false, error: errorText(err) };
  }
}

export function unstageFiles(cwd: string, paths: string[]): Promise<GitOpResult> {
  if (paths.length === 0) return Promise.resolve({ ok: true });
  return mutate(cwd, ["reset", "-q", "HEAD", "--", ...paths.map(exactPath)]);
}

export function stageAll(cwd: string): Promise<GitOpResult> {
  return mutate(cwd, ["add", "-A"]);
}

export function unstageAll(cwd: string): Promise<GitOpResult> {
  return mutate(cwd, ["reset", "-q", "HEAD"]);
}

// Discard working-tree changes. Tracked files are restored from the index;
// untracked files (and untracked directories, via `-d`) are deleted outright.
// Destructive and not undoable — callers pass either one row's file or the
// whole unstaged set (the panel's "Discard all changes" header action).
export async function discardChanges(
  cwd: string,
  files: GitFileChange[],
): Promise<GitOpResult> {
  const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
  const untracked = files.filter((f) => f.untracked).map((f) => f.path);
  try {
    if (tracked.length > 0) await runGit(cwd, ["checkout", "--", ...tracked.map(exactPath)]);
    // `-d` so an untracked directory entry (git reports these as "dir/") is
    // actually removed; plain `clean -f` silently skips directories.
    if (untracked.length > 0) await runGit(cwd, ["clean", "-fd", "--", ...untracked.map(exactPath)]);
    invalidateGitCache(cwd);
    return { ok: true };
  } catch (err) {
    invalidateGitCache(cwd);
    return { ok: false, error: errorText(err) };
  }
}

export function commitChanges(
  cwd: string,
  message: string,
  opts: { amend?: boolean } = {},
): Promise<GitOpResult> {
  const trimmed = message.trim();
  if (!trimmed) return Promise.resolve({ ok: false, error: "Commit message is empty." });
  const args = ["commit", "-m", trimmed];
  if (opts.amend) args.push("--amend");
  return mutate(cwd, args);
}

// Push the current branch. The first push of a new branch has no upstream;
// git refuses it, so we set `origin/<branch>` as the upstream and retry —
// the same thing VS Code's "Publish Branch" does.
export async function push(cwd: string): Promise<GitOpResult> {
  try {
    await runGit(cwd, ["push"], { timeout: NETWORK_TIMEOUT_MS });
    invalidateGitCache(cwd);
    return { ok: true };
  } catch (err) {
    const message = errorText(err);
    if (/no upstream|set the remote as upstream|--set-upstream/i.test(message)) {
      try {
        const branch = (await runGit(cwd, ["branch", "--show-current"])).stdout.trim();
        if (!branch) {
          invalidateGitCache(cwd);
          return { ok: false, error: message };
        }
        await runGit(cwd, ["push", "-u", "origin", branch], { timeout: NETWORK_TIMEOUT_MS });
        invalidateGitCache(cwd);
        return { ok: true };
      } catch (retryErr) {
        invalidateGitCache(cwd);
        return { ok: false, error: errorText(retryErr) };
      }
    }
    invalidateGitCache(cwd);
    return { ok: false, error: message };
  }
}

export function pull(cwd: string): Promise<GitOpResult> {
  return mutate(cwd, ["pull", "--no-edit"], { timeout: NETWORK_TIMEOUT_MS });
}

export function fetchRemote(cwd: string): Promise<GitOpResult> {
  return mutate(cwd, ["fetch", "--prune"], { timeout: NETWORK_TIMEOUT_MS });
}

export function undoLastCommit(cwd: string): Promise<GitOpResult> {
  // Soft reset — the commit's changes drop back into the staging area intact.
  return mutate(cwd, ["reset", "--soft", "HEAD~1"]);
}

export function checkoutRef(cwd: string, ref: string): Promise<GitOpResult> {
  if (!ref) return Promise.resolve({ ok: false, error: "No ref given." });
  return mutate(cwd, ["checkout", ref]);
}

export function revertCommit(cwd: string, hash: string): Promise<GitOpResult> {
  if (!hash) return Promise.resolve({ ok: false, error: "No commit given." });
  return mutate(cwd, ["revert", "--no-edit", hash]);
}

export function initRepo(cwd: string): Promise<GitOpResult> {
  return mutate(cwd, ["init"]);
}

// ── Smart merge preflight ─────────────────────────────────────────────────────

// ── Diff ─────────────────────────────────────────────────────────────────────

function classifyDiffLine(line: string): GitDiffLine["kind"] {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+++") || line.startsWith("---")) return "meta";
  if (line.startsWith("diff ") || line.startsWith("index ")) return "meta";
  if (
    line.startsWith("new file") ||
    line.startsWith("deleted file") ||
    line.startsWith("old mode") ||
    line.startsWith("new mode") ||
    line.startsWith("similarity ") ||
    line.startsWith("dissimilarity ") ||
    line.startsWith("rename ") ||
    line.startsWith("copy ") ||
    line.startsWith("\\")
  ) {
    return "meta";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

function parseDiff(relPath: string, raw: string): GitDiff {
  if (/^Binary files /m.test(raw)) {
    return { path: relPath, binary: true, lines: [] };
  }
  const all = raw.split(/\r?\n/);
  const lines: GitDiffLine[] = all
    .slice(0, MAX_DIFF_LINES)
    .map((line) => ({ kind: classifyDiffLine(line), text: line }));
  if (all.length > MAX_DIFF_LINES) {
    lines.push({
      kind: "meta",
      text: `… diff truncated (${all.length - MAX_DIFF_LINES} more lines)`,
    });
  }
  // Trim trailing blank context lines so the view does not end on dead space.
  while (lines.length > 0 && lines[lines.length - 1].text === "") lines.pop();
  return { path: relPath, binary: false, lines };
}

const MAX_UNTRACKED_DIFF_BYTES = 4 * 1024 * 1024;
const UNTRACKED_BINARY_SNIFF_BYTES = 8 * 1024;

// `git diff` shows nothing for untracked files, so synthesise an all-added
// diff straight from the file's contents. Exported so the commit-message
// module can include untracked content in its prompt.
export async function readUntrackedAsDiff(cwd: string, relPath: string): Promise<GitDiff> {
  // Git reports a fully-untracked directory as a single "dir/" entry;
  // readFile() on it throws EISDIR. List its untracked files instead. The
  // trailing-slash check (git's own directory marker, same one discardChanges
  // keys on) also holds on remote ssh:// workspaces where local fs calls don't.
  if (relPath.endsWith("/")) return listUntrackedDirAsDiff(cwd, relPath);
  try {
    const abs = join(cwd, relPath);
    const info = await stat(abs);
    let buf: Buffer;
    let truncatedBytes = 0;
    if (info.size > MAX_UNTRACKED_DIFF_BYTES) {
      const handle = await open(abs, "r");
      try {
        const sniff = Buffer.allocUnsafe(UNTRACKED_BINARY_SNIFF_BYTES);
        const sniffRead = await handle.read(sniff, 0, UNTRACKED_BINARY_SNIFF_BYTES, 0);
        if (sniff.subarray(0, sniffRead.bytesRead).includes(0)) {
          return { path: relPath, binary: true, lines: [] };
        }
        buf = Buffer.allocUnsafe(MAX_UNTRACKED_DIFF_BYTES);
        let offset = sniffRead.bytesRead;
        sniff.copy(buf, 0, 0, offset);
        while (offset < MAX_UNTRACKED_DIFF_BYTES) {
          const { bytesRead } = await handle.read(buf, offset, MAX_UNTRACKED_DIFF_BYTES - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        buf = buf.subarray(0, offset);
        truncatedBytes = Math.max(0, info.size - offset);
      } finally {
        await handle.close().catch(() => undefined);
      }
    } else {
      buf = await readFile(abs);
    }
    if (buf.includes(0)) return { path: relPath, binary: true, lines: [] };
    const textLines = buf.toString("utf8").split(/\r?\n/);
    // Drop a trailing empty element from a final newline, or a torn last line
    // when the read was capped at MAX_UNTRACKED_DIFF_BYTES.
    if (textLines.length > 0 && (textLines[textLines.length - 1] === "" || (truncatedBytes > 0 && textLines.length > 1))) {
      textLines.pop();
    }
    const lines: GitDiffLine[] = [
      { kind: "hunk", text: `@@ -0,0 +1,${textLines.length} @@` },
    ];
    for (const line of textLines.slice(0, MAX_DIFF_LINES)) {
      lines.push({ kind: "add", text: `+${line}` });
    }
    if (truncatedBytes > 0) {
      const totalMb = (info.size / (1024 * 1024)).toFixed(1);
      lines.push({
        kind: "meta",
        text: `... file truncated (${totalMb} MB total, showing first ${Math.min(textLines.length, MAX_DIFF_LINES)} lines)`,
      });
    } else if (textLines.length > MAX_DIFF_LINES) {
      lines.push({
        kind: "meta",
        text: `… ${textLines.length - MAX_DIFF_LINES} more lines`,
      });
    }
    return { path: relPath, binary: false, lines };
  } catch (err) {
    return { path: relPath, binary: false, lines: [], error: errorText(err) };
  }
}

// The all-added "diff" for an untracked directory entry: the names of the
// untracked files inside it, not file contents.
async function listUntrackedDirAsDiff(cwd: string, relPath: string): Promise<GitDiff> {
  try {
    const { stdout } = await runGit(cwd, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      relPath,
    ]);
    const files = stdout.split("\0").filter(Boolean);
    const lines: GitDiffLine[] = [
      {
        kind: "meta",
        text: `Untracked directory: ${files.length} file${files.length === 1 ? "" : "s"}`,
      },
      { kind: "hunk", text: `@@ -0,0 +1,${files.length} @@` },
    ];
    for (const f of files.slice(0, MAX_DIFF_LINES)) {
      lines.push({ kind: "add", text: `+${f}` });
    }
    if (files.length > MAX_DIFF_LINES) {
      lines.push({ kind: "meta", text: `… ${files.length - MAX_DIFF_LINES} more files` });
    }
    return { path: relPath, binary: false, lines };
  } catch (err) {
    return { path: relPath, binary: false, lines: [], error: errorText(err) };
  }
}

export async function getGitDiff(
  cwd: string,
  relPath: string,
  opts: { staged: boolean; untracked: boolean },
): Promise<GitDiff> {
  if (opts.untracked) return readUntrackedAsDiff(cwd, relPath);
  try {
    const args = ["diff", "--no-color"];
    if (opts.staged) args.push("--staged");
    args.push("--", relPath);
    const { stdout } = await runGit(cwd, args);
    return parseDiff(relPath, stdout);
  } catch (err) {
    return { path: relPath, binary: false, lines: [], error: errorText(err) };
  }
}
