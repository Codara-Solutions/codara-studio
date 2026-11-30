import { promises as fs } from "node:fs";
import path from "node:path";
import { respell, type SourceRepoScan } from "@shared/source-repo";

// The repositories Source Control may show for a workspace (DESIGN.md,
// "Source Control", "Parent folders and agents elsewhere"): the one holding
// the workspace folder, the ones inside it, and the ones its panes are in.
// Read from the file system alone: no git process, no network.

/** Folders that hold dependencies or build output, never a repository someone works in. */
const SKIPPED = new Set([
  "node_modules",
  "bower_components",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  "venv",
  "__pycache__",
  "Pods",
  "DerivedData",
]);

export interface ScanOptions {
  /** Folder levels below the workspace folder a repository may sit at. */
  maxDepth?: number;
  /** Stop after this many repositories. */
  cap?: number;
  /** Stop after this long, in milliseconds. */
  timeLimitMs?: number;
  now?: () => number;
  /** The file system calls, replaceable in tests. */
  io?: ScanIo;
}

export interface ScanIo {
  readdir(dir: string): Promise<import("node:fs").Dirent[]>;
  /** The device a folder is on: a folder on another one (a network or cloud mount) is not entered. */
  device(dir: string): Promise<number>;
  /** True for a folder on a network or cloud file system. */
  remote?(dir: string): Promise<boolean>;
}

const realIo: ScanIo = {
  readdir: (dir) => fs.readdir(dir, { withFileTypes: true }),
  device: async (dir) => (await fs.lstat(dir)).dev,
};

export interface ScanResult {
  repos: string[];
  /** The cap or the time limit cut the scan short. */
  truncated: boolean;
}

/**
 * Repository roots inside `root`, breadth first: a few levels deep, skipping
 * hidden, dependency and build folders, never following a symbolic link (so
 * never leaving `root`), never entering another mount, and not looking inside
 * a repository it found. The time limit holds even when a folder never
 * answers: the scan then returns what it has.
 */
export async function scanRepos(root: string, options: ScanOptions = {}): Promise<ScanResult> {
  return startScan(root, options).result;
}

/** The scan answered at its time limit, and the walk itself, which may outlive it on a folder that never answers. */
function startScan(root: string, options: ScanOptions = {}): { result: Promise<ScanResult>; walked: Promise<unknown> } {
  const timeLimitMs = options.timeLimitMs ?? 1_500;
  const found: ScanResult = { repos: [], truncated: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ScanResult>((resolve) => {
    timer = setTimeout(() => resolve({ repos: [...found.repos], truncated: true }), timeLimitMs);
  });
  const walked = walk(root, options, timeLimitMs, found);
  const result = Promise.race([walked, late]).finally(() => clearTimeout(timer));
  return { result, walked: walked.catch(() => undefined) };
}

// Linux file system types that live across a network or in a user-space
// driver (cloud drives mounted with FUSE): never walked.
const REMOTE_FS_TYPES = new Set([
  0x6969, // NFS
  0x517b, // SMB
  0xff534d42, // CIFS
  0xfe534d42, // SMB2
  0x65735546, // FUSE
  0x01021997, // 9P
  0x5346414f, // AFS
  0x73757245, // CODA
  0x564c, // NCP
]);

async function remoteFolder(dir: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    return REMOTE_FS_TYPES.has((await fs.statfs(dir)).type >>> 0);
  } catch {
    return false;
  }
}

