import React, { useRef, useState } from "react";
import type { GitFileChange, GitFileDiffStat, GitFileStatus } from "@shared/types";
import { isHeldActivation } from "../../lib/listKeyboard";
import FileNodeIcon from "../file-icons/LazyFileNodeIcon";
import { statusHint } from "./change-list";
import ConfirmIconButton from "./ConfirmIconButton";
import { focusAfterKeyboardAction, useKeyboardWithin } from "./row-focus";
import {
  IconButton,
  MinusGlyph,
  OpenFileIcon,
  PlusGlyph,
  UndoIcon,
  splitPath,
  statusGlyph,
  statusLabel,
} from "./git-ui";

interface Props {
  file: GitFileChange;
  /** Staged rows render an unstage control; unstaged rows render stage + discard. */
  staged: boolean;
  selected: boolean;
  disabled: boolean;
  onOpenDiff: (file: GitFileChange) => void;
  /** Double-click: open/promote the diff as a persistent (pinned) tab. */
  onPinDiff: (file: GitFileChange) => void;
  onStage: (file: GitFileChange) => void;
  onUnstage: (file: GitFileChange) => void;
  onDiscard: (file: GitFileChange) => void;
  /** Opens the file itself in the editor; absent where the host cannot. */
  onOpenFile?: (file: GitFileChange) => void;
  /**
   * +added/−removed counts for this row. Optional — rows render without the
   * column while stats load or when the backend has no entry for the path.
   */
  stat?: GitFileDiffStat;
  /** Left padding in px; rows inside an unfolded folder sit one step in. */
  indent?: number;
  /** The dimmed folder after the name. Defaults to the file's own folder. */
  folder?: string;
  /** The file is in the repository but outside the workspace's folder. */
  outside?: boolean;
  /** Names the row to its list, which moves focus between rows. */
  rowKey: string;
  /** The list is one Tab stop; this is the row that holds it. */
  tabbable: boolean;
}

// The status letter's colour. Calm on purpose (DESIGN.md, "Source Control"):
// an edit is the accent, a new file is grey, and only a deletion or a
// conflict is red. Nothing here is yellow; yellow is kept for what needs you.
export function letterStyle(status: GitFileStatus): React.CSSProperties {
  switch (status) {
    case "added":
      return { color: "color-mix(in oklab, var(--ok) 85%, var(--muted))" };
    case "untracked":
      return { color: "var(--muted-2)", fontWeight: 500 };
    case "deleted":
    case "conflicted":
      return { color: "var(--danger)" };
    case "renamed":
    case "typechange":
      return { color: "var(--info)" };
    case "modified":
    default:
      return { color: "var(--accent-text)" };
  }
}

export function StatusLetter({ status }: { status: GitFileStatus }): React.ReactElement {
  return (
    <span
      data-testid="change-letter"
      title={statusHint(status)}
      style={{
        flex: "0 0 12px",
        textAlign: "center",
        fontFamily: "var(--font-mono)",
        fontSize: 11,
        fontWeight: 600,
        ...letterStyle(status),
      }}
    >
      {statusGlyph(status)}
    </span>
  );
}

export function DiffNumbers({ stat }: { stat?: GitFileDiffStat }): React.ReactElement | null {
  if (!stat || stat.binary || (stat.additions === 0 && stat.deletions === 0)) return null;
  return (
    <span
      aria-hidden
      style={{
        flex: "0 0 auto",
        display: "inline-flex",
        gap: 4,
        fontFamily: "var(--font-mono)",
        fontSize: 10.5,
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
      }}
    >
      {stat.additions > 0 ? (
        <span style={{ color: "color-mix(in oklab, var(--ok) 80%, var(--muted))" }}>+{stat.additions}</span>
      ) : null}
      {stat.deletions > 0 ? (
        <span style={{ color: "color-mix(in oklab, var(--danger) 80%, var(--muted))" }}>−{stat.deletions}</span>
      ) : null}
    </span>
  );
}

export const ROW_STYLE: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  height: 22,
  paddingRight: 10,
  cursor: "default",
  minWidth: 0,
  transition: "background var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
};

// The folder takes only the room the name leaves (basis 0), so a long folder
// is what truncates, never the file name first.
export const FOLDER_TEXT_STYLE: React.CSSProperties = {
  flex: "1 1 0",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "var(--muted-2)",
  fontFamily: "var(--font-sans)",
  fontSize: 11.5,
};

