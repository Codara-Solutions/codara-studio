import { promises as fs } from "node:fs";
import path from "node:path";
import type { SourceRepoScan } from "@shared/source-repo";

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
}

export interface ScanResult {
  repos: string[];
  /** The cap or the time limit cut the scan short. */
  truncated: boolean;
}

/**
 * Repository roots inside `root`, breadth first: a few levels deep, skipping
 * hidden, dependency and build folders, never following a symbolic link (so
 * never leaving `root`), and not looking inside a repository it found.
 */
export async function scanRepos(root: string, options: ScanOptions = {}): Promise<ScanResult> {
  const maxDepth = options.maxDepth ?? 3;
  const cap = options.cap ?? 40;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeLimitMs ?? 1_500);
  const repos: string[] = [];
  let queue: string[] = [root];
  for (let depth = 0; depth <= maxDepth && queue.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of queue) {
      if (now() > deadline) return { repos, truncated: true };
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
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
const scans = new Map<string, { at: number; result: Promise<ScanResult> }>();

function cachedScan(root: string): Promise<ScanResult> {
  const hit = scans.get(root);
  if (hit && Date.now() - hit.at < SCAN_TTL_MS) return hit.result;
  const result = scanRepos(root);
  scans.set(root, { at: Date.now(), result });
  if (scans.size > 32) scans.delete(scans.keys().next().value as string);
  return result;
}

export async function sourceRepoScan(workspaceCwd: string, paneCwds: readonly string[]): Promise<SourceRepoScan> {
  const wanted = [...new Set(paneCwds.filter((cwd) => typeof cwd === "string" && path.isAbsolute(cwd)))].slice(0, 64);
  const [workspaceRepo, scan, roots] = await Promise.all([
    repoRootOf(workspaceCwd),
    cachedScan(path.resolve(workspaceCwd)),
    Promise.all(wanted.map(async (cwd) => [cwd, await repoRootOf(cwd)] as const)),
  ]);
  return { workspaceRepo, found: scan.repos, panes: Object.fromEntries(roots) };
}
