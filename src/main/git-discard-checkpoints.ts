import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { DiscardCheckpoint } from "@shared/git-discard-checkpoints";
import type { GitOpResult, Workspace } from "@shared/types";
import { invalidateGitCache } from "./git-ops";

const execFileAsync = promisify(execFile);
const restoring = new Set<string>();

// Installation at this one user-owned location opts in. A workspace's PATH
// and its current directory must never supply the program or its interpreter.
async function executable(): Promise<string | null> {
  if (process.platform === "win32" || !isAbsolute(homedir())) return null;
  try {
    const file = await realpath(join(homedir(), ".local", "bin", "discard-checkpoint"));
    const info = await stat(file);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o002)) return null;
    await access(file, constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

export async function hasDiscardCheckpointTool(): Promise<boolean> {
  return (await executable()) !== null;
}

// Only an open local checkout, never an arbitrary path passed over IPC or a
// workspace below a repository whose other files are outside the workspace.
async function checkout(cwd: unknown, workspaces: Workspace[]): Promise<string | null> {
  if (
    typeof cwd !== "string" || !isAbsolute(cwd) || cwd.length > 16_384 ||
    !workspaces.some((w) => !w.remote && w.cwd === cwd)
  ) return null;
  const root = await realpath(cwd);
  const git = await lstat(join(root, ".git"));
  return git.isDirectory() || git.isFile() ? root : null;
}

async function run(args: string[]): Promise<string> {
  const tool = await executable();
  if (!tool) throw new Error("Missing checkpoint tool.");
  const state = process.env.XDG_STATE_HOME;
  const { stdout } = await execFileAsync(tool, args, {
    cwd: homedir(),
    env: {
      HOME: homedir(),
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      ...(state && isAbsolute(state) ? { XDG_STATE_HOME: state } : {}),
    },
    timeout: 20_000,
    maxBuffer: 512 * 1024,
  });
  return stdout;
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
}

function validFile(file: unknown): file is string {
  return typeof file === "string" && file.length <= 4096 &&
    !/[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(file) &&
    file.split("/").every((part) => part && part !== "." && part !== ".." && part !== ".git");
}

async function readCheckpoints(root: string): Promise<DiscardCheckpoint[]> {
  const rows = JSON.parse(await run(["list", "--repo", root, "--json"]));
  if (!Array.isArray(rows) || rows.length > 10) throw new Error("Invalid checkpoint list.");
  const seen = new Set<string>();
  return rows.map(({ id, createdAt, files, restorable }) => {
    if (
      !validId(id) || seen.has(id) || typeof restorable !== "boolean" ||
      !Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > 8.64e15 ||
      !Array.isArray(files) || !files.length || files.length > 100 || !files.every(validFile)
    ) throw new Error("Invalid checkpoint.");
    seen.add(id);
    return { id, createdAt, files, restorable };
  });
}

export async function listDiscardCheckpoints(cwd: unknown, workspaces: Workspace[]): Promise<DiscardCheckpoint[] | null> {
  try {
    const root = await checkout(cwd, workspaces);
    return root ? await readCheckpoints(root) : null;
  } catch {
    // Neither raw command failures nor tool output belong in the renderer.
    return null;
  }
}

export async function restoreDiscardCheckpoint(cwd: unknown, id: unknown, workspaces: Workspace[]): Promise<GitOpResult> {
  if (typeof cwd !== "string" || !validId(id)) return { ok: false, error: "Invalid checkpoint." };
  const root = await checkout(cwd, workspaces).catch(() => null);
  if (!root) return { ok: false, error: "Open the saved checkout as a local workspace to restore changes." };
  if (restoring.has(root)) return { ok: false, error: "A restore is already in progress." };
  restoring.add(root);
  try {
    const rows = await readCheckpoints(root);
    if (!rows.some((row) => row.id === id && row.restorable)) {
      return { ok: false, error: "Checkpoint unavailable. The file or checkout may have changed." };
    }
    // The tool itself checks the file and index again just before writing.
    await run(["restore", id, "--repo", root]);
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not restore this checkpoint. Check the file and refresh." };
  } finally {
    restoring.delete(root);
    invalidateGitCache(cwd);
  }
}
