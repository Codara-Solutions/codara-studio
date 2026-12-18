import type { SourceLane, SourceLanes } from "@shared/source-lanes";
import type { GitFileChange, GitStatus } from "@shared/types";

export interface SharedFile {
  path: string;
  other: SourceLane;
  ownChange?: GitFileChange;
}

// A shared path is a reason to compare edits, independent of git's merge
// prediction. The lane summaries include committed work. Also use live
// status for this checkout, where the index can differ from both HEAD and disk.
export function laneOverlaps(lanes: SourceLanes, status: GitStatus | null): Map<string, SharedFile[]> {
  const shared = new Map<string, SharedFile[]>();
  if (!lanes.others.length) return shared;
  const owners = new Map<string, Map<SourceLane, string>>();
  const changes = new Map<string, GitFileChange>();
  for (const lane of [lanes.own, ...lanes.others]) {
    if (!lane || lane.merged || lane.missing) continue;
    const add = (file: { path: string; oldPath?: string }) => {
      for (const path of file.oldPath ? [file.path, file.oldPath] : [file.path]) {
        const files = owners.get(path) ?? new Map<SourceLane, string>();
        files.set(lane, file.path);
        owners.set(path, files);
      }
    };
    if (!lane.changes?.error) lane.changes?.files.forEach(add);
    if (lane.own && status) {
      for (const file of [...status.staged, ...status.unstaged]) {
        changes.set(file.path, file);
        add(file);
      }
    }
  }
  for (const files of owners.values()) {
    if (files.size < 2) continue;
    // Own was inserted first. When several lanes touch the same path,
    // prefer the link back to this checkout and report each file once.
    const [first, second] = files.keys();
    for (const [lane, path] of files) {
      const overlaps = shared.get(lane.id) ?? [];
      if (overlaps.some((item) => item.path === path)) continue;
      const other = first === lane ? second : first;
      const ownChange = other.own ? changes.get(files.get(other)!) : undefined;
      overlaps.push({ path, other, ownChange });
      shared.set(lane.id, overlaps);
    }
  }
  return shared;
}

export function overlapLabel(files: SharedFile[]): string {
  const first = files[0];
  const name = first.path.slice(first.path.lastIndexOf("/") + 1);
  return files.length > 1
    ? `${files.length} overlapping files, including ${name}`
    : `${name} also changed on ${first.other.branch ?? first.other.path}`;
}
