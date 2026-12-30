import React from "react";
import { formatBytes, plural, type WorktreeCleanupRow, type WorktreeSpaceItem } from "@shared/worktree-cleanup";
import { Spinner } from "../git/git-ui";
import { rowTitle } from "./WorktreeRow";

// "Free up space": how much each worktree can give back, or gave back.

// A smaller find is not worth a line of its own.
const WORTH_BYTES = 1024 * 1024;

export function spaceTotal(items: readonly WorktreeSpaceItem[] | null): number {
  return (items ?? []).reduce((total, item) => total + item.bytes, 0);
}

export function SpaceView({
  items,
  rows,
  done,
  stopped,
}: {
  /** Null while the worktrees are looked at. */
  items: WorktreeSpaceItem[] | null;
  rows: readonly WorktreeCleanupRow[];
  done: boolean;
  stopped: boolean;
}): React.ReactElement {
  if (!items) {
    return (
      <div className="wtc-empty" role="status">
        <Spinner size={14} />
        <span>Looking for files that are the same…</span>
      </div>
    );
  }
  const total = spaceTotal(items);
  const worth = total >= WORTH_BYTES;
  const count = items.filter((item) => item.bytes >= WORTH_BYTES).length;
  const headline = done
    ? `${stopped ? "Stopped. " : ""}Freed ${formatBytes(total)}.`
    : worth
      ? `About ${formatBytes(total)} can be freed in ${plural(count, "worktree")}.`
      : "Nothing to free now.";
  return (
    <div className="wtc-review">
      <div className="wtc-results-head" role="status">
        {headline}
      </div>
      {!done && worth ? (
        <p className="wtc-space-note">
          Installed packages that are the same in several worktrees will use the disk only once. Each worktree keeps all its files
          and can still change them.
        </p>
      ) : null}
      <ul className="wtc-review-list" aria-label="Worktrees">
        {items.map((item) => {
          const row = rows.find((candidate) => candidate.id === item.id);
          return (
            <li key={item.id} className="wtc-review-item" data-worktree-path={row?.path}>
              <div className="wtc-review-head">
                <span className="wtc-row-name">{row ? rowTitle(row) : item.id}</span>
                <span className="wtc-review-size">
                  {item.skipped ? "Skipped" : item.bytes < WORTH_BYTES ? "Nothing to free" : `${done ? "" : "About "}${formatBytes(item.bytes)}`}
                </span>
              </div>
              {item.skipped ? <div className="wtc-review-note">{item.skipped}.</div> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
