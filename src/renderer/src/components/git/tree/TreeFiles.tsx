import React, { useState } from "react";
import type { GitDiff, GitFileStatus } from "@shared/types";
import { isHeldActivation } from "../../../lib/listKeyboard";
import { DiffNumbers, FOLDER_TEXT_STYLE, StatusLetter } from "../ChangeRow";
import { splitPath, statusLabel } from "../git-ui";
import FileLines from "./FileLines";

// The files of an unfolded row, each with its counts; a click shows the
// changed lines in place.

const FILES_SHOWN = 8;

export interface TreeFile {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary?: boolean;
  status: GitFileStatus;
}

export default function TreeFiles({
  files,
  total = files.length,
  version,
  testId,
  load,
  onOpenTab,
}: {
  files: readonly TreeFile[];
  /** Every changed file, also when `files` was cut short. */
  total?: number;
  /** Moves when the lines may have changed. */
  version: string | number;
  testId: string;
  load: (file: TreeFile) => Promise<GitDiff>;
  onOpenTab: (file: TreeFile, options?: { pin?: boolean }) => void;
}): React.ReactElement {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const shown = all ? files : files.slice(0, FILES_SHOWN);
  return (
    <div role="list" aria-label="Changed files">
      {shown.map((file) => {
        const { dir, name } = splitPath(file.path);
        const unfolded = open === file.path;
        return (
          <div key={file.path} role="listitem">
            <button
              type="button"
              className="tree-file"
              data-testid={testId}
              data-path={file.path}
              aria-expanded={unfolded}
              title={`${statusLabel(file.status)}: ${file.oldPath ? `${file.oldPath} → ` : ""}${file.path}`}
              onKeyDown={(event) => {
                if (isHeldActivation(event)) event.preventDefault();
              }}
              onClick={(event) => {
                if (event.detail < 2) setOpen(unfolded ? null : file.path);
              }}
              onDoubleClick={() => onOpenTab(file, { pin: true })}
            >
              <span className="tree-file-name">{name}</span>
              <span style={FOLDER_TEXT_STYLE}>{dir.replace(/\/$/, "")}</span>
              <DiffNumbers stat={{ additions: file.additions, deletions: file.deletions, binary: file.binary ?? false }} />
              <StatusLetter status={file.status} />
            </button>
            {unfolded ? (
              <FileLines load={() => load(file)} version={`${version}:${file.path}`} onOpenTab={(options) => onOpenTab(file, options)} />
            ) : null}
          </div>
        );
      })}
      {files.length > shown.length ? (
        <button type="button" className="tree-link" onClick={() => setAll(true)}>
          {total - shown.length} more file{total - shown.length === 1 ? "" : "s"}
        </button>
      ) : null}
      {all && total > files.length ? <div className="tree-note">{total - files.length} smaller changes are not listed.</div> : null}
    </div>
  );
}
