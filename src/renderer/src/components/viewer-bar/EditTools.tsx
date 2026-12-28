import { useContext, useEffect, useRef, type ReactNode, type RefObject } from "react";
import { DocumentFindContext } from "../find/useFindSession";
import { chordMatches, mod } from "../../shortcuts/chord";
import { fmtShortcut, IS_MAC, MOD_KEY } from "../../shortcuts/platform";
import { Glyph } from "./icons";

// The editing controls of every file type, on the viewer bar: the same
// buttons in the same order, and the strip that asks when the file changed on
// disk. Each viewer gives only what it can do.

export function EditTool({ label, keys, pressed, expanded, disabled, folds, onSelect, children }: {
  label: string;
  /** Said in the tooltip. */
  keys?: string;
  pressed?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  /** Leaves a narrow bar; its keys still work. */
  folds?: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`bp-tool bp-tool--icon${pressed ? " is-active" : ""}${folds ? " viewer-tools__folds" : ""}`}
      aria-label={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      title={keys ? `${label} (${keys})` : label}
      disabled={disabled}
      // The file keeps its focus and selection.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
    >
      {children}
    </button>
  );
}

const SAVE_CHORD = mod("s");

// Save's key for as long as Save shows, whatever part of the file has the
// focus: a preview has no keymap, and a page in a webview hands its keys to
// the window. The editor and the grids take the key first and prevent it.
function useSaveKey(save: (() => void) | undefined, toolsRef: RefObject<HTMLElement>) {
  const { active, focused, pane } = useContext(DocumentFindContext);
  const latest = useRef(save);
  latest.current = save;
  const armed = active && save !== undefined;
  useEffect(() => {
    if (!armed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !chordMatches(SAVE_CHORD, event)) return;
      const at = document.activeElement;
      // A docked pane's bar is drawn outside the pane.
      const inside = !!at && (pane?.current?.contains(at) || toolsRef.current?.closest(".viewer-bar")?.contains(at));
      if (!inside) {
        if (!focused || document.querySelector("[aria-modal='true']")) return;
        // Focus on a tab or the file list still means the focused file.
        if (at?.closest("input, textarea, select, [contenteditable='true'], .xterm, webview, [role='dialog'], [data-dock-cell-id]")) return;
      }
      event.preventDefault();
      latest.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [armed, focused, pane, toolsRef]);
}

export function EditTools({ save, undo, redo, children }: {
  /** Given only while there is something to save, so Save shows only then. */
  save?: () => void;
  /** Null: nothing to undo now. Left out: this view has no undo. */
  undo?: (() => void) | null;
  redo?: (() => void) | null;
  children?: ReactNode;
}) {
  const toolsRef = useRef<HTMLSpanElement>(null);
  useSaveKey(save, toolsRef);
  return (
    <span ref={toolsRef} className="viewer-tools">
      {save && (
        <button type="button" className="bp-tool viewer-tools__save" aria-label="Save" title={`Save (${fmtShortcut(MOD_KEY, "S")})`}
          onMouseDown={(event) => event.preventDefault()} onClick={save}>
          <Glyph><path d="M2.4 2h7.2L12 4.4v7.2a.4.4 0 0 1-.4.4H2.4a.4.4 0 0 1-.4-.4V2.4a.4.4 0 0 1 .4-.4ZM4.5 2v3h4V2M4.2 12V8h5.6v4" /></Glyph>
          <span className="viewer-tools__word">Save</span>
        </button>
      )}
      {undo !== undefined && (
        <EditTool label="Undo" keys={fmtShortcut(MOD_KEY, "Z")} folds disabled={!undo} onSelect={() => undo?.()}>
          <Glyph><path d="M4.6 2.4 2 5l2.6 2.6M2 5h6.2a3.3 3.3 0 0 1 0 6.6H5" /></Glyph>
        </EditTool>
      )}
      {redo !== undefined && (
        <EditTool label="Redo" keys={IS_MAC ? fmtShortcut("⇧", MOD_KEY, "Z") : fmtShortcut(MOD_KEY, "Y")} folds disabled={!redo} onSelect={() => redo?.()}>
          <Glyph><path d="M9.4 2.4 12 5 9.4 7.6M12 5H5.8a3.3 3.3 0 0 0 0 6.6H9" /></Glyph>
        </EditTool>
      )}
      {children}
    </span>
  );
}

/** Edits here, and another version on disk (or none): the person picks. */
export function DiskConflict({ gone, onReload, onKeep }: { gone?: boolean; onReload: () => void; onKeep: () => void }) {
  return (
    <div className="viewer-strip" role="alert">
      <strong>{gone ? "File deleted or moved" : "File changed on disk"}</strong>
      <span>Your edits are not saved.</span>
      {!gone && <button type="button" className="spark-btn" onClick={onReload}>Reload from disk</button>}
      <button type="button" className="spark-btn" onClick={onKeep}>Keep my edits</button>
    </div>
  );
}
