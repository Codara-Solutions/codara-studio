import type { GitStatus } from "@shared/types";
import { emitLocalToast } from "../../../notifications/local-toast";

// Opening a file a lane names (one of its changes, or a review's finding): its
// working-tree diff while it has one, else the file itself, at the line.

export interface LaneFileOpen {
  workspaceId: string;
  /** The checkout the diff is read in. */
  cwd: string;
  /** The file's absolute path. */
  file: string;
  line: number;
  diff: { path: string; staged: boolean } | null;
}

/** App.tsx listens, and switches to the lane's workspace first when needed. */
export const OPEN_LANE_FILE_EVENT = "spark:open-lane-file";

/** `path` is relative to the repository's top folder, as git and reviewers name files. */
export function laneFileTarget(
  cwd: string,
  path: string,
  status: Pick<GitStatus, "prefix" | "staged" | "unstaged"> | null,
): Pick<LaneFileOpen, "file" | "diff"> {
  const prefix = status?.prefix ?? "";
  // Untracked files of a workspace below the top folder are listed from that workspace.
  const names = [path, prefix + path];
  const change = [...(status?.unstaged ?? []), ...(status?.staged ?? [])].find(
    (item) => names.includes(item.path) || (item.oldPath !== undefined && names.includes(item.oldPath)),
  );
  const depth = prefix.split("/").filter(Boolean).length;
  const sep = cwd.includes("\\") ? "\\" : "/";
  const folders = cwd.replace(/[\\/]+$/, "").split(/[\\/]/);
  const top = folders.slice(0, folders.length - depth);
  return {
    file: [...top, ...(change?.path ?? path).split("/")].join(sep),
    diff: change ? { path: change.path, staged: change.staged } : null,
  };
}

export async function openLaneFile(lane: { workspaceId: string; path: string }, path: string, options: { line?: number; deleted?: boolean } = {}): Promise<void> {
  const status = await window.spark.git.status(lane.path).catch(() => null);
  const target = laneFileTarget(lane.path, path, status);
  if (options.deleted && !target.diff) {
    emitLocalToast(`${path} was deleted`, "A commit on this branch removed it.");
    return;
  }
  const detail: LaneFileOpen = { workspaceId: lane.workspaceId, cwd: lane.path, line: options.line ?? 0, ...target };
  window.dispatchEvent(new CustomEvent(OPEN_LANE_FILE_EVENT, { detail }));
}