async function walk(root: string, options: ScanOptions, timeLimitMs: number, found: ScanResult): Promise<ScanResult> {
  const maxDepth = options.maxDepth ?? 3;
  const cap = options.cap ?? 40;
  const now = options.now ?? Date.now;
  const io = options.io ?? realIo;
  const deadline = now() + timeLimitMs;
  const { repos } = found;
  let rootDevice: number;
  try {
    // A workspace folder on a network or cloud mount is not walked at all.
    if (await (io.remote ?? remoteFolder)(root)) return found;
    rootDevice = await io.device(root);
  } catch {
    return found;
  }
  let queue: string[] = [root];
  for (let depth = 0; depth <= maxDepth && queue.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      if (now() > deadline) return { repos, truncated: true };
      let entries: import("node:fs").Dirent[];
      try {
        if (depth > 0 && (await io.device(dir)) !== rootDevice) continue;
        entries = await io.readdir(dir);
      } catch {
        continue;
      }
      if (depth > 0 && entries.some((entry) => entry.name === ".git" && (entry.isDirectory() || entry.isFile()))) {
        repos.push(dir);
        if (repos.length >= cap) return { repos, truncated: true };
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
        next.push(path.join(dir, entry.name));
      }
    }
    queue = next;
  }
  return { repos, truncated: false };
}

/** The repository root holding `dir`: the nearest folder upward with a `.git`, as git finds it. */
export async function repoRootOf(dir: string): Promise<string | null> {
  let current = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    try {
      await fs.lstat(path.join(current, ".git"));
      return current;
    } catch {
      // Not here: one folder up.
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

const SCAN_TTL_MS = 30_000;
// Finished answers, kept a while. A walk still running (a folder that never
// answers keeps it running past the time limit) blocks a new one for the same
// folder, so a hung folder holds at most one file system thread.
const scans = new Map<string, { at: number; result: ScanResult }>();
const running = new Map<string, Promise<ScanResult>>();

export function cachedScan(root: string, options?: ScanOptions): Promise<ScanResult> {
  const hit = scans.get(root);
  if (hit && Date.now() - hit.at < SCAN_TTL_MS) return Promise.resolve(hit.result);
  const pending = running.get(root);
  if (pending) return hit ? Promise.resolve(hit.result) : pending;
  const { result, walked } = startScan(root, options);
  const answered = result.then((value) => {
    scans.set(root, { at: Date.now(), result: value });
    if (scans.size > 32) scans.delete(scans.keys().next().value as string);
    return value;
  });
  running.set(root, answered);
  void walked.finally(() => running.delete(root));
  return answered;
}

export async function sourceRepoScan(
  workspaceCwd: string,
  paneCwds: readonly string[],
  picked: string | null = null,
): Promise<SourceRepoScan> {
  const wanted = [...new Set(paneCwds.filter((cwd) => typeof cwd === "string" && path.isAbsolute(cwd)))].slice(0, 64);
  const [workspaceRepo, scan, roots, pickedRepo, workspaceReal] = await Promise.all([
    repoRootOf(workspaceCwd),
    cachedScan(path.resolve(workspaceCwd)),
    Promise.all(wanted.map(async (cwd) => [cwd, await repoRootOf(cwd)] as const)),
    // A pick the scan did not list (cut short, or a repository a pane left) holds while it is one.
    picked && path.isAbsolute(picked) ? isRepoRoot(picked) : Promise.resolve(false),
    realFolder(workspaceCwd),
  ]);
  // A pane folder read from the system comes with links resolved: give its
  // repository the workspace's spelling, so a workspace opened through a link
  // still counts it as its own.
  const repoReal = workspaceRepo ? await realFolder(workspaceRepo) : null;
  const spell = (root: string | null) =>
    root && respell(workspaceRepo ? respell(root, repoReal, workspaceRepo) : root, workspaceReal, workspaceCwd);
  return {
    workspaceRepo,
    found: scan.repos,
    panes: Object.fromEntries(roots.map(([cwd, root]) => [cwd, spell(root)])),
    truncated: scan.truncated,
    picked: pickedRepo && picked ? picked : null,
    workspaceReal: workspaceReal !== path.resolve(workspaceCwd) ? workspaceReal : null,
  };
}

async function realFolder(dir: string): Promise<string | null> {
  try {
    return await fs.realpath(dir);
  } catch {
    return null;
  }
}

async function isRepoRoot(dir: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}
