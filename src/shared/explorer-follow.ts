// The Explorer's one row about where the active pane works (DESIGN.md,
// "Source Control", "Parent folders and agents elsewhere"). The tree shows the
// workspace folder; when the active pane works outside it, the row offers that
// folder, and while the tree shows it, the row offers the way back.

export type ExplorerFollow =
  | { kind: "show"; folder: string }
  | { kind: "back"; folder: string }
  | null;

const trimEnd = (value: string) => (value.length > 1 ? value.replace(/[\\/]+$/, "") : value);

/** True when `target` is `root` or a folder below it, on either separator. */
export function isInsideFolder(root: string, target: string): boolean {
  const base = trimEnd(root).replace(/\\/g, "/");
  const path = trimEnd(target).replace(/\\/g, "/");
  if (path === base) return true;
  return path.startsWith(base.endsWith("/") ? base : `${base}/`);
}

/**
 * `treeRoot` is the folder the tree shows, `paneFolder` the folder the active
 * pane works in (its repository when it is in one), null when unknown.
 */
export function explorerFollow(workspaceCwd: string, treeRoot: string, paneFolder: string | null): ExplorerFollow {
  if (trimEnd(treeRoot) !== trimEnd(workspaceCwd)) return { kind: "back", folder: workspaceCwd };
  if (!paneFolder || isInsideFolder(workspaceCwd, paneFolder)) return null;
  return { kind: "show", folder: trimEnd(paneFolder) };
}
