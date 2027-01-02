import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  FsEntry,
  GitFileChange,
  Workspace,
  WorkspaceGroup,
} from "@shared/types";
import type { GitHubWorkQueueItem } from "@shared/github";
import { isRemotePath, workspaceSshHost } from "@shared/remote";
import { WORKSPACE_COLORS, workspaceAccentInk } from "@shared/workspace-colors";
import type { SharedGitStatus } from "../git/useSharedGitStatus";
import type { SourceRepo } from "../git/useSourceRepo";
import type { ChatStatusTone } from "./chat/timeline";
import { statusToneColor, toneWantsAttention } from "./chat/timeline";
import { PlusIcon } from "./icons";
import { agentClientLabel } from "../notifications/agent-worktree-toast";
import type { ProjectCatalog, ProjectDocuments, TeamProject } from "@shared/project-catalog";
import ComputersRail from "./computers/ComputersRail";
import { openComputersSettings } from "./computers/computersStore";
import { WorkspaceSetup } from "./WorkspaceSetup";
import FileTree from "./FileTree";
import ExplorerFollowRow, { useExplorerRoot } from "./ExplorerFollowRow";
import AnchoredMenu from "./chat/composer/AnchoredMenu";
import WorkspaceIconPicker from "./WorkspaceIconPicker";
import { WorkspaceStatusLine } from "./workspace-status/WorkspaceStatusChip";
import { RailDot, WorkspaceAgentsLine } from "./workspace-status/WorkspaceAgentsLine";
import { useAgentLinesOf } from "./workspace-status/agentLinesStore";
import { AgentSleepMenuItem } from "./rail/AgentSleepMenuItem";
import { WorkspacePinGrid, WorkspacePinKey, loadPinAsGrid, unpinWorkspace, useWorkspacePin } from "./rail/WorkspacePin";
import { Chevron, ExternalWorktreeRow, WorkspaceChildren, WorktreeAgentAge, WorktreeName, WorktreeRowAgent } from "./rail/WorkspaceChildren";
import {
  CleanUpConfirm,
  RailCleanUpNotices,
  RailRemovingContext,
  useRailCleanUp,
  type RailCleanUpAnswer,
  type RailCleanUpEntry,
} from "./rail/RailCleanUp";
import { setRailFold, useRailFold } from "./rail/railFolds";
import WorkspaceStatusPicker from "./workspace-status/WorkspaceStatusPicker";
import { setWorkspaceStatus, useUserWorkspaceStatus } from "./workspace-status/workspaceStatusStore";
import { WorkspaceIconGlyph, workspaceIconId } from "./workspace-icons";
import { resolveWorkspaceAccent } from "../lib/workspace-accent";
import { useTheme } from "../theme/theme-context";
import {
  CATCH_UP_MIN_H,
  PANEL_HEADER_H,
  PANEL_SECTION_KEYS,
  catchUpMaxHeight,
  clampCatchUpHeight,
  panelStackStyles,
  LEFT_WIDTH_RANGE,
  RIGHT_WIDTH_RANGE,
  type PanelSectionKey,
  type PanelSide,
} from "../panels/usePanelLayout";
import { moveGroupNeighbours, useReorderMotion } from "../lib/selectionMotion";
import ResizeHandle from "../panels/ResizeHandle";
import SectionHeader from "../panels/SectionHeader";
import AgentsRailSwitch, { AgentLinesPublisher } from "./agent-board/AgentsRailSwitch";
import { useTip } from "./tooltip/Tooltip";
import { useRailView } from "./agent-board/railView";

// Its code loads only while the setting is on.
const CatchUpPanel = React.lazy(() => import("./catch-up/CatchUpPanel"));
const GitPanel = React.lazy(() => import("./git/GitPanel"));
import {
  beforeItemForVerticalPlan,
  planVerticalReorder,
  railAutoScrollDelta,
  type VerticalReorderSlot,
} from "./workspaceReorder";
import { PullRequestMark } from "../git/PullRequestMark";
import { setRepositoryWatched, usePullRequestWatch } from "../git/pullRequestWatchStore";
import { railRowMerged, type WorktreeRailCleanupResult, type WorktreeRailExternal, type WorktreeRailState } from "@shared/worktree-cleanup";
import {
  buildRailFamily,
  buildRailTree,
  RAIL_TREE_OPTIONS,
  railFamilyAgentCount,
  railMergeState,
  type RailTree,
} from "@shared/rail-tree";
import { workspaceAgentsMark, type AgentLine } from "@shared/agent-status";
import { shortWorktreeNames } from "@shared/worktree-names";

const PANEL_SECTION_MIME = "application/x-codara-panel-section";
const WORKSPACE_ROW_MIME = "application/x-codara-workspace-row";
const WORKSPACE_GROUP_MIME = "application/x-codara-workspace-group";
// Reorder scopes: the rail is not one list but several. The top level holds
// unfiled workspaces and folder cards; every expanded folder owns a second,
// nested list of its members. Each gets its own cached geometry and its own
// ghost slot, keyed by these ids.
const RAIL_SCOPE_TOP = "top";
const RAIL_SCOPE_GROUP_PREFIX = "group:";
const railScopeForGroup = (groupId: string): string => `${RAIL_SCOPE_GROUP_PREFIX}${groupId}`;
// Below this width the full tracked uppercase label no longer fits beside the
// workspace count and the fixed 20px "+" action, so the header swaps in "WS".
// Derived from the SectionHeader band rather than guessed: 12px row padding
// (5 + 7) + 14px drag slot + 16px chevron slot + 88px for "WORKSPACES"
// (10px/700 Inter at 0.15em tracking, measured in Chromium) + 12px for the
// two-digit count + 4 × 7px inner gaps + 6px gap to the action cluster + one
// 20px action ≈ 196px. Rounded to 200 for a few px of guard against wider
// fallback fonts. Was 250 back when the band carried four 20px actions.
const COMPACT_WORKSPACE_HEADER_WIDTH = 200;

const SECTION_LABELS: Record<PanelSectionKey, string> = {
  workspaces: "Workspaces",
  graph: "Source Control",
  explorer: "Explorer",
  catchUp: "Catch-up",
};

// User-dragged heights for external Explorer folder trees, keyed by folder
// path. Renderer-local presentation state (like tab layouts in localStorage),
// deliberately not part of AppState.
const EXTERNAL_HEIGHTS_KEY = "spark.explorer.externalFolderHeights";
// One row plus the tree's vertical padding — the smallest useful tree.
const EXTERNAL_TREE_MIN_H = 34;
// Dragging an external tree taller stops here so the primary workspace tree
// always keeps a usable strip of the section.
const EXTERNAL_TREE_RESERVED_H = 140;

function readExternalFolderHeights(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(EXTERNAL_HEIGHTS_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    const out: Record<string, number> = {};
    for (const [path, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) out[path] = value;
    }
    return out;
  } catch {
    return {};
  }
}

