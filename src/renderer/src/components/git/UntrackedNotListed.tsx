import React from "react";
import type { GitUntrackedNotListed } from "@shared/types";
import { FOLDER_TEXT_STYLE, ROW_STYLE } from "./ChangeRow";

// The new files a huge status leaves out of the Changes list, counted by
// the folders that hold them, so the list never looks complete when it is
// not. Stage All and Commit All go through git and include them.
export default function UntrackedNotListed({
  notListed,
}: {
  notListed: GitUntrackedNotListed;
}): React.ReactElement {
  const named = notListed.folders.reduce((sum, folder) => sum + folder.count, 0);
  const elsewhere = notListed.count - named;
  return (
    <div
      data-testid="untracked-not-listed"
      data-count={notListed.count}
      style={{ padding: "4px 0 6px", color: "var(--muted)", fontSize: 11.5 }}
    >
      <div style={{ padding: "2px 10px 2px 22px", lineHeight: 1.4 }}>
        {formatFiles(notListed.count)} more new files are not listed. Stage All and Commit All include them.
      </div>
      {notListed.folders.map((folder) => (
        <div key={folder.path} style={{ ...ROW_STYLE, height: 20, paddingLeft: 22 }} title={folderTitle(folder.path)}>
          <span style={{ ...FOLDER_TEXT_STYLE, color: "var(--muted)" }}>{folder.path || "Repository root"}</span>
          <span style={{ flex: "0 0 auto", color: "var(--muted-2)" }}>{formatFiles(folder.count)} files</span>
        </div>
      ))}
      {elsewhere > 0 ? (
        <div style={{ ...ROW_STYLE, height: 20, paddingLeft: 22 }}>
          <span style={{ ...FOLDER_TEXT_STYLE, color: "var(--muted)" }}>Other folders</span>
          <span style={{ flex: "0 0 auto", color: "var(--muted-2)" }}>{formatFiles(elsewhere)} files</span>
        </div>
      ) : null}
    </div>
  );
}

function formatFiles(count: number): string {
  return count.toLocaleString("en-US");
}

function folderTitle(path: string): string {
  return path ? `New files in ${path} that are not listed` : "New files at the repository root that are not listed";
}