// One file in a change list, VS Code's way: name, its folder dimmed, the
// line counts and the status letter. On hover, or with the keyboard in the
// row, the counts make way for Open and Discard. Stage and Unstage stay
// visible, and hovering it says what it means. `React.memo`'d: a status poll rebuilds the file
// objects, so an untouched row keeps its old `file` reference and skips the
// render.
const ChangeRow = React.memo(function ChangeRow({
  file,
  staged,
  selected,
  disabled,
  onOpenDiff,
  onPinDiff,
  onStage,
  onUnstage,
  onDiscard,
  onOpenFile,
  stat,
  indent = 22,
  folder,
  outside = false,
  rowKey,
  tabbable,
}: Props) {
  const [hover, setHover] = useState(false);
  const [keyboardWithin, keyboardWithinProps] = useKeyboardWithin();
  const openRef = useRef<HTMLButtonElement>(null);
  const tabIndex = tabbable ? 0 : -1;
  const { dir, name } = splitPath(file.path);
  const ownFolder = folder ?? dir.replace(/\/$/, "");
  // A workspace opened below the repository root still lists the rest of the
  // repository's changes; those say so.
  const shownFolder = outside ? `${ownFolder ? `${ownFolder} · ` : ""}outside this workspace` : ownFolder;
  const actions = (hover || keyboardWithin) && !disabled;
  const description = `${statusLabel(file.status)}: ${file.oldPath ? `${file.oldPath} → ` : ""}${file.path}${outside ? ", outside this workspace" : ""}`;

  return (
    <div
      role="listitem"
      {...keyboardWithinProps}
      data-testid="change-row"
      data-path={file.path}
      data-staged={staged || undefined}
      onClick={() => onOpenDiff(file)}
      onDoubleClick={() => onPinDiff(file)}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      data-outside={outside || undefined}
      title={`${description} (double-click to keep the tab open)`}
      style={{
        ...ROW_STYLE,
        paddingLeft: indent,
        background: selected ? "var(--accent-soft)" : hover ? "var(--hover)" : "transparent",
        // Selected rows carry the app's active-row affordance: an accent edge
        // inset on the left so the marked row reads as state, not decoration.
        boxShadow: selected ? "inset 2px 0 0 var(--accent-edge)" : "none",
      }}
    >
      {/* Its click, from the mouse, Enter or Space, bubbles to the row. */}
      <button
        ref={openRef}
        type="button"
        className="scm-row-open"
        aria-label={description}
        aria-current={selected || undefined}
        data-scm-row={rowKey}
        tabIndex={tabIndex}
        onKeyDown={(e) => {
          if (isHeldActivation(e)) e.preventDefault();
        }}
      >
        <FileNodeIcon name={name.replace(/\/$/, "")} isDir={name.endsWith("/")} size={14} />
        <span
          style={{
            flex: "0 1 auto",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: "var(--ink)",
            fontFamily: "var(--font-sans)",
            fontSize: 12.5,
            textDecoration: file.status === "deleted" ? "line-through" : undefined,
            textDecorationColor: "var(--muted-2)",
          }}
        >
          {name}
        </span>
        <span style={FOLDER_TEXT_STYLE}>{shownFolder}</span>
      </button>

      {!actions && <DiffNumbers stat={stat} />}
      <span
        onClick={(e) => {
          e.stopPropagation();
          focusAfterKeyboardAction(e, openRef.current);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        style={{ flex: "0 0 auto", display: "inline-flex", alignItems: "center", gap: 1 }}
      >
        {actions && onOpenFile && file.status !== "deleted" ? (
          <IconButton title="Open file" onClick={() => onOpenFile(file)} size={20} tabIndex={tabIndex}>
            <OpenFileIcon />
          </IconButton>
        ) : null}
        {staged ? (
          <IconButton title="Unstage changes" disabled={disabled} onClick={() => onUnstage(file)} size={20} tabIndex={tabIndex}>
            <MinusGlyph />
          </IconButton>
        ) : (
          <>
            {actions && (
              <ConfirmIconButton
                title="Discard changes"
                question="Discard?"
                confirmTitle={`Throw away the changes in ${name}. This cannot be undone`}
                owner={openRef}
                tabIndex={tabIndex}
                onConfirm={() => onDiscard(file)}
              >
                <UndoIcon />
              </ConfirmIconButton>
            )}
            <IconButton title="Stage changes" disabled={disabled} onClick={() => onStage(file)} size={20} tabIndex={tabIndex}>
              <PlusGlyph />
            </IconButton>
          </>
        )}
      </span>
      <StatusLetter status={file.status} />
    </div>
  );
});

export default ChangeRow;