// Escape a string for use inside a quoted CSS attribute selector (Windows
// paths are full of backslashes, which CSS treats as escapes).
function cssAttrValue(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

function folderBasename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

// Live preview of where a rail drag would land. Derived entirely from
// planVerticalReorder, so what the rail paints and what the drop commits come
// from one calculation.
interface ReorderPreview {
  /** Which list this preview belongs to: "top", or `group:<folder id>`. */
  scope: string;
  draggedId: string;
  /** Landing index within this list minus the dragged item. */
  insertIndex: number;
  /**
   * False for a "home" drop (releasing here changes nothing): the ghost slot
   * fades out rather than promising a move the drop will not make.
   */
  changed: boolean;
  /** Content-space box of the ghost slot — the hole the rows slid apart to open. */
  ghostStart: number;
  ghostHeight: number;
  /** translateY px per item id; absent means 0. */
  offsets: Record<string, number>;
}

interface RailProps {
  side: PanelSide;
  sections: PanelSectionKey[];
  draggingSection: PanelSectionKey | null;
  workspaces: Workspace[];
  workspaceGroups: WorkspaceGroup[];
  workspaceRailOrder: string[];
  activeId: string | null;
  editingId: string | null;
  width: number;
  activeWorkspace: Workspace | null;
  // Per-workspace status-tone rollup (the max-attention tone across that
  // workspace's runs). Drives the small status dot on each rail row. App
  // passes a memoized object so this prop stays referentially stable and the
  // rail's React.memo keeps holding off unrelated re-renders.
  toneByWorkspaceId?: Record<string, ChatStatusTone | null>;
  // Per-workspace "something inside is working" flag (a live run
  // or a manual terminal agent mid-turn). Spins the workspace color dot. App
  // passes a memoized object so this prop stays referentially stable like
  // toneByWorkspaceId.
  workingByWorkspaceId?: Record<string, boolean>;
  // Per-workspace agent census (Cora managers and running workers plus every
  // manual terminal agent, idle or not) and how many are mid-turn. Renders
  // the quiet count at the row's right edge; zero hides it. Memoized by App
  // like the maps above.
  agentsByWorkspaceId?: Record<string, { total: number; working: number; sleeping?: number }>;
  // Per-workspace tabs and how many run (tabs/railTabCount): the number at
  // the row's right edge, top-level and nested rows alike; zero tabs hides it.
  tabCountsByWorkspaceId?: Record<string, { open: number; running: number }>;
  // Current git branch per workspace for the row subtitle; null/absent hides it.
  branchByWorkspaceId?: Record<string, string | null>;
  // Merge and folder state of each copy-branch workspace (useWorktreeRailStates):
  // the "merged" mark and the row's Clean up.
  worktreeByWorkspaceId?: Record<string, WorktreeRailState>;
  // The first read of those states finished (useWorktreeRailStates).
  worktreeStatesLoaded?: boolean;
  // Worktrees of the rail's repositories made outside Codara, listed under
  // their project (useWorktreeRailStates), and opening one in the rail.
  externalWorktrees?: readonly WorktreeRailExternal[];
  onOpenExternalWorktree?: (entry: WorktreeRailExternal) => void;
  // Clean up a merged worktree, or remove a workspace whose folder is gone.
  // answer carries the fingerprints of a "confirm" answer the user
  // accepted; null means there was nothing to report.
  onCleanUpWorkspace?: (id: string, answer?: RailCleanUpAnswer) => Promise<WorktreeRailCleanupResult | null>;
  // The first section's share when exactly two sections are stacked here.
  split: number;
  collapsed: Record<PanelSectionKey, boolean>;
  activePath: string | null;
  onActivate: (id: string) => void;
  onEdit: (id: string) => void;
  onChange: (id: string, patch: Partial<Workspace>) => void;
  onPreviewColor: (id: string, color: string) => void;
  onCreateCopyBranch: (id: string) => void;
  onDelete: (id: string) => void;
  onMoveWorkspace: (
    workspaceId: string,
    groupId: string | null,
    beforeWorkspaceId: string | null,
  ) => void;
  onCreateWorkspaceGroup: () => string;
  onChangeWorkspaceGroup: (id: string, patch: Partial<WorkspaceGroup>) => void;
  onReorderWorkspaceRailItem: (id: string, beforeItemId: string | null) => void;
  onDeleteWorkspaceGroup: (id: string) => void;
  onCloseEditor: () => void;
  // Optional folder id: the new workspace lands inside that folder.
  onCreate: (groupId?: string) => void;
  onOpenProject?: (project: TeamProject, attach: boolean) => Promise<void>;
  // Opens the SSH connect dialog to add a remote (VPS) workspace, optionally
  // straight into a folder.
  onCreateRemote: (groupId?: string) => void;
  onSplitChange: (ratio: number) => void;
  onToggleSection: (section: PanelSectionKey) => void;
  onMoveSection: (section: PanelSectionKey, side: PanelSide, index: number) => void;
  onSectionDragStart: (section: PanelSectionKey) => void;
  onSectionDragEnd: () => void;
  onOpenGitHubQueueItem: (item: GitHubWorkQueueItem) => Promise<boolean>;
  onOpenFile: (absolutePath: string) => void;
  onOpenFileEntry: (entry: FsEntry, options?: { preview?: boolean; toSide?: boolean }) => void;
  onDeleteFile: (path: string) => void;
  onRenameFile: (oldPath: string, entry: FsEntry) => void;
  onRunPlan?: (entry: FsEntry) => void;
  // The Catch-up panel under the file tree (Settings, Sessions, Catch-up).
  catchUpEnabled?: boolean;
  // Its open height in px, shared by both panels (usePanelLayout).
  catchUpHeight: number;
  onCatchUpHeightChange: (height: number) => void;
  // Shared git status (owned by App) — feeds the Source Control panel and
  // the explorer's changed-file decorations from one poll.
  git: SharedGitStatus;
  /** The repository Source Control shows (App's useSourceRepo). */
  sourceRepo: SourceRepo;
  onOpenDiffTab: (file: GitFileChange, options?: { pin?: boolean }) => void;
  onOpenCommitDiffTab: (path: string, hash: string, options?: { pin?: boolean }) => void;
  activeDiffTarget: { path: string; staged: boolean } | null;
  // Explorer context-menu "Open Changes" for a changed file (absolute path).
  onOpenDiffForPath: (absolutePath: string) => void;
  // Attach a local folder outside the workspace cwd as an extra Explorer root
  // (OS folder picker), and detach one (reference removal only, never disk).
  onAddExternalFolder: () => void;
  onRemoveExternalFolder: (workspaceId: string, folderPath: string) => void;
}

// Memoized: App hoists every prop to a stable reference (the `workspaces`
// array changes only on a real workspace mutation; `onActivate`/`onEdit`/
// `onChange`/`onDelete`/`onCloseEditor`/`onCreate` are all useCallback). So
// the rail skips re-renders driven by unrelated App state — most importantly
// the live `--accent` color drag, which previously repainted the whole rail.
/**
 * Which workspaces point at a folder that is not on disk right now.
 *
 * Only LOCAL workspaces are checked. An SSH workspace's cwd is a virtual
 * `ssh://<host>/...` path that never exists locally, so testing it would mark
 * every remote workspace missing; a copy-branch worktree is a real local
 * directory and is checked normally.
 *
 * Re-checked when the workspace set changes and on window focus, which is when
 * a folder the user just moved in Finder would have changed underneath us. The
 * result is presentation-only — nothing here removes or rewrites a workspace.
 */
function useMissingWorkspaces(workspaces: Workspace[]): Set<string> {
  const [missing, setMissing] = useState<Set<string>>(() => new Set());
  const local = workspaces.filter((workspace) => !workspace.remote && !isRemotePath(workspace.cwd));
  const localKey = local
    .map((workspace) => `${workspace.id}\u0000${workspace.cwd}`)
    .join("\u0001");

  useEffect(() => {
    let alive = true;
    const check = async () => {
      const results = await Promise.all(
        local.map(async (workspace) => {
          try {
            const result = await window.spark.fs.pathExists({ target: workspace.cwd });
            return result?.exists === false ? workspace.id : null;
          } catch {
            // An errored probe is not evidence of absence — leave the row alone
            // rather than striking through a workspace that is probably fine.
            return null;
          }
        }),
      );
      if (!alive) return;
      const next = new Set(results.filter((id): id is string => id !== null));
      setMissing((current) =>
        current.size === next.size && [...next].every((id) => current.has(id)) ? current : next,
      );
    };
    void check();
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
    };
    // localKey collapses the id+cwd pairs so this re-runs when a workspace is
    // added, removed, or repointed — but not on every unrelated rail render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localKey]);

  return missing;
}

function WorkspaceRail(props: RailProps) {
  const {
    side,
    sections: layoutSections,
    draggingSection,
    workspaces,
    width,
    onCreate,
    split,
    collapsed,
    onSplitChange,
    onToggleSection,
    onMoveSection,
    onSectionDragStart,
    onSectionDragEnd,
  } = props;
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  // Catch-up keeps its place in the layout while it is off (or there is no
  // workspace to catch up on), but is not drawn; drops land by the sections shown.
  const showCatchUp = props.catchUpEnabled === true && props.activeWorkspace !== null;
  const sections = useMemo(
    () => (showCatchUp ? layoutSections : layoutSections.filter((section) => section !== "catchUp")),
    [showCatchUp, layoutSections],
  );
  const layoutIndex = (index: number): number =>
    index < sections.length ? layoutSections.indexOf(sections[index]) : layoutSections.length;
  // Nothing to catch up on folds the section to its header line.
  const [catchUpEmpty, setCatchUpEmpty] = useState(true);
  const missingWorkspaceIds = useMissingWorkspaces(workspaces);
  // Worktrees whose project is in the rail hang under it rather than in the
  // top-level list or a folder (see WorkspaceFamily), also when the project
  // is a folder that holds their repository. App orders with the same tree.
  const railTree = useMemo(
    () => buildRailTree(workspaces, props.workspaceRailOrder, RAIL_TREE_OPTIONS),
    [workspaces, props.workspaceRailOrder],
  );
  const workspaceById = useMemo(() => new Map(workspaces.map((workspace) => [workspace.id, workspace])), [workspaces]);
  const externalByProject = useMemo(() => {
    const out = new Map<string, WorktreeRailExternal[]>();
    // One opened in the rail since main last listed it is a row already.
    const trim = (path: string) => path.replace(/[\\/]+$/, "");
    const rows = new Set(workspaces.map((workspace) => trim(workspace.cwd)));
    for (const entry of props.externalWorktrees ?? []) {
      if (rows.has(trim(entry.path))) continue;
      const list = out.get(entry.projectId);
      if (list) list.push(entry);
      else out.set(entry.projectId, [entry]);
    }
    return out;
  }, [props.externalWorktrees, workspaces]);
  // Workspace rows can be reordered within a folder or dropped onto another
  // folder. The transfer payload makes the gesture work even when Workspaces
  // is rendered in the opposite rail; local state is only visual feedback.
  const [wsDragId, setWsDragId] = useState<string | null>(null);
  const wsDragIdRef = useRef<string | null>(null);
  const [groupDragId, setGroupDragId] = useState<string | null>(null);
  const groupDragIdRef = useRef<string | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [catalog, setCatalog] = useState<ProjectCatalog | null>(null);
  const menuRequest = useRef(0);
  const closeCreateMenu = () => {
    menuRequest.current++;
    setCreateMenuOpen(false);
    setCatalog(null);
  };
  const chooseLocal = () => {
    closeCreateMenu();
    onCreate();
  };
  const newWorkspace = async () => {
    const request = ++menuRequest.current;
    const list = await window.spark.projects.list().catch(() => null);
    if (request !== menuRequest.current) return;
    if (props.onOpenProject && list && (list.error || list.projects.length)) setCatalog(list);
    else chooseLocal();
  };
  const createBtnRef = useRef<HTMLButtonElement>(null);
  // The workspaces scroll container — passed to the rail's AnchoredMenus as
  // their flip boundary so a menu near the section's end opens upward instead
  // of overhanging the section stacked below (Source Control / Explorer).
  const wsScrollRef = useRef<HTMLDivElement | null>(null);
  const { begin: beginLift, settle: settleDrop } = useReorderMotion(wsScrollRef, "top");
  const [railView, setRailView] = useRailView();
  const explorerRoot = useExplorerRoot(
    props.activeWorkspace ?? null,
    props.sourceRepo.activePaneId,
    props.sourceRepo.activeFolder,
    props.sourceRepo.activeRepo,
  );
  const projectRoot = !sections.includes("explorer") || props.activeWorkspace?.remote || props.activeWorkspace?.copyBranch
    ? undefined : props.activeWorkspace?.cwd;
  const [shared, setShared] = useState(() => new Map<string, ProjectDocuments>());
  useEffect(() => {
    if (!projectRoot || explorerRoot.root !== projectRoot) return;
    let version = 0;
    let watching = false;
    let pending: number | undefined;
    const refresh = async () => {
      const current = ++version;
      const info = await window.spark.projects.documents(projectRoot).catch(() => null);
      if (current !== version) return;
      watching = !!info;
      setShared((previous) => {
        const old = previous.get(projectRoot);
        if (old?.documents === info?.documents && old?.available === info?.available && old?.shortcut === info?.shortcut) return previous;
        const next = new Map(previous);
        if (info) next.set(projectRoot, info);
        else next.delete(projectRoot);
        return next;
      });
    };
    void refresh();
    window.addEventListener("focus", refresh);
    const unsubscribe = window.spark.fs.onChanged(({ root, dirs }) => {
      if (!watching || root !== projectRoot || !dirs.includes(root)) return;
      window.clearTimeout(pending);
      pending = window.setTimeout(refresh, 150);
    });
    return () => {
      version++;
      window.clearTimeout(pending);
      window.removeEventListener("focus", refresh);
      unsubscribe();
    };
  }, [projectRoot, explorerRoot.root]);
  // A workspace being named (a new one, a rename) is named in the list.
  useEffect(() => {
    if (props.editingId) setRailView("workspaces");
  }, [props.editingId, setRailView]);
  // ── Rail reorder ─────────────────────────────────────────────────────────
  // The gesture is owned by the LIST, not by the individual rows — the same
  // shape the tab strip uses. One hit-test against one cached geometry, so
  // there are no dead pixels in the gaps between rows or in the empty run past
  // the last one (dropping there used to be a silent cancel), and no per-row
  // indicator that can get stranded when a fast drag skips a dragleave.
  //
  // There are two independent lists ("scopes"): the top level, and each
  // expanded folder's member list. A workspace can be dragged between them; a
  // folder only ever reorders within the top level.
  const memberListRefs = useRef(new Map<string, HTMLDivElement>());
  // Geometry is measured ONCE per scope per gesture. Re-measuring mid-drag
  // would read the live transforms of the sliding rows, and moving boundaries
  // make the insertion index oscillate whenever the pointer rests near a
  // midpoint. Content coordinates also survive the edge auto-scroll below.
  const reorderSlotsRef = useRef(new Map<string, VerticalReorderSlot[]>());
  // Height of the item in flight, captured at dragstart. Only consulted when
  // it lands in a list it did not come from, which has no slot to measure.
  const dragHeightRef = useRef(0);
  const dragPointerRef = useRef<number | null>(null);
  const dragScopeRef = useRef<string | null>(null);
  const autoScrollRef = useRef<number | null>(null);
  // Dimming the source is deferred one frame: doing it synchronously in
  // dragstart can be caught by the browser's drag-image snapshot, handing the
  // user a drag image that is already faded.
  const dragDimFrameRef = useRef<number | null>(null);
  const [reorderPreview, setReorderPreview] = useState<ReorderPreview | null>(null);
  const reorderPreviewRef = useRef<ReorderPreview | null>(null);
  const [railCtxMenu, setRailCtxMenu] = useState<{
    x: number;
    y: number;
    // The scroll container the right-click landed in — the menu's anchor
    // region, so scroll-close can test "did the scrolled thing move ME".
    anchor: HTMLElement;
  } | null>(null);

  // Section-divider drag: snapshot the split ratio and the body height at
  // drag start, then translate a pointer delta into a ratio delta. The hook's
  // setter clamps, so an over-drag is harmless.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const splitAtDragStart = useRef(split);
  const bodyHeightAtDragStart = useRef(1);
  const catchUpAtDragStart = useRef(0);
  // The panel body's height, measured only while Catch-up is in it: its
  // height is capped so the sections beside it keep their minimum.
  const [bodyHeight, setBodyHeight] = useState(0);
  const measuresBody = showCatchUp && layoutSections.includes("catchUp");
  useEffect(() => {
    const node = bodyRef.current;
    if (!measuresBody || !node) return undefined;
    setBodyHeight(node.clientHeight);
    const observer = new ResizeObserver(() => setBodyHeight(node.clientHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, [measuresBody]);

  // External-folder tree heights, dragged via the divider above each attached
  // folder. State drives layout live during the drag; the ref mirror lets the
  // drag-end handler persist the latest values without a stale closure.
  const [externalHeights, setExternalHeights] = useState<Record<string, number>>(
    readExternalFolderHeights,
  );
  const externalHeightsRef = useRef(externalHeights);
  externalHeightsRef.current = externalHeights;
  const externalDragStart = useRef({ startH: 0, maxH: 0 });

  const accent = props.activeWorkspace?.color || "var(--accent)";
  const workspaceGroupById = useMemo(
    () => new Map(props.workspaceGroups.map((group) => [group.id, group])),
    [props.workspaceGroups],
  );
  const unfiledWorkspaces = workspaces.filter((workspace) =>
    (!workspace.groupId || !workspaceGroupById.has(workspace.groupId)) && !railTree.parentOf.has(workspace.id));
  const unfiledWorkspaceById = new Map(unfiledWorkspaces.map((workspace) => [workspace.id, workspace]));
  const eligibleRailIds = new Set([...unfiledWorkspaceById.keys(), ...workspaceGroupById.keys()]);
  const topLevelItemIds: string[] = [];
  const seenRailIds = new Set<string>();
  for (const id of props.workspaceRailOrder) {
    if (!eligibleRailIds.has(id) || seenRailIds.has(id)) continue;
    seenRailIds.add(id);
    topLevelItemIds.push(id);
  }
  for (const id of eligibleRailIds) {
    if (!seenRailIds.has(id)) topLevelItemIds.push(id);
  }
  const compactWorkspaceHeader = width < COMPACT_WORKSPACE_HEADER_WIDTH;
  const pairSections = sections.filter((section) => section !== "catchUp");
  const catchUpHere = sections.includes("catchUp");
  const catchUpFolded = collapsed.catchUp || catchUpEmpty;
  const catchUpMax = catchUpMaxHeight(sections, collapsed, bodyHeight);
  const catchUpHeight = clampCatchUpHeight(props.catchUpHeight, catchUpMax);
  const slots = panelStackStyles(sections, split, collapsed, { height: catchUpHeight, folded: catchUpFolded });
  const canResizePair = pairSections.length === 2;
  // The divider next to Catch-up sets its height. Above it, dragging down
  // makes it shorter; below it (Catch-up moved to the top), taller.
  const catchUpResizable = catchUpHere && !catchUpFolded && pairSections.some((section) => !collapsed[section]);
  // Updated eagerly as well as on render: two key presses can land before
  // the next render, and the second must start from the first.
  const catchUpLive = useRef(catchUpHeight);
  catchUpLive.current = catchUpHeight;
  const resizeCatchUp = (from: number, delta: number, catchUpBelow: boolean) => {
    const next = clampCatchUpHeight(from + (catchUpBelow ? -delta : delta), catchUpMax);
    catchUpLive.current = next;
    props.onCatchUpHeightChange(next);
  };

  const canAcceptPanelSection = (event: React.DragEvent): boolean => {
    if (draggingSection) return true;
    return Array.from(event.dataTransfer.types).includes(PANEL_SECTION_MIME);
  };

  const sectionFromEvent = (event: React.DragEvent): PanelSectionKey | null => {
    const raw = event.dataTransfer.getData(PANEL_SECTION_MIME) || draggingSection || "";
    return isPanelSectionKey(raw) ? raw : null;
  };

  const markDropAt = (event: React.DragEvent, index: number) => {
    if (!canAcceptPanelSection(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    setDropIndex(index);
  };

  const dropAt = (event: React.DragEvent, index: number) => {
    if (!canAcceptPanelSection(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const section = sectionFromEvent(event);
    if (section) onMoveSection(section, side, layoutIndex(index));
    setDropIndex(null);
    onSectionDragEnd();
  };

  const headerDrag = (section: PanelSectionKey) => ({
    draggable: true,
    dragging: draggingSection === section,
    onDragStart: (event: React.DragEvent<HTMLButtonElement>) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(PANEL_SECTION_MIME, section);
      event.dataTransfer.setData("text/plain", SECTION_LABELS[section]);
      onSectionDragStart(section);
    },
    onDragEnd: () => {
      setDropIndex(null);
      onSectionDragEnd();
    },
  });

  const isWorkspaceDrag = (event: React.DragEvent): boolean => {
    if (draggingSection) return false;
    if (
      groupDragIdRef.current !== null ||
      Array.from(event.dataTransfer.types).includes(WORKSPACE_GROUP_MIME)
    ) {
      return false;
    }
    return wsDragIdRef.current !== null || Array.from(event.dataTransfer.types).some((type) =>
      type === WORKSPACE_ROW_MIME || type === "text/plain");
  };

  const isWorkspaceGroupDrag = (event: React.DragEvent): boolean => {
    if (draggingSection || wsDragIdRef.current !== null) return false;
    return groupDragIdRef.current !== null ||
      Array.from(event.dataTransfer.types).includes(WORKSPACE_GROUP_MIME);
  };

  const draggedWorkspaceGroupId = (event: React.DragEvent): string | null => {
    const candidate = event.dataTransfer.getData(WORKSPACE_GROUP_MIME) || groupDragIdRef.current;
    return candidate && props.workspaceGroups.some((group) => group.id === candidate)
      ? candidate
      : null;
  };

  const draggedWorkspaceId = (event: React.DragEvent): string | null => {
    for (const candidate of [
      event.dataTransfer.getData(WORKSPACE_ROW_MIME),
      event.dataTransfer.getData("text/plain"),
      wsDragIdRef.current,
    ]) {
      if (candidate && workspaces.some((workspace) => workspace.id === candidate)) return candidate;
    }
    return null;
  };

  const stopRailAutoScroll = () => {
    if (autoScrollRef.current === null) return;
    cancelAnimationFrame(autoScrollRef.current);
    autoScrollRef.current = null;
  };

  const clearReorderPreview = () => {
    reorderPreviewRef.current = null;
    setReorderPreview((current) => (current === null ? current : null));
  };

  // Everything a gesture allocates — cached geometry, the auto-scroll frame,
  // the deferred dim, the preview. Every teardown path runs through here so
  // none of them can leave half the state behind.
  const endRailGesture = () => {
    stopRailAutoScroll();
    if (dragDimFrameRef.current !== null) cancelAnimationFrame(dragDimFrameRef.current);
    dragDimFrameRef.current = null;
    reorderSlotsRef.current.clear();
    dragPointerRef.current = null;
    dragScopeRef.current = null;
    dragHeightRef.current = 0;
    clearReorderPreview();
  };

  const clearWorkspaceDrag = () => {
    wsDragIdRef.current = null;
    setWsDragId(null);
    endRailGesture();
  };

  const clearWorkspaceGroupDrag = () => {
    groupDragIdRef.current = null;
    setGroupDragId(null);
    endRailGesture();
  };

  const clearRailDrag = () => {
    clearWorkspaceDrag();
    clearWorkspaceGroupDrag();
  };

  // Safety net: dragend is delivered to the drag SOURCE row, and a row that
  // unmounts mid-drag (a folder popover closing, a row re-parenting between
  // group and top level) never receives it — wedging the dimmed "dragging"
  // ghost on that row indefinitely. While any rail drag is live, also listen
  // at the window so every way a drag can end clears the visual state.
  useEffect(() => {
    if (wsDragId === null && groupDragId === null) return undefined;
    const end = () => clearRailDrag();
    window.addEventListener("dragend", end);
    window.addEventListener("drop", end);
    // A drag that leaves the window entirely (onto another app, or the window
    // losing focus behind a dialog) fires neither of the above here.
    window.addEventListener("blur", end);
    return () => {
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", end);
      window.removeEventListener("blur", end);
    };
    // The clear helpers only touch stable refs/setters — ids are the gate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsDragId, groupDragId]);

  // Unmount mid-drag (the section moved to the other rail, the workspace
  // switched): never leave an animation frame scheduled behind us.
  useEffect(() => () => {
    if (autoScrollRef.current !== null) cancelAnimationFrame(autoScrollRef.current);
    if (dragDimFrameRef.current !== null) cancelAnimationFrame(dragDimFrameRef.current);
  }, []);

  const listNodeForScope = (scope: string): HTMLElement | null =>
    scope === RAIL_SCOPE_TOP ? wsScrollRef.current : memberListRefs.current.get(scope) ?? null;

  // Only the top-level list scrolls; member lists ride inside it, so their
  // content space is just their own box.
  const scrollTopForScope = (node: HTMLElement, scope: string): number =>
    scope === RAIL_SCOPE_TOP ? node.scrollTop : 0;

  // Direct children only: a folder card is one item of the TOP list, and the
  // member rows nested inside it belong to the folder's own list, not this one.
  const railItemElements = (node: HTMLElement): HTMLElement[] =>
    Array.from(node.children).filter((child): child is HTMLElement =>
      child instanceof HTMLElement && Boolean(railItemId(child)));

  const railItemId = (element: HTMLElement): string =>
    element.dataset.workspaceId || element.dataset.workspaceGroupId || "";

  // A project's worktrees render as a sibling block right after its row, and
  // move with it: the item spans both.
  const railItemBottom = (element: HTMLElement): number => {
    const next = element.nextElementSibling;
    const children = next instanceof HTMLElement && next.dataset.railChildrenOf === railItemId(element) ? next : null;
    return (children ?? element).getBoundingClientRect().bottom;
  };

  const measureRailSlots = (scope: string): VerticalReorderSlot[] => {
    const node = listNodeForScope(scope);
    if (!node) return [];
    const listTop = node.getBoundingClientRect().top;
    const scrollTop = scrollTopForScope(node, scope);
    // Undo this scope's live preview transforms, so a mid-gesture re-measure
    // reads layout positions rather than where the rows have slid to.
    const offsets = reorderPreviewRef.current?.scope === scope
      ? reorderPreviewRef.current.offsets
      : undefined;
    return railItemElements(node).map((element) => {
      const id = railItemId(element);
      const rect = element.getBoundingClientRect();
      const shift = offsets?.[id] ?? 0;
      const start = rect.top - listTop + scrollTop - shift;
      const end = railItemBottom(element) - listTop + scrollTop - shift;
      // Past the project's own row a drop lands after its worktrees.
      return end > start + rect.height + 0.5
        ? { id, start, end, split: start + rect.height / 2 }
        : { id, start, end };
    });
  };

  // Cached geometry, refreshed only when the list's membership changed under
  // the drag (an agent creating or deleting a workspace mid-gesture).
  const ensureRailSlots = (scope: string): VerticalReorderSlot[] => {
    const node = listNodeForScope(scope);
    const cached = reorderSlotsRef.current.get(scope);
    if (node && cached) {
      const live = railItemElements(node).map(railItemId);
      if (live.length === cached.length && live.every((id, index) => id === cached[index].id)) {
        return cached;
      }
    }
    const next = measureRailSlots(scope);
    reorderSlotsRef.current.set(scope, next);
    return next;
  };

  // A folder card only reorders among the top-level items — it cannot be
  // filed inside another folder. A workspace can land in any list.
  const railDragIdForScope = (scope: string): string | null => {
    if (groupDragIdRef.current) {
      return scope === RAIL_SCOPE_TOP ? groupDragIdRef.current : null;
    }
    return wsDragIdRef.current;
  };

  const railPointerY = (node: HTMLElement, scope: string, clientY: number): number =>
    clientY - node.getBoundingClientRect().top + scrollTopForScope(node, scope);

  const applyRailPlanAt = (scope: string, clientY: number) => {
    const draggedId = railDragIdForScope(scope);
    const node = listNodeForScope(scope);
    if (!draggedId || !node) return;
    dragPointerRef.current = clientY;
    dragScopeRef.current = scope;
    const slots = ensureRailSlots(scope);
    const plan = planVerticalReorder(
      slots,
      draggedId,
      railPointerY(node, scope, clientY),
      dragHeightRef.current,
    );
    // The dragged item is neither in this list nor measurable — show nothing
    // rather than guess a destination.
    if (!plan) return clearReorderPreview();
    const previous = reorderPreviewRef.current;
    if (
      previous &&
      previous.scope === scope &&
      previous.draggedId === plan.draggedId &&
      previous.insertIndex === plan.insertIndex &&
      previous.changed === plan.changed &&
      previous.ghostStart === plan.ghostStart
    ) {
      return;
    }
    const offsets: Record<string, number> = {};
    plan.offsets.forEach((offset, index) => {
      if (offset !== 0) offsets[slots[index].id] = offset;
    });
    const next: ReorderPreview = {
      scope,
      draggedId: plan.draggedId,
      insertIndex: plan.insertIndex,
      changed: plan.changed,
      ghostStart: plan.ghostStart,
      ghostHeight: plan.ghostHeight,
      offsets,
    };
    reorderPreviewRef.current = next;
    setReorderPreview(next);
  };

  // Edge auto-scroll: without it, a rail taller than its section can only be
  // reordered inside the visible window — the slot the user wants is
  // off-screen and unreachable, because HTML5 drag events never scroll a
  // container themselves. Only the top-level list scrolls, but a drag hovering
  // inside a folder near the section's edge scrolls it too.
  const startRailAutoScroll = () => {
    if (autoScrollRef.current !== null) return;
    const step = () => {
      autoScrollRef.current = null;
      const el = wsScrollRef.current;
      const scope = dragScopeRef.current;
      const clientY = dragPointerRef.current;
      // The gesture ended, or the pointer left the rail (the coordinate is
      // cleared on dragleave) — stop rather than scroll on a stale position.
      if (!el || !scope || clientY === null) return;
      const rect = el.getBoundingClientRect();
      const delta = railAutoScrollDelta(clientY, rect.top, rect.bottom);
      if (delta !== 0) {
        const limit = el.scrollHeight - el.clientHeight;
        const next = Math.max(0, Math.min(limit, el.scrollTop + delta));
        if (next !== el.scrollTop) {
          el.scrollTop = next;
          // The pointer didn't move but the content under it did, so the
          // insertion index has to be recomputed against the new scroll.
          applyRailPlanAt(scope, clientY);
        }
      }
      autoScrollRef.current = requestAnimationFrame(step);
    };
    autoScrollRef.current = requestAnimationFrame(step);
  };

  // Does this scope accept the drag in flight? Group drags are top-level only;
  // workspace drags go anywhere.
  const railScopeAccepts = (event: React.DragEvent, scope: string): boolean =>
    isWorkspaceGroupDrag(event) ? scope === RAIL_SCOPE_TOP : isWorkspaceDrag(event);

  const handleRailDragOver = (event: React.DragEvent, scope: string) => {
    if (!railScopeAccepts(event, scope)) return;
    event.preventDefault();
    // Claim the event for THIS list: the top-level handler must not also plan
    // a move when the pointer is inside a folder's member list.
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    applyRailPlanAt(scope, event.clientY);
    startRailAutoScroll();
  };

  const handleRailDragLeave = (event: React.DragEvent, scope: string) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    if (reorderPreviewRef.current?.scope !== scope) return;
    // Left this list: the rows slide home and the ghost fades. Forgetting the
    // pointer also stops edge auto-scroll chasing a coordinate the user has
    // abandoned.
    dragPointerRef.current = null;
    clearReorderPreview();
  };

  // A workspace hovering a folder CARD means "file it in here", which has no
  // slot to point at. Drop whatever preview the top-level list last planned so
  // the two destinations are never promised at once — but keep tracking the
  // pointer, so a drag resting on a folder near the section's edge still
  // scrolls the rail.
  const handleFolderCardDragOver = (event: React.DragEvent) => {
    dragPointerRef.current = event.clientY;
    dragScopeRef.current = RAIL_SCOPE_TOP;
    clearReorderPreview();
    startRailAutoScroll();
  };

  // Resolve the drop from the release position rather than trusting the last
  // dragover: a fast flick can outrun the dragover stream, and the frame the
  // user released on is the one they aimed with.
  const handleRailDrop = (event: React.DragEvent, scope: string) => {
    if (!railScopeAccepts(event, scope)) return;
    event.preventDefault();
    event.stopPropagation();
    const isGroup = isWorkspaceGroupDrag(event);
    const draggedId = isGroup ? draggedWorkspaceGroupId(event) : draggedWorkspaceId(event);
    const node = listNodeForScope(scope);
    // undefined means "no-op": either we could not resolve a plan, or the user
    // released the item back in its own slot.
    let beforeItemId: string | null | undefined;
    if (draggedId && node) {
      const slots = ensureRailSlots(scope);
      const plan = planVerticalReorder(
        slots,
        draggedId,
        railPointerY(node, scope, event.clientY),
        dragHeightRef.current,
      );
      if (plan) beforeItemId = beforeItemForVerticalPlan(slots, plan);
    }
    if (draggedId && (beforeItemId !== undefined || reorderPreviewRef.current)) {
      const attr = isGroup ? "data-workspace-group-id" : "data-workspace-id";
      settleDrop(`[${attr}="${CSS.escape(draggedId)}"]`, event.clientY);
    }
    clearRailDrag();
    if (!draggedId || beforeItemId === undefined) return;
    if (isGroup) {
      props.onReorderWorkspaceRailItem(draggedId, beforeItemId);
      return;
    }
    if (scope === RAIL_SCOPE_TOP) {
      // Two writes: unfile it (it may be coming out of a folder), then place
      // it among the top-level items.
      props.onMoveWorkspace(draggedId, null, null);
      props.onReorderWorkspaceRailItem(draggedId, beforeItemId);
      return;
    }
    props.onMoveWorkspace(draggedId, scope.slice(RAIL_SCOPE_GROUP_PREFIX.length), beforeItemId);
  };

  // Both lists must clear their preview transforms before useReorderMotion
  // measures the committed positions.
  const railListClassName = wsDragId || groupDragId
    ? "spark-workspace-list spark-workspace-list--reordering"
    : "spark-workspace-list";

  // Shared tail of every rail dragstart. Callers set their id REF
  // synchronously (the first dragover needs it); this captures the item's
  // height — what lets a list the item did not come from open a correctly
  // sized slot for it — and defers only the dim, which must not be caught by
  // the browser's drag-image snapshot.
  const beginRailDrag = (event: React.DragEvent<HTMLElement>, dim: () => void) => {
    event.dataTransfer.effectAllowed = "move";
    beginLift(event.currentTarget, event.clientY);
    dragHeightRef.current = railItemBottom(event.currentTarget) - event.currentTarget.getBoundingClientRect().top;
    dragDimFrameRef.current = requestAnimationFrame(() => {
      dragDimFrameRef.current = null;
      dim();
    });
  };

  const workspaceRowProps = (w: Workspace, groupId: string | null): RowProps => ({
    ws: w,
    active: w.id === props.activeId,
    editing: w.id === props.editingId,
    dragging: wsDragId === w.id,
    dragOffset: reorderPreview?.offsets[w.id] ?? 0,
    tone: props.toneByWorkspaceId?.[w.id] ?? null,
    working: props.workingByWorkspaceId?.[w.id] ?? false,
    agentTotal: props.agentsByWorkspaceId?.[w.id]?.total ?? 0,
    agentWorking: props.agentsByWorkspaceId?.[w.id]?.working ?? 0,
    agentSleeping: props.agentsByWorkspaceId?.[w.id]?.sleeping ?? 0,
    tabsOpen: props.tabCountsByWorkspaceId?.[w.id]?.open ?? 0,
    tabsRunning: props.tabCountsByWorkspaceId?.[w.id]?.running ?? 0,
    branch: props.branchByWorkspaceId?.[w.id] ?? null,
    missing: missingWorkspaceIds.has(w.id) || props.worktreeByWorkspaceId?.[w.id]?.missing === true,
    worktree: props.worktreeByWorkspaceId?.[w.id] ?? null,
    onCleanUp: props.onCleanUpWorkspace ? (answer) => props.onCleanUpWorkspace!(w.id, answer) : undefined,
    folderColorManaged: groupId !== null,
    menuBoundaryRef: wsScrollRef,
    onActivate: () => props.onActivate(w.id),
    onEdit: () => props.onEdit(w.id),
    onChange: (patch) => props.onChange(w.id, patch),
    onPreviewColor: (color) => props.onPreviewColor(w.id, color),
    onCloseEditor: props.onCloseEditor,
    onCreateCopyBranch: () => props.onCreateCopyBranch(w.id),
    onDelete: () => props.onDelete(w.id),
    onRowDragStart: (event) => {
      event.dataTransfer.setData(WORKSPACE_ROW_MIME, w.id);
      // text/plain is a compatibility transport for WebDriver/native drag
      // implementations that discard custom MIME payloads.
      event.dataTransfer.setData("text/plain", w.id);
      wsDragIdRef.current = w.id;
      beginRailDrag(event, () => setWsDragId(w.id));
    },
    onRowDragEnd: clearWorkspaceDrag,
  });

  // Rows carry no drop logic of their own: the list they sit in owns the whole
  // gesture (see handleRailDragOver). They only announce the drag and paint
  // the preview's slide offset.
  const renderWorkspaceRows = (items: Workspace[], groupId: string | null): React.ReactNode =>
    items.map((w) => (
      <WorkspaceFamily
        key={w.id}
        project={w}
        worktrees={worktreesOf(railTree, w.id, workspaceById)}
        external={externalByProject.get(w.id) ?? NO_EXTERNAL}
        onOpenExternal={props.onOpenExternalWorktree}
        statesLoaded={props.worktreeStatesLoaded ?? false}
        rowProps={(child) => workspaceRowProps(child, child === w ? groupId : null)}
      />
    ));

  const renderSection = (section: PanelSectionKey): React.ReactNode => {
    switch (section) {
      case "workspaces":
        return (
          <>
            <SectionHeader
              label="Workspaces"
              displayLabel={compactWorkspaceHeader ? "WS" : undefined}
              count={workspaces.length}
              collapsed={collapsed.workspaces}
              onToggleCollapse={() => onToggleSection("workspaces")}
              {...headerDrag("workspaces")}
              actions={
                <>
                  <RailIconButton
                    ref={createBtnRef}
                    title="New…"
                    onClick={() => createMenuOpen ? closeCreateMenu() : setCreateMenuOpen(true)}
                  >
                    <PlusIcon size={11} />
                  </RailIconButton>
                  <AnchoredMenu
                    anchorRef={createBtnRef}
                    open={createMenuOpen}
                    onClose={closeCreateMenu}
                    className="spark-menu"
                    role={catalog ? "dialog" : "menu"}
                    ariaLabel={catalog ? "New workspace" : "Create"}
                    placement="below"
                    boundaryRef={wsScrollRef}
                    align="end"
                  >
                    {catalog && props.onOpenProject ? (
                      <WorkspaceSetup catalog={catalog} onBack={() => setCatalog(null)}
                        onLocal={chooseLocal} onOpen={props.onOpenProject} onClose={closeCreateMenu} />
                    ) : (
                      <div style={{ minWidth: 200, padding: 4, display: "grid", gap: 2 }}>
                        <RowMenuItem icon="monitor" label="New workspace" onClick={() => void newWorkspace()} />
                        <RowMenuItem
                          icon="folder"
                          label="New folder"
                          onClick={() => {
                            closeCreateMenu();
                            // The new folder is named in the list, so show it.
                            setRailView("workspaces");
                            setEditingGroupId(props.onCreateWorkspaceGroup());
                          }}
                        />
                        <RowMenuItem
                          icon="server"
                          label="New remote workspace (SSH)"
                          onClick={() => {
                            closeCreateMenu();
                            props.onCreateRemote();
                          }}
                        />
                        <RowMenuItem
                          icon="server"
                          label="Add a computer"
                          onClick={() => {
                            closeCreateMenu();
                            openComputersSettings(true);
                          }}
                        />
                      </div>
                    )}
                  </AnchoredMenu>
                </>
              }
            />
            {collapsed.workspaces ? <AgentLinesPublisher /> : null}
            {!collapsed.workspaces && (
              <AgentsRailSwitch
                view={railView}
                onChange={setRailView}
                workspaces={workspaces}
                workspaceGroupById={workspaceGroupById}
              />
            )}
            {!collapsed.workspaces && railView === "workspaces" && (
              <div
                ref={wsScrollRef}
                className={railListClassName}
                // Names the reorder scope this list owns, so the scope a drop
                // resolves against is readable in the DOM.
                data-rail-list={RAIL_SCOPE_TOP}
                style={{
                  flex: 1,
                  overflow: "auto",
                  minHeight: 0,
                  padding: "6px 8px 10px",
                  // Positioning context for the reorder ghost, which is placed
                  // in content coordinates and must scroll with the list.
                  position: "relative",
                  // Matches the horizontal padding above, so the ghost lines up
                  // with the rows rather than with the scroller's edges.
                  ["--ws-list-inset" as string]: "8px",
                }}
                onContextMenu={(event) => {
                  // Blank space only — rows and folders keep their "…" menus.
                  if (event.target !== event.currentTarget) return;
                  event.preventDefault();
                  setRailCtxMenu({
                    x: event.clientX,
                    y: event.clientY,
                    anchor: event.currentTarget,
                  });
                }}
                // The whole list is the drop target, not the rows: the 4px
                // gaps between rows, the container's padding and the empty run
                // past the last item are all valid ground, so there is no
                // position the user can aim at that silently cancels the drag.
                onDragEnter={(event) => handleRailDragOver(event, RAIL_SCOPE_TOP)}
                onDragOver={(event) => handleRailDragOver(event, RAIL_SCOPE_TOP)}
                onDragLeave={(event) => handleRailDragLeave(event, RAIL_SCOPE_TOP)}
                onDrop={(event) => handleRailDrop(event, RAIL_SCOPE_TOP)}
              >
                <RailReorderGhost
                  preview={reorderPreview?.scope === RAIL_SCOPE_TOP ? reorderPreview : null}
                  accent={accent}
                />
                {workspaces.length === 0 && props.workspaceGroups.length === 0 && (
                  <EmptyState onCreate={onCreate} />
                )}
                {topLevelItemIds.map((itemId) => {
                  const workspace = unfiledWorkspaceById.get(itemId);
                  const group = workspaceGroupById.get(itemId);
                  if (!workspace && !group) return null;
                  const members = group
                    ? workspaces.filter((candidate) => candidate.groupId === group.id && !railTree.parentOf.has(candidate.id))
                    : [];
                  return (
                    <React.Fragment key={itemId}>
                      {workspace
                        ? renderWorkspaceRows([workspace], null)
                        : group ? (
                          <WorkspaceFolder
                            group={group}
                            name={group.name}
                            count={members.length}
                            accent={group.color ?? members[0]?.color ?? accent}
                            editing={editingGroupId === group.id}
                            dragging={groupDragId === group.id}
                            menuBoundaryRef={wsScrollRef}
                            isWorkspaceDrag={isWorkspaceDrag}
                            isWorkspaceGroupDrag={isWorkspaceGroupDrag}
                            onGroupDragStart={(event) => {
                              event.dataTransfer.setData(WORKSPACE_GROUP_MIME, group.id);
                              groupDragIdRef.current = group.id;
                              beginRailDrag(event, () => setGroupDragId(group.id));
                            }}
                            onGroupDragEnd={clearWorkspaceGroupDrag}
                            onToggle={() => {
                              moveGroupNeighbours(wsScrollRef.current, "top");
                              props.onChangeWorkspaceGroup(group.id, { collapsed: !group.collapsed });
                            }}
                            onRename={(name) => {
                              props.onChangeWorkspaceGroup(group.id, { name });
                              setEditingGroupId(null);
                            }}
                            onChangeColor={(color) => {
                              props.onChangeWorkspaceGroup(group.id, { color });
                            }}
                            onStartRename={() => setEditingGroupId(group.id)}
                            onCancelRename={() => setEditingGroupId(null)}
                            onAddWorkspace={() => onCreate(group.id)}
                            onAddRemoteWorkspace={() => props.onCreateRemote(group.id)}
                            onDelete={() => {
                              props.onDeleteWorkspaceGroup(group.id);
                              setEditingGroupId(null);
                            }}
                            onDropWorkspace={(event) => {
                              const sourceId = draggedWorkspaceId(event);
                              if (sourceId) {
                                settleDrop(`[data-workspace-id="${CSS.escape(sourceId)}"]`, event.clientY);
                                props.onMoveWorkspace(sourceId, group.id, null);
                              }
                              clearWorkspaceDrag();
                            }}
                            dragOffset={reorderPreview?.scope === RAIL_SCOPE_TOP
                              ? reorderPreview.offsets[group.id] ?? 0
                              : 0}
                            memberScope={railScopeForGroup(group.id)}
                            memberPreview={
                              reorderPreview?.scope === railScopeForGroup(group.id)
                                ? reorderPreview
                                : null
                            }
                            memberListRef={(node) => {
                              const scope = railScopeForGroup(group.id);
                              if (node) memberListRefs.current.set(scope, node);
                              else memberListRefs.current.delete(scope);
                            }}
                            onMemberDragOver={handleRailDragOver}
                            onMemberDragLeave={handleRailDragLeave}
                            onMemberDrop={handleRailDrop}
                            onCardDragOver={handleFolderCardDragOver}
                            memberListClassName={railListClassName}
                            railAccent={accent}
                          >
                            {!group.collapsed && renderWorkspaceRows(members, group.id)}
                          </WorkspaceFolder>
                        ) : null}
                    </React.Fragment>
                  );
                })}
                <ComputersRail />
              </div>
            )}
            {railCtxMenu && (
              <RailContextMenu
                x={railCtxMenu.x}
                y={railCtxMenu.y}
                anchor={railCtxMenu.anchor}
                onClose={() => setRailCtxMenu(null)}
              >
                <RowMenuItem
                  label="New workspace"
                  onClick={() => {
                    setRailCtxMenu(null);
                    onCreate();
                  }}
                />
                <RowMenuItem
                  label="New folder"
                  onClick={() => {
                    setRailCtxMenu(null);
                    setEditingGroupId(props.onCreateWorkspaceGroup());
                  }}
                />
              </RailContextMenu>
            )}
          </>
        );
      case "graph":
        return (
          <React.Suspense fallback={
            <SectionHeader label="Source Control" collapsed={collapsed.graph} onToggleCollapse={() => onToggleSection("graph")} {...headerDrag("graph")} />
          }>
            <GitPanel
              cwd={props.sourceRepo.shown ?? props.activeWorkspace?.cwd ?? null}
              sourceRepo={props.sourceRepo}
              workspace={props.activeWorkspace}
              collapsed={collapsed.graph}
              onToggleCollapse={() => onToggleSection("graph")}
              headerDrag={headerDrag("graph")}
              onOpenGitHubQueueItem={props.onOpenGitHubQueueItem}
              git={props.git}
              onOpenDiffTab={props.onOpenDiffTab}
              onOpenCommitDiffTab={props.onOpenCommitDiffTab}
              activeDiffTarget={props.activeDiffTarget}
              workspaces={workspaces}
              branchByWorkspaceId={props.branchByWorkspaceId}
              worktreeByWorkspaceId={props.worktreeByWorkspaceId}
              worktreeStatesLoaded={props.worktreeStatesLoaded}
              externalWorktrees={props.externalWorktrees}
              onActivateWorkspace={props.onActivate}
              onOpenExternalWorktree={props.onOpenExternalWorktree}
              onCleanUpWorkspace={props.onCleanUpWorkspace}
              onOpenFile={props.onOpenFile}
            />
          </React.Suspense>
        );
      case "explorer": {
        const ws = props.activeWorkspace;
        const cwd = explorerRoot.root;
        const docs = cwd && cwd === projectRoot ? shared.get(cwd) : null;
        if (!cwd || !ws) {
          return (
            <>
              <SectionHeader
                label="Explorer"
                collapsed={collapsed.explorer}
                onToggleCollapse={() => onToggleSection("explorer")}
                {...headerDrag("explorer")}
              />
              {!collapsed.explorer && (
                <div style={{ padding: "12px 14px", color: "var(--muted)", fontSize: 11 }}>
                  No active workspace.
                </div>
              )}
            </>
          );
        }
        return (
          <>
            <FileTree
              // Remount on workspace switch so Virtuoso scroll/cache state and any
              // half-applied in-place tree mutation are fully reset; the reload
              // effect already resets internal state, this just guarantees no
              // stale scroll or partial mutation survives a fast switch.
              key={cwd}
              sharedFolder={docs}
              cwd={cwd}
              activePath={props.activePath}
              onOpenFile={props.onOpenFileEntry}
              onDeleteFile={props.onDeleteFile}
              onRenameFile={props.onRenameFile}
              onRunPlan={props.onRunPlan}
              gitStatus={props.git.status}
              gitRoot={props.sourceRepo.shown ?? cwd}
              onOpenChanges={props.onOpenDiffForPath}
              collapsed={collapsed.explorer}
              onToggleCollapse={() => onToggleSection("explorer")}
              headerDrag={headerDrag("explorer")}
              onAddExternalFolder={props.onAddExternalFolder}
              topRow={
                <ExplorerFollowRow
                  follow={explorerRoot.follow}
                  workspaceName={ws.name}
                  onShow={explorerRoot.show}
                  onBack={explorerRoot.back}
                />
              }
            />
            {/* External folders attached to this workspace: each is its own
                single-root tree stacked under the primary one, sharing the
                Explorer section's collapse state. No gitStatus — decorations
                would resolve against the wrong repo root. The divider above
                each tree drags its height; the choice persists per folder. */}
            {/* Keep the original root available to open tabs and restore its panel if the shortcut disappears. */}
            {(ws.extraFolders ?? []).filter((folder) =>
              !(docs?.available && docs.shortcut && docs.documents === folder)
            ).map((folder) => (
              <React.Fragment key={folder}>
                {!collapsed.explorer && (
                  <ResizeHandle
                    orientation="row"
                    accent={accent}
                    ariaLabel={`Resize ${folderBasename(folder)} folder tree`}
                    onResizeStart={() => {
                      // No stored height yet means the tree is auto-sized —
                      // snapshot its rendered height so the drag starts from
                      // what the user sees instead of jumping.
                      const el = document.querySelector<HTMLElement>(
                        `[data-external-tree="${cssAttrValue(folder)}"]`,
                      );
                      externalDragStart.current = {
                        startH:
                          externalHeightsRef.current[folder] ??
                          el?.getBoundingClientRect().height ??
                          120,
                        maxH:
                          (el?.parentElement?.clientHeight ?? 600) - EXTERNAL_TREE_RESERVED_H,
                      };
                    }}
                    onResize={(delta) => {
                      // The handle sits above the tree, so dragging down
                      // shrinks it. Clamp between one row and "leave the
                      // primary tree usable".
                      const { startH, maxH } = externalDragStart.current;
                      const next = Math.round(
                        Math.min(
                          Math.max(startH - delta, EXTERNAL_TREE_MIN_H),
                          Math.max(maxH, EXTERNAL_TREE_MIN_H),
                        ),
                      );
                      if (externalHeightsRef.current[folder] === next) return;
                      // Update the ref eagerly, not just via the render
                      // mirror: pointerup can fire before React re-renders,
                      // and the drag-end persist must see the final height.
                      externalHeightsRef.current = {
                        ...externalHeightsRef.current,
                        [folder]: next,
                      };
                      setExternalHeights(externalHeightsRef.current);
                    }}
                    onResizeEnd={() => {
                      try {
                        localStorage.setItem(
                          EXTERNAL_HEIGHTS_KEY,
                          JSON.stringify(externalHeightsRef.current),
                        );
                      } catch {
                        /* persistence is best-effort */
                      }
                    }}
                  />
                )}
                <FileTree
                  cwd={folder}
                  sharedFolder={docs}
                  variant="external"
                  activePath={props.activePath}
                  onOpenFile={props.onOpenFileEntry}
                  onDeleteFile={props.onDeleteFile}
                  onRenameFile={props.onRenameFile}
                  onRunPlan={props.onRunPlan}
                  collapsed={collapsed.explorer}
                  onToggleCollapse={() => onToggleSection("explorer")}
                  onRemoveExternalFolder={() => props.onRemoveExternalFolder(ws.id, folder)}
                  heightPx={externalHeights[folder] ?? null}
                />
              </React.Fragment>
            ))}
          </>
        );
      }
      case "catchUp": {
        const ws = props.activeWorkspace;
        if (!ws) return null;
        const header = {
          collapsed: collapsed.catchUp,
          onToggleCollapse: () => onToggleSection("catchUp"),
          headerDrag: headerDrag("catchUp"),
        };
        return (
          <React.Suspense
            fallback={<SectionHeader label="Catch-up" collapsed collapsible={false} onToggleCollapse={() => undefined} {...header.headerDrag} />}
          >
            <CatchUpPanel key={ws.id} workspaceId={ws.id} workspaceName={ws.name} {...header}
              onEmptyChange={setCatchUpEmpty} />
          </React.Suspense>
        );
      }
    }
  };

  return (
    <aside
      onDragOver={(event) => {
        if (sections.length === 0 || event.currentTarget === event.target) {
          markDropAt(event, sections.length);
        }
      }}
      onDrop={(event) => dropAt(event, sections.length)}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setDropIndex(null);
      }}
      style={{
        width,
        minWidth: side === "left" ? LEFT_WIDTH_RANGE.min : RIGHT_WIDTH_RANGE.min,
        flex: `0 1 ${width}px`,
        background: "var(--panel)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        position: "relative",
      }}
    >
      <div
        ref={bodyRef}
        style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}
      >
        {sections.length === 0 && (
          <EmptyPanelDropTarget active={draggingSection !== null} accent={accent} />
        )}

        {sections.map((section, index) => (
          <React.Fragment key={section}>
            {dropIndex === index && <PanelDropIndicator accent={accent} />}
            <section
              data-panel-section={section}
              onDragOver={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const insertIndex = event.clientY < rect.top + rect.height / 2 ? index : index + 1;
                markDropAt(event, insertIndex);
              }}
              onDrop={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const insertIndex = event.clientY < rect.top + rect.height / 2 ? index : index + 1;
                dropAt(event, insertIndex);
              }}
              style={{
                ...slots[index],
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              {renderSection(section)}
            </section>

            {index < sections.length - 1 && (section === "catchUp" || sections[index + 1] === "catchUp") ? (
              <ResizeHandle
                orientation="row"
                disabled={!catchUpResizable}
                accent={accent}
                ariaLabel={`Resize ${SECTION_LABELS.catchUp}`}
                onResizeStart={() => {
                  catchUpAtDragStart.current = catchUpHeight;
                }}
                onResize={(delta) => resizeCatchUp(catchUpAtDragStart.current, delta, section !== "catchUp")}
                keyboard={{
                  onStep: (delta) => resizeCatchUp(catchUpLive.current, delta, section !== "catchUp"),
                  value: catchUpHeight,
                  min: Math.min(CATCH_UP_MIN_H, catchUpMax),
                  max: catchUpMax,
                }}
              />
            ) : index < sections.length - 1 && (
              <ResizeHandle
                orientation="row"
                disabled={
                  !canResizePair ||
                  collapsed[pairSections[0]] ||
                  collapsed[pairSections[1]]
                }
                accent={accent}
                ariaLabel={`Resize ${SECTION_LABELS[pairSections[0]]} and ${SECTION_LABELS[pairSections[1]]}`}
                onResizeStart={() => {
                  splitAtDragStart.current = split;
                  // The pair shares what Catch-up leaves of the panel.
                  bodyHeightAtDragStart.current = Math.max(
                    1,
                    (bodyRef.current?.clientHeight ?? 1) -
                      (catchUpHere ? (catchUpFolded ? PANEL_HEADER_H : catchUpHeight) : 0),
                  );
                }}
                onResize={(delta) => {
                  onSplitChange(splitAtDragStart.current + delta / bodyHeightAtDragStart.current);
                }}
              />
            )}
          </React.Fragment>
        ))}
        {dropIndex === sections.length && <PanelDropIndicator accent={accent} />}
      </div>
    </aside>
  );
}

export default React.memo(WorkspaceRail);

function isPanelSectionKey(value: string): value is PanelSectionKey {
  return PANEL_SECTION_KEYS.includes(value as PanelSectionKey);
}

function WorkspaceFolder({
  group,
  name,
  count,
  accent,
  editing = false,
  dragging = false,
  dragOffset = 0,
  memberScope,
  memberPreview = null,
  memberListRef,
  memberListClassName = "spark-workspace-list",
  onMemberDragOver,
  onMemberDragLeave,
  onMemberDrop,
  onCardDragOver,
  railAccent,
  menuBoundaryRef,
  isWorkspaceDrag,
  isWorkspaceGroupDrag,
  onDropWorkspace,
  onGroupDragStart,
  onGroupDragEnd,
  onToggle,
  onRename,
  onChangeColor,
  onStartRename,
  onCancelRename,
  onAddWorkspace,
  onAddRemoteWorkspace,
  onDelete,
  children,
}: {
  group?: WorkspaceGroup;
  name: string;
  count: number;
  accent: string;
  editing?: boolean;
  dragging?: boolean;
  /** translateY px from the top-level reorder preview. */
  dragOffset?: number;
  /** Reorder scope id of this folder's member list. */
  memberScope?: string;
  /** The live preview when it targets THIS folder's member list. */
  memberPreview?: ReorderPreview | null;
  memberListRef?: (node: HTMLDivElement | null) => void;
  /** Class for the member list — carries the shared reorder-motion variable. */
  memberListClassName?: string;
  onMemberDragOver?: (event: React.DragEvent, scope: string) => void;
  onMemberDragLeave?: (event: React.DragEvent, scope: string) => void;
  onMemberDrop?: (event: React.DragEvent, scope: string) => void;
  /** A workspace is hovering the card itself (not the member list). */
  onCardDragOver?: (event: React.DragEvent) => void;
  /** Rail accent, for the member list's ghost slot. */
  railAccent?: string;
  /** Flip boundary for the folder's "…" AnchoredMenu (the workspaces scroll container). */
  menuBoundaryRef?: React.RefObject<HTMLElement | null>;
  isWorkspaceDrag: (event: React.DragEvent) => boolean;
  isWorkspaceGroupDrag: (event: React.DragEvent) => boolean;
  onDropWorkspace: (event: React.DragEvent) => void;
  onGroupDragStart?: (event: React.DragEvent<HTMLElement>) => void;
  onGroupDragEnd?: () => void;
  onToggle?: () => void;
  onRename?: (name: string) => void;
  onChangeColor?: (color: string) => void;
  onStartRename?: () => void;
  onCancelRename?: () => void;
  /** Create a local workspace directly inside this folder. */
  onAddWorkspace?: () => void;
  /** Create an SSH workspace directly inside this folder. */
  onAddRemoteWorkspace?: () => void;
  onDelete?: () => void;
  children: React.ReactNode;
}) {
  const { resolvedTheme } = useTheme();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const colorInputRef = useRef<HTMLInputElement | null>(null);
  const committedFolderColor = useRef(normalizeHex(accent));
  const latestOnChangeColor = useRef(onChangeColor);
  const folderMenuBtnRef = useRef<HTMLButtonElement>(null);
  const [draftName, setDraftName] = useState(name);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const collapsed = group?.collapsed === true;
  const readableAccent = React.useMemo(
    () => resolveWorkspaceAccent(accent).readable,
    [accent, resolvedTheme],
  );

  useEffect(() => setDraftName(name), [name]);
  useEffect(() => {
    latestOnChangeColor.current = onChangeColor;
  }, [onChangeColor]);
  useEffect(() => {
    const color = normalizeHex(accent);
    committedFolderColor.current = color;
    if (colorInputRef.current) colorInputRef.current.value = color;
  }, [accent]);
  useEffect(() => {
    const input = colorInputRef.current;
    if (!input) return;
    const commitColor = () => {
      const color = normalizeHex(input.value);
      if (color === committedFolderColor.current) return;
      committedFolderColor.current = color;
      latestOnChangeColor.current?.(color);
    };
    // React's onChange for a color input follows the native `input` stream,
    // which fires continuously while the picker is dragged. Updating a folder
    // there re-shades every child and persists the whole workspace tree on
    // every pointer sample. Native `change` is the final committed selection.
    input.addEventListener("change", commitColor);
    return () => input.removeEventListener("change", commitColor);
  }, [group?.id, editing]);
  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);
  // Row drops stop propagation after moving the workspace, so the folder's
  // own onDrop is not guaranteed to run. Clear the transient drop wash at the
  // document boundary too, preventing a destination folder from remaining
  // highlighted until the next reload.
  useEffect(() => {
    if (!dropActive) return;
    const clearDropState = () => setDropActive(false);
    document.addEventListener("drop", clearDropState, true);
    document.addEventListener("dragend", clearDropState, true);
    document.addEventListener("pointerdown", clearDropState, true);
    window.addEventListener("blur", clearDropState);
    return () => {
      document.removeEventListener("drop", clearDropState, true);
      document.removeEventListener("dragend", clearDropState, true);
      document.removeEventListener("pointerdown", clearDropState, true);
      window.removeEventListener("blur", clearDropState);
    };
  }, [dropActive]);

  const commitRename = () => {
    const next = draftName.trim();
    if (next) onRename?.(next);
    else {
      setDraftName(name);
      onCancelRename?.();
    }
  };

  const dragHandlers = {
    onDragStart: (event: React.DragEvent<HTMLElement>) => {
      if (!group || editing) return;
      const target = event.target instanceof Element ? event.target : null;
      // A row inside this folder is draggable in its own right. Its dragstart
      // bubbles up here, so bow out — but WITHOUT preventDefault, which would
      // cancel the row's own drag and is what made workspaces immovable once
      // they were inside a folder. The drag source is the nearest draggable
      // ancestor of the grab (the row), so declining to claim it is enough.
      if (target?.closest("[data-workspace-id]")) return;
      // Buttons, inputs and menus are NOT draggable, so a drag begun on one
      // would otherwise fall through to this section and start a group drag.
      // Here preventDefault is the right tool: there is no inner drag to kill.
      if (target?.closest("button, input, [role='menu']")) {
        event.preventDefault();
        return;
      }
      onGroupDragStart?.(event);
    },
    // A folder card is ONE item of the top-level list, so a folder-on-folder
    // reorder belongs to that list, not here: group drags are deliberately let
    // through to bubble up to it.
    //
    // A workspace hovering the card itself (the header band, the padding, the
    // "drop workspaces here" placeholder) means "file it in this folder" —
    // claimed here, and shown as a wash on the whole card. Hovering the member
    // list inside means "put it at this exact position", which that list
    // claims first and never reaches us.
    // dragenter is handled identically: it bubbles, so leaving it to the list
    // outside would let a top-level preview flash for a frame on the way in.
    onDragEnter: (event: React.DragEvent) => dragHandlers.onDragOver(event),
    onDragOver: (event: React.DragEvent) => {
      if (isWorkspaceGroupDrag(event) || !isWorkspaceDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setDropActive(true);
      onCardDragOver?.(event);
    },
    onDragLeave: (event: React.DragEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      setDropActive(false);
    },
    onDrop: (event: React.DragEvent) => {
      if (isWorkspaceGroupDrag(event) || !isWorkspaceDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setDropActive(false);
      onDropWorkspace(event);
    },
    onDragEnd: () => onGroupDragEnd?.(),
  };

  // The card lights up for both ways of landing a workspace here: hovering the
  // card (append) and hovering the member list (exact slot).
  const landing = dropActive || memberPreview !== null;

  return (
    <section
      className="spark-workspace-folder"
      data-workspace-group-id={group?.id ?? ""}
      draggable={Boolean(group) && !editing}
      style={{
        position: "relative",
        marginBottom: 8,
        padding: 4,
        ["--folder-ink" as string]: group ? readableAccent : undefined,
        borderRadius: "var(--radius-surface, 10px)",
        // A folder is one soft surface a step lighter than the rail, not an
        // outlined box (DESIGN.md, "Soft depth, edge to edge"); the border
        // keeps its 1px, transparent, for the landing edge.
        border: landing
          ? `1px solid color-mix(in oklab, ${accent} 54%, var(--rule))`
          : "1px solid transparent",
        background: landing
          ? `color-mix(in oklab, ${accent} 12%, var(--panel))`
          : "var(--group-surface)",
        boxShadow: landing ? `0 0 18px color-mix(in oklab, ${accent} 18%, transparent)` : "var(--group-shadow)",
        opacity: dragging ? "var(--ws-drag-opacity)" : 1,
        // Compositor-only slide while a top-level reorder is previewing.
        ...(dragOffset ? { transform: `translate3d(0, ${dragOffset}px, 0)` } : {}),
        transition:
          "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out), opacity var(--ws-drag-fade, 0s) var(--ease-out), transform var(--ws-reorder-motion, 0s) var(--ease-out-fast)",
      }}
      {...dragHandlers}
    >
      <div
        className="spark-rail-row"
        style={{
          minHeight: 28,
          display: "flex",
          alignItems: "center",
          gap: 7,
          padding: "2px 4px",
          color: "var(--ink-dim)",
        }}
      >
        {group ? (
          <button
            type="button"
            onClick={onToggle}
            title={collapsed ? `Expand ${name}` : `Collapse ${name}`}
            style={{
              appearance: "none",
              border: "none",
              background: "transparent",
              color: "var(--muted)",
              width: 14,
              height: 18,
              padding: 0,
              display: "grid",
              placeItems: "center",
              cursor: "default",
            }}
          >
            <ChevronGlyph collapsed={collapsed} />
          </button>
        ) : (
          <span style={{ width: 14 }} />
        )}
        <FolderGlyph color={group ? readableAccent : "var(--muted)"} open={!collapsed} />
        {editing ? (
          <input
            ref={inputRef}
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onBlur={commitRename}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitRename();
              if (event.key === "Escape") {
                setDraftName(name);
                onCancelRename?.();
              }
            }}
            aria-label="Workspace folder name"
            style={{
              minWidth: 0,
              flex: 1,
              appearance: "none",
              background: "transparent",
              color: readableAccent,
              border: "none",
              borderBottom: `1px solid ${readableAccent}`,
              outline: "none",
              padding: "1px 0",
              fontFamily: "inherit",
              fontSize: 11,
              fontWeight: 700,
            }}
          />
        ) : group ? (
          <button
            type="button"
            onClick={onToggle}
            className="spark-workspace-folder-label"
            style={{
              minWidth: 0,
              flex: 1,
              appearance: "none",
              border: "none",
              background: "transparent",
              textAlign: "left",
              padding: 0,
              fontFamily: "inherit",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              cursor: "default",
            }}
            title={name}
          >
            {name}
          </button>
        ) : (
          <span
            title={name}
            className="spark-workspace-folder-label"
            style={{
              minWidth: 0,
              flex: 1,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {name}
          </span>
        )}
        {group && !editing && (
          <div style={{ flex: "0 0 18px" }}>
            <button
              ref={folderMenuBtnRef}
              type="button"
              className="spark-icon-btn spark-rail-row-more"
              title="Folder actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
              style={{
                ["--spark-icon-btn-size" as string]: "18px",
                color: menuOpen ? "var(--ink)" : "var(--muted)",
                borderRadius: "var(--radius-control, 7px)",
              }}
            >
              <svg width="11" height="11" viewBox="0 0 10 10" fill="currentColor">
                <circle cx="2" cy="5" r="1" />
                <circle cx="5" cy="5" r="1" />
                <circle cx="8" cy="5" r="1" />
              </svg>
            </button>
            <AnchoredMenu
              anchorRef={folderMenuBtnRef}
              open={menuOpen}
              onClose={() => setMenuOpen(false)}
              className="spark-menu"
              role="menu"
              ariaLabel="Folder actions"
              placement="below"
              boundaryRef={menuBoundaryRef}
              align="end"
            >
              <div style={{ minWidth: 180, padding: 4, display: "grid", gap: 2 }}>
                <div
                  style={{
                    padding: "4px 7px 3px",
                    color: "var(--muted)",
                    fontSize: 9,
                    fontWeight: 750,
                    letterSpacing: "0.1em",
                    textTransform: "uppercase",
                  }}
                >
                  Folder color
                </div>
                <div
                  role="group"
                  aria-label="Folder colors"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(8, 1fr)",
                    gap: 5,
                    padding: "3px 7px 6px",
                  }}
                >
                  {WORKSPACE_COLORS.map((color) => {
                    const selected = normalizeHex(accent) === normalizeHex(color);
                    return (
                      <button
                        key={color}
                        type="button"
                        aria-label={`Set ${name} folder color to ${color}`}
                        title={color}
                        onClick={(event) => {
                          event.stopPropagation();
                          onChangeColor?.(color);
                          setMenuOpen(false);
                        }}
                        style={{
                          appearance: "none",
                          width: 15,
                          height: 15,
                          padding: 0,
                          borderRadius: 999,
                          border: selected
                            ? "2px solid var(--ink)"
                            : "1px solid color-mix(in oklab, var(--ink) 22%, transparent)",
                          background: color,
                          boxShadow: selected
                            ? `0 0 0 2px color-mix(in oklab, ${color} 30%, transparent)`
                            : "none",
                          cursor: "default",
                        }}
                      />
                    );
                  })}
                </div>
                <RowMenuItem
                  label="Custom color…"
                  onClick={() => {
                    // The native picker is outside the portalled menu below,
                    // so closing the menu cannot unmount its owning input and
                    // kill the picker on the user's first interaction.
                    setMenuOpen(false);
                    colorInputRef.current?.click();
                  }}
                />
                <div style={{ height: 1, margin: "3px 5px", background: "var(--rule-soft)" }} />
                <RowMenuItem
                  label="Add workspace here…"
                  onClick={() => {
                    setMenuOpen(false);
                    onAddWorkspace?.();
                  }}
                />
                <RowMenuItem
                  label="Add SSH workspace here…"
                  onClick={() => {
                    setMenuOpen(false);
                    onAddRemoteWorkspace?.();
                  }}
                />
                <div style={{ height: 1, margin: "3px 5px", background: "var(--rule-soft)" }} />
                <RowMenuItem
                  label="Rename folder"
                  onClick={() => {
                    setMenuOpen(false);
                    onStartRename?.();
                  }}
                />
                <RowMenuItem
                  label="Delete folder"
                  danger
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete?.();
                  }}
                />
              </div>
            </AnchoredMenu>
            <input
              ref={colorInputRef}
              type="color"
              defaultValue={normalizeHex(accent)}
              tabIndex={-1}
              aria-hidden="true"
              style={{ position: "absolute", width: 0, height: 0, opacity: 0 }}
            />
          </div>
        )}
      </div>
      {!collapsed && (
        <div style={{ paddingTop: count > 0 ? 2 : 0 }}>
          {/* The member list is its own reorder scope: one hit-test, one ghost
              slot, exactly like the top level. It claims its own drag events so
              the list outside never plans a move for a pointer that is in here.
              Rendered even when empty so the ref survives the folder filling up
              mid-drag; with no rows it has no height, so the card's own
              "append here" wash is what the user sees. */}
          <div
            ref={memberListRef}
            className={memberListClassName}
            data-rail-list={memberScope}
            style={{ position: "relative" }}
            onDragEnter={(event) => memberScope && onMemberDragOver?.(event, memberScope)}
            onDragOver={(event) => memberScope && onMemberDragOver?.(event, memberScope)}
            onDragLeave={(event) => memberScope && onMemberDragLeave?.(event, memberScope)}
            onDrop={(event) => memberScope && onMemberDrop?.(event, memberScope)}
          >
            {count > 0 && (
              <RailReorderGhost preview={memberPreview} accent={railAccent ?? accent} />
            )}
            {children}
          </div>
          {count === 0 && (
            <div
              style={{
                margin: "2px 3px 3px",
                padding: "7px 8px",
                borderRadius: "var(--radius-control, 7px)",
                border: "1px dashed color-mix(in oklab, var(--rule) 75%, transparent)",
                color: dropActive ? accent : "var(--muted-2)",
                fontSize: 10,
                textAlign: "center",
              }}
            >
              Drop workspaces here
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * The macOS-style drop preview: a placeholder the exact size and shape of the
 * row (or folder card) in flight, sitting in the hole its neighbours slid
 * apart to open. The destination reads as a SLOT the item drops into, not as a
 * line between two things — so there is never a choice to make between "after
 * item N" and "before item N+1" for what is one destination.
 *
 * One per list, owned by the list. Kept mounted for the whole gesture and
 * merely faded out on a home drop, so it glides between destinations instead
 * of blinking in and out.
 */
function RailReorderGhost({
  preview,
  accent,
}: {
  preview: ReorderPreview | null;
  accent: string;
}) {
  if (!preview) return null;
  return (
    <div
      aria-hidden
      className={
        preview.changed
          ? "spark-workspace-reorder-ghost spark-workspace-reorder-ghost--visible"
          : "spark-workspace-reorder-ghost"
      }
      style={{
        // Whole-pixel so the hairline stays crisp.
        height: Math.round(preview.ghostHeight),
        transform: `translate3d(0, ${Math.round(preview.ghostStart)}px, 0)`,
        borderColor: `color-mix(in oklab, ${accent} 52%, var(--rule))`,
        background: `color-mix(in oklab, ${accent} 10%, transparent)`,
      }}
    />
  );
}

function PanelDropIndicator({ accent }: { accent: string }) {
  return (
    <div aria-hidden style={{ flex: "0 0 0px", position: "relative", zIndex: 8 }}>
      <div
        style={{
          position: "absolute",
          left: 8,
          right: 8,
          top: -1,
          height: 2,
          borderRadius: 999,
          background: accent,
          boxShadow: `0 0 12px ${accent}`,
          pointerEvents: "none",
        }}
      />
    </div>
  );
}

function EmptyPanelDropTarget({ active, accent }: { active: boolean; accent: string }) {
  return (
    <div
      aria-hidden
      style={{
        flex: 1,
        minHeight: 0,
        margin: 8,
        border: active ? `1px dashed ${accent}` : "1px dashed transparent",
        background: active ? `color-mix(in oklab, ${accent} 8%, transparent)` : "transparent",
        transition:
          "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)",
      }}
    />
  );
}

interface RailIconButtonProps {
  title: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}

const RailIconButton = React.forwardRef<HTMLButtonElement, RailIconButtonProps>(
  function RailIconButton(
    { title, onClick, disabled = false, danger = false, children },
    ref,
  ) {
    const [hover, setHover] = useState(false);
    const [focus, setFocus] = useState(false);
    const active = hover && !disabled;
    const tip = useTip(title);
    return (
      <button
        ref={ref}
        type="button"
        className="spark-icon-btn"
        onClick={() => {
          if (!disabled) onClick();
        }}
        disabled={disabled}
        aria-label={title}
        {...tip}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        style={{
          // Routed through .spark-icon-btn for shared hover/press/disabled;
          // sized to 20px and overridden inline for the danger tint + focus
          // ring. No unconditional border — the band reads cleaner.
          ["--spark-icon-btn-size" as string]: "20px",
          borderRadius: "var(--radius-control, 7px)",
          background: active
            ? danger
              ? "var(--danger-soft)"
              : "var(--hover-strong, var(--hover))"
            : "transparent",
          color: disabled
            ? "var(--muted-2)"
            : active && danger
              ? "var(--danger)"
              : active
                ? "var(--ink)"
                : "var(--ink-dim)",
          boxShadow: focus
            ? "var(--focus-ring, 0 0 0 2px var(--accent-edge))"
            : "none",
        }}
      >
        {children}
      </button>
    );
  },
);

function EmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    // Calm centered first-run hint via .spark-empty: a faint workspace-dot
    // glyph, the eyebrow names the absent thing, a body line explains, and the
    // CTA is the shared .spark-btn (built-in hover / press / focus ring). The
    // horizontal padding matches the list body so it sits where rows would.
    <div className="spark-empty" style={{ padding: "28px 8px", gap: 8 }}>
      <span
        aria-hidden
        style={{
          display: "grid",
          placeItems: "center",
          width: 28,
          height: 28,
          marginBottom: 2,
          borderRadius: "var(--radius-surface, 10px)",
          color: "var(--muted-2)",
        }}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3" y="4" width="18" height="6" rx="1.5" />
          <rect x="3" y="14" width="18" height="6" rx="1.5" />
        </svg>
      </span>
      <div className="spark-eyebrow">No workspaces yet</div>
      <div className="spark-empty__body">
        Create one to start orchestrating workers.
      </div>
      <button
        type="button"
        className="spark-btn"
        onClick={onCreate}
        style={{ marginTop: 4 }}
      >
        New workspace
      </button>
    </div>
  );
}

interface RowProps {
  ws: Workspace;
  active: boolean;
  // A nested worktree shares its parent's only workspace icon.
  selectedIcon?: boolean;
  editing: boolean;
  dragging: boolean;
  /** translateY px from the live reorder preview — the row's slide. */
  dragOffset?: number;
  tone?: ChatStatusTone | null;
  working?: boolean;
  /** Agent sessions this workspace holds right now, idle included (a project's covers its worktrees). */
  agentTotal?: number;
  /** How many of those are mid-turn; marks the row busy. */
  agentWorking?: number;
  /** How many of those Codara stopped to save memory (agent hibernation). */
  agentSleeping?: number;
  /** Tabs open in this workspace's own tab bar; 0 hides the count. */
  tabsOpen?: number;
  /** How many of those run something now; brightens the count. */
  tabsRunning?: number;
  /** Current git branch (or short hash when detached); null hides the subtitle. */
  branch?: string | null;
  /** The workspace's folder is not on disk right now (moved/renamed/unmounted). */
  missing?: boolean;
  /** A copy-branch workspace's merge and folder state; null for other rows or before the first read. */
  worktree?: WorktreeRailState | null;
  /** Clean up (merged) or Remove from rail (missing); absent hides both. */
  onCleanUp?: RailCleanUpEntry["cleanUp"];
  /** Folder members inherit their ordered shade from the folder family. */
  folderColorManaged?: boolean;
  /** Flip boundary for the row's "…" AnchoredMenu (the workspaces scroll container). */
  menuBoundaryRef?: React.RefObject<HTMLElement | null>;
  onActivate: () => void;
  onEdit: () => void;
  onChange: (patch: Partial<Workspace>) => void;
  onPreviewColor: (color: string) => void;
  onCloseEditor: () => void;
  onCreateCopyBranch: () => void;
  onDelete: () => void;
  onRowDragStart: (event: React.DragEvent<HTMLDivElement>) => void;
  onRowDragEnd: () => void;
  /** A worktree under its project (rail/WorkspaceChildren): no tile, its branch first, its agent second. */
  nested?: boolean;
  /** A nested row's short branch name (shared/worktree-names.ts). */
  nestedName?: string;
  /** A nested row's agents, most urgent first. */
  nestedAgents?: readonly AgentLine[];
  /** A merged worktree shown from its fold. */
  faded?: boolean;
  /** A top-level row's chevron; a row with nothing under it keeps the gutter so the tiles line up. */
  fold?: { expandable: boolean; open: boolean; onToggle: () => void };
  /** Every agent of a project's family, for its roll-up line. */
  rollupLines?: readonly AgentLine[];
}

// Merged: the branch's work is in its base. A gone branch with a gone folder
// has nothing left but the row, which reads the same way.
const rowMerged = railRowMerged;

const NO_EXTERNAL: readonly WorktreeRailExternal[] = [];

function worktreesOf(tree: RailTree, projectId: string, byId: ReadonlyMap<string, Workspace>): Workspace[] {
  const ids = tree.childrenOf.get(projectId);
  if (!ids) return [];
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * A project's row and, under it, its agents and worktrees (DESIGN.md,
 * "Worktrees in the rail"). Each agent shows on the row it works in; the
 * project's number and roll-up line cover them all, so a folded family still
 * says what works and waits inside it.
 */
function WorkspaceFamily({
  project,
  worktrees,
  external,
  onOpenExternal,
  statesLoaded,
  rowProps,
}: {
  project: Workspace;
  worktrees: Workspace[];
  /** Worktrees of its repository made outside Codara, after its own. */
  external: readonly WorktreeRailExternal[];
  onOpenExternal?: (entry: WorktreeRailExternal) => void;
  statesLoaded: boolean;
  rowProps: (workspace: Workspace) => RowProps;
}) {
  const idsKey = [project.id, ...worktrees.map((worktree) => worktree.id)].join("\n");
  const ids = useMemo(() => idsKey.split("\n"), [idsKey]);
  const lineLists = useAgentLinesOf(ids);
  const projectProps = rowProps(project);
  const childProps = new Map(worktrees.map((worktree) => [worktree.id, rowProps(worktree)]));
  const family = buildRailFamily({
    projectLines: lineLists[0] ?? [],
    children: worktrees.map((worktree, index) => {
      const props = childProps.get(worktree.id)!;
      const creator = worktree.copyBranch?.createdBy;
      return {
        workspaceId: worktree.id,
        lines: lineLists[index + 1] ?? [],
        creatorPaneId: creator?.kind === "agent" ? creator.paneId : undefined,
        createdAt: worktree.copyBranch?.createdAt,
        merged: railMergeState(props.worktree ? rowMerged(props.worktree, props.missing ?? false) : undefined, {
          remote: Boolean(worktree.remote),
          loaded: statesLoaded,
        }),
      };
    }),
  });
  const familyCount = railFamilyAgentCount(
    { total: projectProps.agentTotal, working: projectProps.agentWorking, sleeping: projectProps.agentSleeping },
    worktrees.map((worktree) => {
      const props = childProps.get(worktree.id)!;
      return { total: props.agentTotal, working: props.agentWorking, sleeping: props.agentSleeping };
    }),
  );
  const names = shortWorktreeNames([
    ...worktrees.map((worktree) => worktreeBranch(worktree, childProps.get(worktree.id)?.branch)),
    ...external.flatMap((entry) => entry.branch ?? []),
  ]);
  const nameOf = new Map(worktrees.map((worktree, index) => [worktree.id, names[index]]));
  const externalNames = names.slice(worktrees.length);
  const externalName = new Map(external.filter((entry) => entry.branch).map((entry, index) => [entry.path, externalNames[index]]));
  const expandable = family.own.length > 0 || worktrees.length > 0 || external.length > 0;
  const open = useRailFold(project.id, worktrees.length > 0 || external.length > 0) && expandable;
  const mergedOpen = useRailFold(`merged:${project.id}`, false);
  const mergedCleanUps = family.merged.flatMap((child): RailCleanUpEntry[] => {
    const props = childProps.get(child.workspaceId);
    return props?.onCleanUp ? [{ id: props.ws.id, name: props.ws.name, cleanUp: props.onCleanUp }] : [];
  });
  const renderChild = (workspaceId: string, agents: AgentLine[], faded: boolean) => {
    const props = childProps.get(workspaceId)!;
    return <WorkspaceRow key={workspaceId} {...props} nested nestedName={nameOf.get(workspaceId)} nestedAgents={agents} faded={faded} />;
  };
  return (
    <>
      <WorkspaceRow
        {...projectProps}
        selectedIcon={projectProps.active || worktrees.some((tree) => childProps.get(tree.id)?.active)}
        // Folded, the tile's working ring still shows an agent working in a worktree.
        working={projectProps.working || familyCount.working > 0}
        agentTotal={familyCount.total}
        agentWorking={familyCount.working}
        agentSleeping={familyCount.sleeping}
        fold={{ expandable, open, onToggle: () => setRailFold(project.id, !open) }}
        rollupLines={family.all}
      />
      {open && (
        <WorkspaceChildren
          parentId={project.id}
          dragOffset={projectProps.dragOffset}
          dragging={projectProps.dragging}
          ownAgents={family.own}
          active={[
            ...family.active.map((child) => renderChild(child.workspaceId, child.agents, false)),
            ...external.map((entry) => <ExternalWorktreeRow
                key={`external:${entry.path}`}
                entry={entry}
                name={externalName.get(entry.path)}
                onOpen={entry.branch ? onOpenExternal : undefined}
              />),
          ]}
          merged={{
            count: family.merged.length,
            targets: family.merged.map((child) => childProps.get(child.workspaceId)?.worktree?.target),
            open: mergedOpen,
            onToggle: () => setRailFold(`merged:${project.id}`, !mergedOpen),
            cleanUps: mergedCleanUps,
            worktreeIds: worktrees.map((worktree) => worktree.id),
            rows: family.merged.map((child) => renderChild(child.workspaceId, child.agents, true)),
          }}
        />
      )}
    </>
  );
}

/** A worktree's branch before any name is shortened. */
function worktreeBranch(ws: Workspace, branch: string | null | undefined): string {
  return branch ?? ws.copyBranch?.branch ?? ws.name;
}

/** Who made a worktree, for what, from which branch and when. */
function worktreeOriginTitle(copy: NonNullable<Workspace["copyBranch"]>): string {
  const creator = copy.createdBy?.kind === "agent" ? copy.createdBy : null;
  const created = new Date(copy.createdAt);
  return [
    creator ? `Created by ${agentClientLabel(creator.client ?? "")}` : copy.createdBy ? "Created by you" : null,
    creator?.purpose,
    copy.baseBranch ? `from ${copy.baseBranch}` : null,
    Number.isNaN(created.getTime())
      ? null
      : created.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
  ]
    .filter(Boolean)
    .join(" · ");
}

function WorkspaceRow({
  ws,
  active,
  selectedIcon = active,
  editing,
  dragging,
  dragOffset = 0,
  tone,
  working = false,
  agentTotal = 0,
  agentWorking = 0,
  agentSleeping = 0,
  tabsOpen = 0,
  tabsRunning = 0,
  branch = null,
  missing = false,
  worktree = null,
  onCleanUp,
  folderColorManaged = false,
  menuBoundaryRef,
  onActivate,
  onEdit,
  onChange,
  onPreviewColor,
  onCloseEditor,
  onCreateCopyBranch,
  onDelete,
  onRowDragStart,
  onRowDragEnd,
  nested = false,
  nestedName,
  nestedAgents = [],
  faded = false,
  fold,
  rollupLines,
}: RowProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const colorRef = useRef<HTMLInputElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const pressInAgents = useRef(false);
  const [name, setName] = useState(ws.name);
  const [rowHover, setRowHover] = useState(false);
  const [rowPressed, setRowPressed] = useState(false);
  const [moreHover, setMoreHover] = useState(false);
  const [moreFocus, setMoreFocus] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [statusPickerOpen, setStatusPickerOpen] = useState(false);
  const rowCleanUp = useRailCleanUp([ws.id]);
  const cleaning = rowCleanUp.cleaning;
  // Its own Clean up, or its fold's, is removing it: shown at once.
  const foldRemoving = useContext(RailRemovingContext).has(ws.id);
  const removing = cleaning || foldRemoving;
  const statusEntry = useUserWorkspaceStatus(ws.id);
  const prWatch = usePullRequestWatch(ws.id);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  // Pin as's number grid replaces the row menu's list in place, as in the
  // Agents list; its code loads when the menu opens.
  const [pinView, setPinView] = useState(false);
  const pin = useWorkspacePin(ws.id);
  useEffect(() => {
    if (menuOpen) void loadPinAsGrid();
    else setPinView(false);
  }, [menuOpen]);
  // In-flight color while the OS color dialog is open. The native
  // <input type="color"> streams `input` events 30-60×/sec (sometimes faster)
  // during a drag. We keep the live value here for a LOCAL preview only — just
  // this row's color dot + border — and lift to App state exactly once, on the
  // final `change` event. Crucially we do NOT touch the global `--accent`
  // variable or App state during the drag: doing so re-tinted the whole app
  // (every `color-mix(--accent)` recalculated) and re-themed every terminal on
  // every tick, which dropped frames. The whole-app accent applies on commit.
  const [draftColor, setDraftColor] = useState<string | null>(null);
  // The `input` stream can outrun the frame rate, so the local preview update
  // is coalesced to at most one setState per animation frame.
  const colorRaf = useRef<number | null>(null);
  const pendingColor = useRef<string>("");
  const committedColor = useRef(normalizeHex(ws.color));
  const latestOnChange = useRef(onChange);
  const latestOnPreviewColor = useRef(onPreviewColor);
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The live draft (if a pick is in progress) wins over the committed color.
  const accent = draftColor || ws.color || "var(--accent)";
  const { resolvedTheme } = useTheme();
  const iconInk = useMemo(() => {
    if (folderColorManaged || nested) return undefined;
    return ws.color ? resolveWorkspaceAccent(ws.color).readable : "var(--accent-text)";
  }, [folderColorManaged, nested, ws.color, resolvedTheme]);
  const sshHost = workspaceSshHost(ws);
  const rowIcon = workspaceIconId(ws);
  const merged = rowMerged(worktree, missing);
  const canRemoveFromRail = missing && Boolean(onCleanUp);
  // Nothing was ever committed here and it sat untouched for days: offered,
  // never removed on its own.
  const stale = !missing && !merged && worktree?.stale === true && !worktree.appRunsHere && agentTotal === 0;
  const canCleanUp = !missing && (merged || stale) && Boolean(onCleanUp);
  const runCleanUp = () => {
    if (!onCleanUp || cleaning) return;
    rowCleanUp.start([{ id: ws.id, name: ws.name, cleanUp: onCleanUp }]);
  };
  const quickAction =
    !editing && (canCleanUp || canRemoveFromRail) && (rowHover || cleaning || moreFocus) ? (
      <RowQuickAction
        label={canRemoveFromRail ? "×" : cleaning ? "Removing…" : "Remove"}
        title={
          canRemoveFromRail
            ? ws.copyBranch
              ? "Remove from rail: drops git's record of the worktree, and deletes its branch only if merged"
              : "Remove from rail"
            : stale
              ? "Remove: nothing was ever committed here, so only the empty worktree, its branch and this row go"
              : "Remove the worktree, its merged branch and this row"
        }
        testId={canRemoveFromRail ? "workspace-remove-from-rail" : "workspace-clean-up"}
        iconOnly={canRemoveFromRail}
        disabled={cleaning}
        onClick={runCleanUp}
      />
    ) : null;
  const fullBranch = worktreeBranch(ws, branch);
  const branchTitle = [
    // A name the user gave it shows nowhere else on a nested row.
    nested && !ws.name.includes(fullBranch) ? ws.name : null,
    missing ? `${fullBranch}: folder not found at ${ws.cwd}` : fullBranch,
    ws.copyBranch ? worktreeOriginTitle(ws.copyBranch) : null,
    worktree?.appRunsHere ? "This app runs from here." : null,
    worktree?.uncommitted ? "Its commits are merged, but it has changes that are not committed." : null,
    stale ? "Nothing was committed here and it was not used for a week." : null,
  ]
    .filter(Boolean)
    .join("\n");
  const rowCleanUpFeedback = (
    <>
      <RailCleanUpNotices
        notices={rowCleanUp.notices}
        named={false}
        testId="workspace-clean-up-notice"
        onDismiss={rowCleanUp.dismiss}
      />
      {rowCleanUp.holding.length > 0 && (
        <CleanUpConfirm
          holding={rowCleanUp.holding}
          testId="workspace-clean-up-confirm"
          onCancel={rowCleanUp.cancelHolding}
          onConfirm={rowCleanUp.confirmHolding}
        />
      )}
    </>
  );

  useEffect(() => setName(ws.name), [ws.id, ws.name]);
  useEffect(() => {
    latestOnChange.current = onChange;
  }, [onChange]);
  useEffect(() => {
    latestOnPreviewColor.current = onPreviewColor;
  }, [onPreviewColor]);
  useEffect(() => {
    committedColor.current = normalizeHex(ws.color);
  }, [ws.color]);
  // Clear any pending timers / frames if the row unmounts mid-pick.
  useEffect(() => {
    return () => {
      if (commitTimer.current) clearTimeout(commitTimer.current);
      if (colorRaf.current !== null) cancelAnimationFrame(colorRaf.current);
    };
  }, []);
  useEffect(() => {
    const input = colorRef.current;
    if (!editing || !input) return;

    const commitColor = () => {
      if (commitTimer.current) {
        clearTimeout(commitTimer.current);
        commitTimer.current = null;
      }
      const value = normalizeHex(input.value || pendingColor.current || committedColor.current);
      pendingColor.current = value;
      if (value !== committedColor.current) {
        committedColor.current = value;
        latestOnChange.current({ color: value });
      }
      setDraftColor(null);
    };

    input.addEventListener("change", commitColor);
    input.addEventListener("blur", commitColor);
    return () => {
      input.removeEventListener("change", commitColor);
      input.removeEventListener("blur", commitColor);
    };
  }, [editing]);
  useEffect(() => {
    if (editing && inputRef.current) {
      // Editing hides the "…" button; drop its menu state too so a stale open
      // menu cannot reappear when editing ends.
      setMenuOpen(false);
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  useEffect(() => {
    if (!editing) return;
    const onDown = (e: MouseEvent) => {
      if (rowRef.current && e.target instanceof Node && !rowRef.current.contains(e.target)) {
        commitName();
        onCloseEditor();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseEditor();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const commitName = () => {
    const v = name.trim();
    if (v && v !== ws.name) onChange({ name: v });
  };

  const background = rowPressed
    ? "var(--press, color-mix(in oklab, var(--ink) 12%, transparent))"
    : active
      ? "var(--panel-3)"
      : editing
        ? `color-mix(in oklab, ${accent} 9%, var(--panel))`
        : rowHover
          ? "var(--hover, color-mix(in oklab, var(--ink) 5%, transparent))"
          : "transparent";

  const nestedMark = workspaceAgentsMark(nestedAgents);
  // What a row says at its right when no agent's age does.
  const nestedWord = removing
    ? { testId: "worktree-removing", text: "Removing…" }
    : missing
      ? { testId: "workspace-missing", text: "Folder gone" }
      : nestedMark
        ? null
        : worktree?.appRunsHere
          ? { testId: "worktree-app-here", text: "This app", title: "This app runs from here, so it cannot be removed now." }
          : merged && !(prWatch?.watching && prWatch.pullRequest.phase === "merged")
            ? { testId: "workspace-merged", text: "Merged" }
            : stale
              ? { testId: "worktree-unused", text: "Unused" }
              : null;

  return (
    <div
      ref={rowRef}
      role={nested ? "group" : undefined}
      aria-label={nested ? `Worktree ${nestedName ?? fullBranch}` : undefined}
      aria-description={nested ? branchTitle : undefined}
      data-workspace-id={ws.id}
      data-active={active ? "true" : undefined}
      data-nested={nested ? "true" : undefined}
      className={nested ? (faded || removing ? "spark-rail-row rail-child rail-child-faded" : "spark-rail-row rail-child") : "spark-rail-row"}
      data-removing={removing ? "true" : undefined}
      data-with-agent={nestedMark ? "true" : undefined}
      data-line-down={fold?.open ? "true" : undefined}
      draggable={!editing && !nested}
      onDragStart={(event) => {
        // dragstart fires on the row, not on what was pressed: a press that
        // began on the agents line or list must not start a reorder.
        if (pressInAgents.current) {
          event.preventDefault();
          return;
        }
        onRowDragStart(event);
      }}
      onDragEnd={onRowDragEnd}
      onClick={editing ? undefined : onActivate}
      onContextMenu={(event) => {
        // The row's popovers are portalled out of it, but React still
        // bubbles their events here: a right-click in the icon picker must
        // not swap it for the actions menu.
        if (editing || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
        // A right-click opens the row's "…" actions, where status lives too.
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }}
      onMouseEnter={() => setRowHover(true)}
      onMouseLeave={() => {
        setRowHover(false);
        setRowPressed(false);
      }}
      onMouseDown={(event) => {
        pressInAgents.current =
          event.target instanceof Element && event.target.closest("[data-workspace-agents-area]") !== null;
        if (!editing && !pressInAgents.current) setRowPressed(true);
      }}
      onMouseUp={() => setRowPressed(false)}
      // A project's number counts its whole family; busy follows it, so an
      // agent working in a folded worktree still marks the project busy.
      aria-busy={working || agentWorking > 0}
      data-agent-working={working ? "true" : undefined}
      // The agent census the number showed before it counted tabs, as data
      // for the specs and inspectors that follow agents ("1/3", "3").
      data-agent-count={agentTotal > 0 ? (agentWorking > 0 ? `${agentWorking}/${agentTotal}` : String(agentTotal)) : undefined}
      data-agent-sleeping={agentSleeping > 0 ? String(agentSleeping) : undefined}
      data-copy-branch={ws.copyBranch ? "true" : undefined}
      style={{
        display: "flex",
        // The row's own line, then the agent list when its status line is open.
        flexDirection: "column",
        justifyContent: "center",
        minHeight: nested ? 0 : 32,
        // A copy-branch row whose project is not in the rail indents so it
        // still reads as a branch; one that is hangs under it instead.
        marginLeft: ws.copyBranch && !nested ? 14 : 0,
        // Padding is identical between resting and editing so an inline rename
        // never reflows the row (Apple inline-rename swaps only the affordance,
        // not the geometry).
        padding: nested ? "5px 6px 5px 8px" : "5px 6px 5px 9px",
        background,
        cursor: "default",
        opacity: dragging ? "var(--ws-drag-opacity)" : 1,
        // The native drag image follows the cursor. Keep the source box
        // in place so the preview never reflows the list.
        ...(dragOffset ? { transform: `translate3d(0, ${dragOffset}px, 0)` } : {}),
        position: "relative",
        // Border stays 1px in every state — width never changes, so selection
        // never shifts the box by a hair. The active row carries NO hard border
        // (the soft color fill IS the selection); only editing keeps a faint,
        // very soft color edge as a "this is being renamed" affordance.
        border: editing
          ? `1px solid color-mix(in oklab, ${accent} 24%, var(--rule-soft))`
          : "1px solid transparent",
        // Generous, calm rounding — de-boxed. Surfaces sit at the surface rung.
        borderRadius: nested ? 8 : "var(--radius-surface, 10px)",
        marginBottom: nested ? 1 : 4,
        // --ws-reorder-motion is 0s at rest and the reorder curve for the
        // length of a drag; the list owns it (see styles.css), because an
        // inline transition is not something a class or a media query could
        // override.
        transition:
          "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out), opacity var(--ws-drag-fade, 0s) var(--ease-out), transform var(--ws-reorder-motion, 0s) var(--ease-out-fast)",
      }}
    >
      <div style={{ display: "flex", alignItems: nested ? "flex-start" : "center", gap: 8, width: "100%", minWidth: 0 }}>
        {fold && (fold.expandable ? (
          <button
            type="button"
            className="rail-chevron"
            data-testid="workspace-children-toggle"
            aria-expanded={fold.open}
            title={fold.open ? "Fold" : "Unfold"}
            style={{ marginLeft: -6, marginRight: -4 }}
            onClick={(event) => {
              event.stopPropagation();
              fold.onToggle();
            }}
          >
            <Chevron open={fold.open} />
          </button>
        ) : (
          <span aria-hidden="true" className="rail-chevron-spacer" style={{ marginLeft: -6, marginRight: -4 }} />
        ))}
        {!nested && (
        <button
          type="button"
          data-testid="workspace-icon-tile"
          data-selected={selectedIcon || undefined}
          data-editing={editing || undefined}
          className={working ? "spark-workspace-tile is-working" : "spark-workspace-tile"}
          onClick={(e) => {
            e.stopPropagation();
            if (editing && !folderColorManaged) colorRef.current?.click();
          }}
          tabIndex={editing && !folderColorManaged ? 0 : -1}
          title={
            editing
              ? folderColorManaged
                ? "This workspace's shade follows its folder color and position"
                : "Change color"
              : working
                ? `${ws.name}, agent working`
                : undefined
          }
          style={{
            appearance: "none",
            position: "relative",
            // The color editor and working ring use the workspace color even
            // when the theme sets a fixed app accent.
            width: 20,
            height: 20,
            flex: "0 0 20px",
            padding: 0,
            border: "none",
            borderRadius: 6,
            display: "grid",
            placeItems: "center",
            boxShadow: editing ? `0 0 0 2px color-mix(in oklab, ${accent} 30%, transparent)` : undefined,
            ["--tile-ink" as string]: editing && accent.startsWith("#") ? workspaceAccentInk(accent) : "var(--accent-ink)",
            ["--tile-accent" as string]: accent,
            ["--tile-color" as string]: iconInk,
            cursor: "default",
            overflow: "visible",
            transition:
              "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
          }}
        >
          <WorkspaceIconGlyph icon={rowIcon} size={14} />
        </button>
        )}
        {nested && <RailDot mark={nestedMark} />}
        {!nested && <StatusDot tone={tone} workingRingShown={working} />}
        {editing && !folderColorManaged && (
          <input
            ref={colorRef}
            type="color"
            // Show the draft mid-pick so the native swatch tracks the drag;
            // otherwise reflect the committed color.
            value={normalizeHex(draftColor ?? ws.color)}
            // `input` fires continuously while dragging inside the OS picker.
            // We deliberately do NOT call onChange (App state) or write the
            // global `--accent` variable here — only this row's local draft
            // preview is updated (coalesced to one setState per frame). A
            // global mutation per tick re-tinted the whole app and re-themed
            // every terminal; the whole-app accent is applied once, on commit.
            onInput={(e) => {
              pendingColor.current = e.currentTarget.value;
              if (colorRaf.current === null) {
                colorRaf.current = requestAnimationFrame(() => {
                  colorRaf.current = null;
                  const value = normalizeHex(pendingColor.current);
                  pendingColor.current = value;
                  setDraftColor(value);
                  latestOnPreviewColor.current(value);
                });
              }
              if (commitTimer.current) clearTimeout(commitTimer.current);
              commitTimer.current = setTimeout(() => {
                commitTimer.current = null;
                const value = normalizeHex(pendingColor.current);
                if (value !== committedColor.current) {
                  committedColor.current = value;
                  latestOnChange.current({ color: value });
                }
                setDraftColor(null);
              }, 260);
            }}
            style={{
              position: "absolute",
              width: 0,
              height: 0,
              opacity: 0,
              pointerEvents: "none",
            }}
            tabIndex={-1}
            aria-hidden="true"
          />
        )}

        {editing ? (
          <input
            ref={inputRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitName();
                onCloseEditor();
              }
              if (e.key === "Escape") {
                setName(ws.name);
                onCloseEditor();
              }
            }}
            style={{
              appearance: "none",
              flex: 1,
              minWidth: 0,
              background: "transparent",
              border: "none",
              // Inline rename matches the resting label's exact size + weight,
              // swapping only the border-bottom affordance — so entering edit
              // mode never jumps the type (was 14px/600 -> reflow).
              borderBottom: `1px solid ${accent}`,
              color: "var(--ink)",
              fontFamily: "inherit",
              fontSize: 12,
              fontWeight: 600,
              padding: "1px 0",
              outline: "none",
            }}
          />
        ) : nested ? (
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
            <span className="rail-child-line1">
              <WorktreeName testId="workspace-branch" name={nestedName ?? fullBranch} title={branchTitle} gone={missing} />
              <WorkspacePinKey workspaceId={ws.id} color={ws.color?.trim() || null} />
              <span className="rail-child-meta" data-covered={quickAction ? "true" : undefined}>
                <PullRequestMark entry={prWatch} />
                {nestedWord ? (
                  <span data-testid={nestedWord.testId} title={nestedWord.title} role={removing ? "status" : undefined}>
                    {nestedWord.text}
                  </span>
                ) : (
                  nestedMark && !prWatch?.watching && <WorktreeAgentAge agent={nestedAgents[0]} />
                )}
                {tabsOpen > 0 && <TabCount open={tabsOpen} running={tabsRunning} sleeping={agentSleeping} accent={accent} />}
              </span>
              {quickAction && <span className="rail-child-quick">{quickAction}</span>}
            </span>
            {nestedMark && <WorktreeRowAgent agents={nestedAgents} />}
            <WorkspaceStatusLine workspaceId={ws.id} active={active} />
            {rowCleanUpFeedback}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1, gap: 1 }}>
            {/* The name, then its pinned number's key cap: the name gives
                way (ellipsis), never the tab count or the hover actions. */}
            <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <span
              // A workspace whose folder was moved, renamed, or unmounted is
              // struck through and dimmed rather than removed: the entry may
              // still be wanted (external drive, another machine, a clone in
              // progress), and deleting it on the app's own initiative is not
              // undoable. The strike says "this path is gone" without deciding
              // anything on the user's behalf.
              title={missing ? `${ws.name}: folder not found at ${ws.cwd}` : ws.name}
              style={{
                fontSize: 12,
                fontWeight: 500,
                color: missing ? "var(--muted)" : active ? "var(--ink)" : "var(--ink-dim)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                minWidth: 0,
                ...(missing
                  ? { textDecoration: "line-through", textDecorationThickness: "1px", opacity: 0.75 }
                  : {}),
              }}
            >
              {ws.name}
            </span>
            <WorkspacePinKey workspaceId={ws.id} color={ws.color?.trim() || null} />
            </span>
            {sshHost && (
              <span
                data-testid="workspace-ssh-host"
                title={`SSH ${sshHost}`}
                style={{
                  fontSize: 10.5,
                  lineHeight: "13px",
                  color: active ? "var(--ink-dim)" : "var(--muted)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                <span style={{ fontSize: 9.5, fontWeight: 600, color: "var(--accent-text)" }}>SSH</span>{" "}
                {sshHost}
              </span>
            )}
            {missing && (
              <span
                data-testid="workspace-missing"
                style={{
                  fontSize: 10.5,
                  lineHeight: "13px",
                  color: "var(--muted)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                Folder gone
                {merged && <MergedTag />}
              </span>
            )}
            {branch && !missing && (
              <span
                data-testid="workspace-branch"
                title={ws.copyBranch ? branchTitle : `On branch ${branch}`}
                style={{
                  fontSize: 10.5,
                  lineHeight: "13px",
                  color: active ? "var(--ink-dim)" : "var(--muted)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {branch}
                <PullRequestMark entry={prWatch} hideMerged={merged} />
                {merged && <MergedTag />}
              </span>
            )}
            <WorkspaceStatusLine workspaceId={ws.id} active={active} />
            <WorkspaceAgentsLine workspaceId={ws.id} active={active} lines={rollupLines} />
            {rowCleanUpFeedback}
          </div>
        )}

        {!nested && tabsOpen > 0 && !editing && (
          <TabCount open={tabsOpen} running={tabsRunning} sleeping={agentSleeping} accent={accent} />
        )}

        {!nested && quickAction}

        {/* The 20px button must not make a one-line worktree row taller. */}
        <div style={{ flex: "0 0 18px", margin: nested ? "-2px 0" : undefined }}>
          <button
            ref={menuBtnRef}
            type="button"
            className="spark-rail-row-more"
            aria-haspopup={editing ? undefined : "menu"}
            aria-expanded={editing ? undefined : menuOpen}
            // While renaming this is the "Done" check, not a row action. The
            // icon and status pickers hang off it outside the row, so they
            // keep it shown as an open menu does.
            data-pinned={editing || iconPickerOpen || statusPickerOpen ? "true" : undefined}
            onClick={(e) => {
              e.stopPropagation();
              if (editing) {
                commitName();
                onCloseEditor();
              } else {
                setMenuOpen((o) => !o);
              }
            }}
            onMouseEnter={() => setMoreHover(true)}
            onMouseLeave={() => setMoreHover(false)}
            onFocus={() => setMoreFocus(true)}
            onBlur={() => setMoreFocus(false)}
            title={editing ? "Done" : "Workspace actions"}
            style={{
              appearance: "none",
              // Hover/press tint via .spark-icon-btn; color logic kept (editing
              // -> accent, otherwise muted -> ink-dim on hover/active) and the
              // keyboard focus ring composed inline for parity.
              background:
                !editing && (menuOpen || moreHover)
                  ? "var(--hover-strong, var(--hover))"
                  : "transparent",
              border: "none",
              borderRadius: "var(--radius-control, 7px)",
              color: editing
                ? accent
                : menuOpen || moreHover || active
                  ? "var(--ink-dim)"
                  : "var(--muted-2)",
              width: 18,
              height: 20,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "default",
              padding: 0,
              // Opacity and transition come from .spark-rail-row-more.
              boxShadow: moreFocus
                ? "var(--focus-ring, 0 0 0 2px var(--accent-edge))"
                : "none",
            }}
          >
            {editing ? (
              <svg
                width="11"
                height="11"
                viewBox="0 0 10 10"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="square"
              >
                <polyline points="1.5,5.5 4,8 8.5,2.5" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 10 10" fill="currentColor">
                <circle cx="2" cy="5" r="1" />
                <circle cx="5" cy="5" r="1" />
                <circle cx="8" cy="5" r="1" />
              </svg>
            )}
          </button>
          <AnchoredMenu
            anchorRef={menuBtnRef}
            open={menuOpen && !editing}
            onClose={() => setMenuOpen(false)}
            className="spark-menu"
            role="menu"
            ariaLabel="Workspace actions"
            placement="below"
            boundaryRef={menuBoundaryRef}
            align="end"
            focusSignal={pinView ? "pin" : "main"}
          >
            {pinView ? (
              <div style={{ padding: 4 }}>
                <WorkspacePinGrid workspace={ws} onBack={() => setPinView(false)} onDone={() => setMenuOpen(false)} />
              </div>
            ) : (
            <div style={{ minWidth: 168, maxWidth: 240, padding: 4, display: "grid", gap: 2 }}>
              <RowMenuItem
                label="Rename"
                onClick={() => {
                  setMenuOpen(false);
                  onEdit();
                }}
              />
              <RowMenuItem
                label="Change icon"
                onClick={() => {
                  setMenuOpen(false);
                  setIconPickerOpen(true);
                }}
              />
              <RowMenuItem label={pin === null ? "Pin as" : `Pin as (now ${pin})`} submenu onClick={() => setPinView(true)} />
              {pin !== null && (
                <RowMenuItem
                  label="Unpin"
                  onClick={() => {
                    setMenuOpen(false);
                    unpinWorkspace(ws.id);
                  }}
                />
              )}
              <RowMenuItem
                label="Set status"
                onClick={() => {
                  setMenuOpen(false);
                  setStatusPickerOpen(true);
                }}
              />
              {statusEntry && (
                <RowMenuItem
                  label="Clear status"
                  onClick={() => {
                    setMenuOpen(false);
                    void setWorkspaceStatus(ws.id, { clear: true }).catch(() => undefined);
                  }}
                />
              )}
              <div role="separator" style={{ height: 1, margin: "3px 6px", background: "var(--rule)" }} />
              {!ws.remote && (
                <RowMenuItem
                  label="Create isolated worktree"
                  onClick={() => {
                    setMenuOpen(false);
                    onCreateCopyBranch();
                  }}
                />
              )}
              {menuOpen && !ws.remote ? (
                <AgentSleepMenuItem
                  workspaceId={ws.id}
                  onDone={() => setMenuOpen(false)}
                  render={(item) => <RowMenuItem label={item.label} onClick={item.onClick} />}
                />
              ) : null}
              {ws.remote && (
                <RowMenuItem
                  label={ws.remote.guestHistory ? "Stop saving history on SSH host" : "Save terminal history on SSH host"}
                  onClick={() => {
                    setMenuOpen(false);
                    if (ws.remote) onChange({ remote: { ...ws.remote, guestHistory: !ws.remote.guestHistory } });
                  }}
                />
              )}
              {prWatch && (
                <RowMenuItem
                  label={prWatch.watching ? "Stop watching pull requests in this repo" : "Watch pull requests in this repo"}
                  onClick={() => {
                    setMenuOpen(false);
                    void setRepositoryWatched(prWatch.repository, !prWatch.watching).catch(() => undefined);
                  }}
                />
              )}
              <div role="separator" style={{ height: 1, margin: "3px 6px", background: "var(--rule)" }} />
              {canRemoveFromRail && (
                <RowMenuItem
                  label="Remove from rail"
                  onClick={() => {
                    setMenuOpen(false);
                    runCleanUp();
                  }}
                />
              )}
              {canCleanUp && (
                <RowMenuItem
                  label="Remove worktree and branch"
                  onClick={() => {
                    setMenuOpen(false);
                    runCleanUp();
                  }}
                />
              )}
              <RowMenuItem
                label="Delete"
                danger
                onClick={() => {
                  setMenuOpen(false);
                  onDelete();
                }}
              />
            </div>
            )}
          </AnchoredMenu>
          <AnchoredMenu
            anchorRef={menuBtnRef}
            open={iconPickerOpen && !editing}
            onClose={() => setIconPickerOpen(false)}
            className="spark-menu"
            role="dialog"
            ariaLabel="Change workspace icon"
            placement="below"
            // Viewport-bounded, unlike the row menu: the picker is taller than
            // the rail's scroll box, and flipping inside that box pushed it
            // off the top of the window.
            align="end"
          >
            <WorkspaceIconPicker
              icon={rowIcon}
              color={normalizeHex(ws.color)}
              colorLocked={folderColorManaged}
              onPickIcon={(icon) => {
                onChange({ icon });
                setIconPickerOpen(false);
              }}
              onPickColor={(color) => onChange({ color })}
            />
          </AnchoredMenu>
          <AnchoredMenu
            anchorRef={menuBtnRef}
            open={statusPickerOpen && !editing}
            onClose={() => setStatusPickerOpen(false)}
            className="spark-menu"
            role="dialog"
            ariaLabel={`Status of ${ws.name}`}
            placement="below"
            align="end"
          >
            <WorkspaceStatusPicker
              workspaceId={ws.id}
              onClose={(options) => {
                setStatusPickerOpen(false);
                // From the keyboard, focus goes back to the row's "…" button.
                if (options?.restoreFocus) {
                  window.requestAnimationFrame(() => menuBtnRef.current?.focus({ preventScroll: true }));
                }
              }}
            />
          </AnchoredMenu>
        </div>
      </div>
    </div>
  );
}

function normalizeHex(c: string): string {
  // <input type="color"> only accepts #rrggbb. Reject anything else and fall
  // back to a default so React doesn't warn about a non-conforming value.
  if (/^#[0-9a-fA-F]{6}$/.test(c)) return c.toLowerCase();
  return "#f0c419";
}

// Right-click menu for blank rail space. Anchored to a POINT, not an element,
// so AnchoredMenu doesn't fit — but the same rules apply: portal to body
// (correct glass backdrop, no overflow clipping) and clamp to the viewport.
function RailContextMenu({
  x,
  y,
  anchor,
  onClose,
  children,
}: {
  x: number;
  y: number;
  // The container the right-click landed in; scrolls that move it close the menu.
  anchor: HTMLElement;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pad = 8;
    const rect = el.getBoundingClientRect();
    setPos({
      left: Math.min(Math.max(pad, x), window.innerWidth - rect.width - pad),
      top: Math.min(Math.max(pad, y), window.innerHeight - rect.height - pad),
    });
  }, [x, y]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && ref.current?.contains(target)) return;
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    // Same rule as AnchoredMenu: only a scroll that MOVES THE ANCHOR closes
    // the menu. Closing on any scroll breaks it during a run — the
    // conversation timeline follows streamed output and scrolls itself several
    // times a second, which would flick this menu shut on every token even
    // though the rail hasn't moved. Capture-phase because scroll doesn't
    // bubble; a Document-level scroll contains everything and still closes.
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (!target || !target.contains(anchor)) return;
      onClose();
    };
    // Capture-phase: some dialog surfaces stopPropagation on mousedown.
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      className="spark-menu"
      style={{
        position: "fixed",
        left: pos?.left ?? x,
        top: pos?.top ?? y,
        minWidth: 180,
        padding: 4,
        display: "grid",
        gap: 2,
        zIndex: 60,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

function MergedTag() {
  return (
    <span
      data-testid="workspace-merged"
      title="Its branch is merged into its base"
      style={{
        display: "inline-block",
        marginLeft: 6,
        padding: "0 5px",
        borderRadius: 4,
        fontSize: 9.5,
        lineHeight: "13px",
        fontWeight: 600,
        letterSpacing: "0.02em",
        color: "var(--ok, var(--ink-dim))",
        background: "color-mix(in oklab, var(--ok, var(--ink)) 14%, transparent)",
        verticalAlign: "0px",
      }}
    >
      merged
    </span>
  );
}

// The one action a merged or missing row offers right on the row, shown on
// hover. Clicks never reach the row, which would activate the workspace.
function RowQuickAction({
  label,
  title,
  testId,
  iconOnly = false,
  disabled = false,
  onClick,
}: {
  label: string;
  title: string;
  testId: string;
  iconOnly?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      data-testid={testId}
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        appearance: "none",
        flex: "0 0 auto",
        height: 20,
        minWidth: iconOnly ? 18 : undefined,
        padding: iconOnly ? 0 : "0 7px",
        marginRight: 2,
        border: "none",
        borderRadius: "var(--radius-control, 7px)",
        fontFamily: "inherit",
        fontSize: iconOnly ? 14 : 10.5,
        lineHeight: "20px",
        fontWeight: 600,
        cursor: "default",
        color: hover ? "var(--ink)" : "var(--ink-dim)",
        background: hover ? "var(--hover-strong, var(--hover))" : "color-mix(in oklab, var(--ink) 6%, transparent)",
        opacity: disabled ? 0.6 : 1,
        transition: "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
      }}
    >
      {label}
    </button>
  );
}

function RowMenuItem({
  submenu,
  label,
  icon,
  onClick,
  danger = false,
}: {
  label: string;
  icon?: "monitor" | "folder" | "server";
  submenu?: boolean;
  onClick: () => void;
  danger?: boolean;
}) {
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      role="menuitem"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        appearance: "none",
        textAlign: "left",
        display: "flex",
        gap: 9,
        alignItems: "center",
        width: "100%",
        fontFamily: "inherit",
        fontSize: 12,
        fontWeight: 500,
        padding: "6px 9px",
        borderRadius: "var(--radius-control, 7px)",
        border: "none",
        cursor: "default",
        color: danger ? "var(--danger)" : "var(--ink)",
        background: hover
          ? danger
            ? "var(--danger-soft)"
            : "var(--hover)"
          : "transparent",
        transition: "background var(--motion-fast) var(--ease-out)",
      }}
    >
      {icon && <WorkspaceIconGlyph icon={icon} size={14} />}
      {label}
      {submenu && <span aria-hidden style={{ marginLeft: "auto", color: "var(--muted)" }}>›</span>}
    </button>
  );
}

// The row's tabs as "running over open" (DESIGN.md, "Tab counts in the
// rail"): a muted "3" while none of its three tabs runs, "1/3" in the
// workspace accent while one does. Same 10px tabular type as the folder
// header's member count; the slash and the row placement keep the two apart,
// and no glyph or chip is drawn so the rail stays quiet. Every row counts
// only its own workspace's tabs: a worktree's tabs show on its nested row.
function TabCount(props: { open: number; running: number; sleeping?: number; accent: string }) {
  const { open, running, sleeping = 0, accent } = props;
  const tabs = `tab${open === 1 ? "" : "s"}`;
  const label = [
    running > 0 ? `${running} of ${open} ${tabs} running` : `${open} ${tabs} open`,
    sleeping > 0 ? `${sleeping} agent${sleeping === 1 ? "" : "s"} sleeping` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <span
      role="status"
      title={label}
      aria-label={label}
      data-testid="workspace-tab-count"
      data-running={running > 0 ? "true" : "false"}
      style={{
        flex: "0 0 auto",
        marginRight: 2,
        color: running > 0 ? accent : "var(--muted-2)",
        fontSize: 10,
        fontWeight: 600,
        fontVariantNumeric: "tabular-nums",
        letterSpacing: "0.01em",
        whiteSpace: "nowrap",
        transition: "color 240ms ease",
      }}
    >
      {running > 0 ? (
        <>
          {running}
          <span style={{ color: "var(--muted-2)" }}>/{open}</span>
        </>
      ) : (
        open
      )}
    </span>
  );
}

// Small status-tone badge sitting next to the color dot / branch glyph. It is
// the rail's at-a-glance "which workspace wants me" signal: its fill is the
// run-status tone rolled up across the workspace's runs (blocked / done-unseen
// / live / …). Deliberately static — no pulse — to honor the house rule that
// blocked never animates and to keep the rail calm when nothing is happening.
// Quiet workspaces render nothing: toneWantsAttention is the one gate, so a
// settled tone (done-and-acknowledged, failed, cancelled, idle) draws no dot
// even if a caller hands one down. App's rollup already filters those out;
// this repeats the rule at the paint site so neither layer can regress alone.
function StatusDot(props: { tone?: ChatStatusTone | null; workingRingShown?: boolean }) {
  const { tone, workingRingShown = false } = props;
  if (!toneWantsAttention(tone)) return null;
  // The working ring already says "live" in this row's own color, and it
  // overflows toward this dot's slot; showing both crowds the cluster with
  // two motion signals for one fact. Blocked and done-unseen still land:
  // they carry information the ring does not.
  if (workingRingShown && tone === "live") return null;
  const color = statusToneColor(tone);
  return (
    <span
      aria-hidden
      title={tone}
      style={{
        flex: "0 0 6px",
        width: 6,
        height: 6,
        borderRadius: 999,
        background: color,
        boxShadow: `0 0 0 2px color-mix(in oklab, ${color} 18%, transparent)`,
      }}
    />
  );
}

function ChevronGlyph({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="workspace-folder-chevron"
      style={{ transform: collapsed ? "rotate(-90deg)" : "none" }}
    >
      <path d="M2 3.5 5 6.5 8 3.5" />
    </svg>
  );
}

function FolderGlyph({ color, open }: { color: string; open: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 18 18"
      fill="none"
      stroke={color}
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      style={{ flex: "0 0 14px", filter: open ? `drop-shadow(0 0 5px color-mix(in oklab, ${color} 30%, transparent))` : "none" }}
    >
      <path d="M2.25 5.25h5l1.4 1.6h7.1v6.4a1.5 1.5 0 0 1-1.5 1.5H3.75a1.5 1.5 0 0 1-1.5-1.5v-8Z" />
      <path d="M2.25 5.25V4.6a1.35 1.35 0 0 1 1.35-1.35h3.05l1.3 1.5h6.3a1.5 1.5 0 0 1 1.5 1.5v.6" opacity=".72" />
    </svg>
  );
}
