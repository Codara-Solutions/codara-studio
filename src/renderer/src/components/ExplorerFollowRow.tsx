import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import { explorerFollow, type ExplorerFollow } from "@shared/explorer-follow";
import type { Workspace } from "@shared/types";

// One quiet row at the top of the Explorer (DESIGN.md, "Parent folders and
// agents elsewhere"): the active pane works outside the tree, Show it; the
// tree shows the pane's folder, Back.

// The folder each workspace's Explorer shows instead of the workspace, for
// this run of the app only.
const shownRoots = new Map<string, string>();
// Folders main refused to show, for this run: their row would offer a button that does nothing.
const refusedFolders = new Set<string>();

/**
 * The Explorer's root for `workspace` and its follow row. Main resolves and
 * allows the pane's folder (`pty.showFolder`); the renderer only says which
 * folder the row named, and main grants it only when it is main's own choice.
 */
export function useExplorerRoot(
  workspace: Workspace | null,
  activePaneId: string | null,
  activeFolder: string | null,
  activeRepo: string | null,
): { root: string | null; follow: ExplorerFollow; show: () => void; back: () => void } {
  const local = workspace && !workspace.remote ? workspace : null;
  // Read during render, keyed by workspace: switching workspaces never shows
  // the previous one's folder, not even for one frame.
  const [drawn, redraw] = useReducer((count: number) => count + 1, 0);
  const root = local ? (shownRoots.get(local.id) ?? null) : null;
  const treeRoot = root ?? workspace?.cwd ?? null;
  // When main would open another folder than the row named (the pane moved,
  // or its repository holds the home folder), the row names main's folder
  // while it offers the same one it offered when main answered.
  const [moved, setMoved] = useState<{ workspaceId: string; paneId: string; named: string; folder: string } | null>(null);
  const offer = useMemo(
    () => (local && treeRoot ? explorerFollow(local.cwd, treeRoot, activeFolder, activeRepo) : null),
    [local, treeRoot, activeFolder, activeRepo],
  );
  const named = offer?.kind === "show" ? offer.folder : null;
  const correction = moved && moved.workspaceId === local?.id && moved.paneId === activePaneId && moved.named === named ? moved : null;
  // Once the row offers something else, main's earlier answer no longer applies.
  useEffect(() => {
    if (moved && !correction) setMoved(null);
  }, [moved, correction]);
  // A folder main would not open (the home folder, the disk root) is not
  // offered again; `drawn` re-reads the refusals right after one.
  const follow = useMemo((): ExplorerFollow => {
    if (offer?.kind !== "show") return offer;
    const folder = correction?.folder ?? offer.folder;
    return refusedFolders.has(folder) ? null : { kind: "show", folder };
  }, [offer, correction, drawn]);
  const offered = follow?.kind === "show" ? follow.folder : null;
  const show = useCallback(() => {
    if (!local || !activePaneId || !offered || !named) return;
    const id = local.id;
    const paneId = activePaneId;
    void window.spark.pty
      .showFolder(paneId, offered)
      .then((answer) => {
        if (answer.status === "shown") {
          shownRoots.set(id, answer.folder);
          setMoved(null);
        } else if (answer.status === "moved") setMoved({ workspaceId: id, paneId, named, folder: answer.folder });
        else if (answer.status === "refused") refusedFolders.add(offered);
        redraw();
      })
      .catch(() => undefined);
  }, [local, activePaneId, offered, named]);
  const back = useCallback(() => {
    if (local) shownRoots.delete(local.id);
    redraw();
  }, [local]);
  return { root: treeRoot, follow, show, back };
}

const folderName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

export default function ExplorerFollowRow({
  follow,
  workspaceName,
  onShow,
  onBack,
}: {
  follow: ExplorerFollow;
  workspaceName?: string;
  onShow: () => void;
  onBack: () => void;
}) {
  if (!follow) return null;
  const name = folderName(follow.folder);
  return (
    <div
      data-testid="explorer-follow"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        flex: "0 0 auto",
        padding: "4px 10px 4px 14px",
        borderBottom: "1px solid var(--rule-soft)",
        color: "var(--muted)",
        fontSize: 11,
      }}
    >
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {follow.kind === "show" ? (
          <>
            The active pane works in <b style={{ color: "var(--ink-dim)", fontWeight: 600 }}>{name}</b>.
          </>
        ) : (
          "Showing where the active pane works."
        )}
      </span>
      <button
        type="button"
        onClick={() => (follow.kind === "show" ? onShow() : onBack())}
        style={{
          appearance: "none",
          flex: "0 0 auto",
          marginLeft: "auto",
          padding: "1px 6px",
          border: "1px solid var(--rule-strong)",
          borderRadius: 5,
          background: "transparent",
          color: "var(--ink-dim)",
          fontFamily: "var(--font-sans)",
          fontSize: 11,
          whiteSpace: "nowrap",
          cursor: "default",
        }}
      >
        {follow.kind === "show" ? "Show it" : `Back to ${workspaceName || name}`}
      </button>
    </div>
  );
}
