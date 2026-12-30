import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  GitDiffStats,
  GitFileChange,
  GitOpResult,
  GitLogRow,
  GitStatus,
  Workspace,
} from "@shared/types";
import type { GitHubWorkQueueItem } from "@shared/github";
import type { SourceLane } from "@shared/source-lanes";
import type { WorktreeRailCleanupResult, WorktreeRailExternal } from "@shared/worktree-cleanup";
import type { RailCleanUpAnswer } from "../rail/RailCleanUp";
import SectionHeader, { type SectionHeaderDragProps } from "../../panels/SectionHeader";
import ChangeList from "./ChangeList";
import ChangeSection from "./ChangeSection";
import UntrackedNotListed from "./UntrackedNotListed";
import BranchMenu from "./BranchMenu";
import CommitComposer from "./CommitComposer";
import CommitDetail from "./CommitDetail";
import CommitMenu from "./CommitMenu";
import DiscardRecovery from "./DiscardRecovery";
import GitHubSection, { type GitHubSnapshot } from "./GitHubSection";
import MoreMenu, { type MoreItem } from "./MoreMenu";
import StashSection from "./StashSection";
import SourceControlTabs, { tabPanelProps, type SourceControlView } from "./SourceControlTabs";
import SourceRepoLine from "./SourceRepoLine";
import type { SourceRepo } from "../../git/useSourceRepo";
import { usePullRequestWatches } from "../../git/pullRequestWatchStore";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useSourceLanes, type SourceLanesContext } from "./lanes/useSourceLanes";
import { openLaneFile } from "./lanes/lane-file-open";
import NewAgentDialog from "./lanes/NewAgentDialog";
import FixWithAgentButton from "./fix/FixWithAgentButton";
import { CommitHookFix, ConflictFixBanner } from "./fix/GitPanelFixes";
import { laneOverlaps } from "./lanes/overlaps";
import { useLaneCollisions } from "./lanes/LaneCollisions";
import "./lanes/lanes.css";
import MergedWorktrees from "./tree/MergedWorktrees";
import PullArea from "./tree/PullArea";
import SourceTree from "./tree/SourceTree";
import { CommitDetails, TipDetails, type TipDetailActions } from "./tree/TreeDetails";
import { branchNeeds, branchTip, type BranchSources, type BranchTip } from "./tree/branch-tips";
import { layoutTree, remoteShortName } from "./tree/tree-layout";
import {
  OPEN_SECTIONS,
  readDraft,
  readView,
  recallRepo,
  rememberRepo,
  writeDraft,
  writeView,
  type SourceControlSections,
} from "./sourceControlMemory";
import type { SharedGitStatus } from "../../git/useSharedGitStatus";
import { openAgents } from "./github/given-tasks";
import { SourceAgents, type SourceAgentsValue } from "./github/SourceAgents";
import { useMergeDialog } from "./useMergeDialog";
import { IconButton, InitRepoIcon, MinusGlyph, PlusGlyph, RefreshIcon, Spinner, UndoIcon } from "./git-ui";

/** Main's commits shown at first, and how many more each "Show more" brings. */
const TREE_STEP = 20;

// How long the scroll restore keeps re-applying itself while the tree finishes
// loading. Long enough for a local git read, short enough that
// it can never feel like the panel is scrolling on its own.
const RESTORE_SETTLE_MS = 1_000;
// The same for a repository opened again: its status is read anew first, and
// a large repository's read takes longer than a commit's.
const REPO_RESTORE_SETTLE_MS = 2_000;
// Line counts while files are being written: read at most this often.
const DIFF_STATS_THROTTLE_MS = 2_000;

interface Props extends SourceLanesContext {
  /** The folder every action runs in: the repository shown (`sourceRepo`). */
  cwd: string | null;
  workspace: Workspace | null;
  sourceRepo?: SourceRepo;
  /** Panel-level collapse, driven by the rail's section layout. */
  collapsed: boolean;
  onToggleCollapse: () => void;
  headerDrag?: SectionHeaderDragProps;
  onOpenGitHubQueueItem: (item: GitHubWorkQueueItem) => Promise<boolean>;
  /** Shared status/log poll owned by App (one per active workspace). */
  git: SharedGitStatus;
  /** Opens a changed file's diff as a workbench tab (VS Code-style). */
  onOpenDiffTab: (file: GitFileChange, options?: { pin?: boolean }) => void;
  /** Opens a file's diff within a commit as a workbench tab (history rows). */
  onOpenCommitDiffTab: (path: string, hash: string, options?: { pin?: boolean }) => void;
  /** The diff tab currently focused, if any — highlights its ChangeRow. */
  activeDiffTarget: { path: string; staged: boolean } | null;
  onActivateWorkspace: (id: string) => void;
  onOpenExternalWorktree?: (entry: WorktreeRailExternal) => void;
  onCleanUpWorkspace?: (id: string, answer?: RailCleanUpAnswer) => Promise<WorktreeRailCleanupResult | null>;
  /** Opens a file in the editor by its absolute path. */
  onOpenFile?: (absolutePath: string) => void;
}

// Everything here acts on the selected checkout; the tree also shows the rest
// of the project's branches. GitHub is read once for the tree and both lists.
export default function GitPanel({
  cwd,
  workspace,
  sourceRepo,
  collapsed,
  onToggleCollapse,
  headerDrag,
  onOpenGitHubQueueItem,
  git,
  onOpenDiffTab,
  onOpenCommitDiffTab,
  activeDiffTarget,
  workspaces,
  branchByWorkspaceId,
  worktreeByWorkspaceId,
  worktreeStatesLoaded,
  externalWorktrees,
  onActivateWorkspace,
  onOpenExternalWorktree,
  onCleanUpWorkspace,
  onOpenFile,
}: Props): React.ReactElement {
  // Status/log/loading/gitVersion live in the App-owned shared hook
  // (useSharedGitStatus) so the explorer decorations and diff tabs read the
  // same snapshot this panel does. Everything below is panel-local UI state.
  const { status, log, loading, gitVersion, refresh, notifyChanged, readError } = git;
  // Another repository than the workspace's: its lanes are its own checkout,
  // or the rail's lanes when it is a workspace of its own.
  const otherRepo = Boolean(workspace && cwd && cwd !== workspace.cwd);
  const laneContext = useMemo((): { workspace: Workspace | null; context: SourceLanesContext } => {
    const full = { workspaces, branchByWorkspaceId, worktreeByWorkspaceId, worktreeStatesLoaded, externalWorktrees };
    if (!otherRepo || !workspace || !cwd) return { workspace, context: full };
    const listed = workspaces.find((item) => item.cwd.replace(/[\\/]+$/, "") === cwd.replace(/[\\/]+$/, ""));
    if (listed) return { workspace: listed, context: full };
    const own: Workspace = { ...workspace, id: `${workspace.id}::${cwd}`, cwd, copyBranch: undefined };
    return { workspace: own, context: { workspaces: [own], worktreeStatesLoaded } };
  }, [otherRepo, workspace, cwd, workspaces, branchByWorkspaceId, worktreeByWorkspaceId, worktreeStatesLoaded, externalWorktrees]);
  const lanes = useSourceLanes(laneContext.context, laneContext.workspace, {
    branch: status?.branch ?? null,
    visible: !collapsed && Boolean(status?.isRepo),
    version: gitVersion,
  });
  const laneKey = laneContext.workspace?.id ?? cwd;
  const collisions = useLaneCollisions(lanes);
  const overlaps = useMemo(() => laneOverlaps(lanes, status), [lanes, status]);
  const watches = usePullRequestWatches();
  const [opError, setOpError] = useState<string | null>(null);
  // The last failed commit, so a hook's rejection can go to an agent.
  const [commitFailure, setCommitFailure] = useState<{ output: string; message: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState(() => (cwd ? readDraft(cwd) : ""));
  const [amend, setAmend] = useState(false);
  const [sections, setSections] = useState<SourceControlSections>(
    () => (cwd ? recallRepo(cwd).sections : undefined) ?? OPEN_SECTIONS,
  );
  const [githubRefreshNonce, setGitHubRefreshNonce] = useState(0);
  const [view, setView] = useState<SourceControlView>(() => (cwd ? readView(cwd) : "tree"));
  const [github, setGitHub] = useState<GitHubSnapshot | null>(null);
  const [githubItems, setGitHubItems] = useState<readonly GitHubWorkQueueItem[] | null>(null);
  const [githubLoading, setGitHubLoading] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [stashCount, setStashCount] = useState(0);
  const [canRestore, setCanRestore] = useState(false);
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  // The tree: the row left unfolded, the folds opened, how far down main goes.
  const [openRow, setOpenRow] = useState<string | null>(() => (cwd ? (recallRepo(cwd).openRow ?? null) : null));
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(new Set());
  const [limit, setLimit] = useState(TREE_STEP);
  const [changesOpen, setChangesOpen] = useState(() => (cwd ? (recallRepo(cwd).changesOpen ?? false) : false));
  // The commit box, for who wants to commit by hand.
  const [composing, setComposing] = useState(false);
  const [focusComposer, setFocusComposer] = useState(false);
  const [commitMenu, setCommitMenu] = useState<{ row: GitLogRow; x: number; y: number } | null>(null);
  // A commit selected for inspection — when set, the body shows CommitDetail
  // (the history/inspection agent builds that view).
  const [detailHash, setDetailHash] = useState<string | null>(null);
  // Per-file +added/−removed counts (Hermes-style). Re-read whenever the
  // shared status version bumps; a fetch failure just leaves rows without
  // numbers, so errors are swallowed.
  const [diffStats, setDiffStats] = useState<GitDiffStats | null>(null);
  // The commit the detail pane was showing when it closed. Its history row
  // flashes briefly so the eye re-anchors on return.
  const [returnHighlightHash, setReturnHighlightHash] = useState<string | null>(null);

  // Refs let action guards read live values without going stale.
  const busyRef = useRef<string | null>(busy);
  busyRef.current = busy;
  const cwdRef = useRef<string | null>(cwd);
  cwdRef.current = cwd;
  const statusRef = useRef<GitStatus | null>(status);
  statusRef.current = status;
  // The panel body's scroll position, parked while the detail pane is open.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScrollRef = useRef<number | null>(null);
  // The tree's position while another view is showing: a hidden
  // element drops its scrollTop, so it is read before the switch.
  const treeScrollRef = useRef<number | null>(null);
  // The next scroll restore is for a repository opened again (see the restore).
  const repoRestoreRef = useRef(false);
  // Until then a repository's restored scroll may still be landing, so the
  // list is not where the person left it. A wheel or a press ends it early.
  const repoRestoreUntilRef = useRef(0);
  // The repository whose state the panel holds, and where its list was left.
  const shownRepoRef = useRef<string | null>(null);
  const leftScrollRef = useRef<number | null>(null);
  // Read while rendering the next repository: the page still shows the one
  // being left until this render commits, after which scroll anchoring moves
  // the offset. A scroll event cannot stand in: one just before the switch
  // fires after it.
  if (shownRepoRef.current !== null && shownRepoRef.current !== cwd) {
    const restoring = performance.now() < repoRestoreUntilRef.current;
    leftScrollRef.current = restoring
      ? null
      : detailHash !== null
        ? savedScrollRef.current
        : view === "tree"
          ? (bodyRef.current?.scrollTop ?? null)
          : treeScrollRef.current;
  }
  // A commit that failed after the panel moved to another repository waits
  // here, by the repository it ran in, and is shown with its message on return.
  const parkedCommitFailuresRef = useRef(
    new Map<string, { error: string; hookOutput: string | null; message: string }>(),
  );

  // Another repository shows: put back what it was left with (its message,
  // folds, view and scroll) and drop what only belonged to the last one.
  // Before paint, so the last repository's message never shows in this one.
  useLayoutEffect(() => {
    const left = shownRepoRef.current;
    if (left !== null && left !== cwd && leftScrollRef.current !== null) {
      rememberRepo(left, { scrollTop: leftScrollRef.current });
    }
    leftScrollRef.current = null;
    shownRepoRef.current = cwd;
    setOpError(null);
    setCommitFailure(null);
    setDetailHash(null);
    setReturnHighlightHash(null);
    setMessage(cwd ? readDraft(cwd) : "");
    setAmend(false);
    setDiffStats(null);
    const kept = cwd ? recallRepo(cwd) : {};
    const sectionsKept = kept.sections ?? OPEN_SECTIONS;
    setSections((current) =>
      current.staged === sectionsKept.staged &&
      current.changes === sectionsKept.changes
        ? current
        : sectionsKept,
    );
    setOpenRow(kept.openRow ?? null);
    setChangesOpen(kept.changesOpen ?? false);
    setOpenFolds(new Set());
    setLimit(TREE_STEP);
    setComposing(false);
    setCommitMenu(null);
    const view = cwd ? readView(cwd) : "tree";
    setView(view);
    // A repository seen for the first time starts at the top. The panel's
    // first one has nothing to undo.
    const scroll = kept.scrollTop ?? (left ? 0 : null);
    savedScrollRef.current = view === "tree" ? scroll : null;
    repoRestoreRef.current = view === "tree" && scroll !== null;
    treeScrollRef.current = view === "tree" ? null : scroll;
    const parked = cwd ? parkedCommitFailuresRef.current.get(cwd) : undefined;
    if (cwd && parked) {
      parkedCommitFailuresRef.current.delete(cwd);
      setOpError(parked.error);
      if (parked.hookOutput !== null) setCommitFailure({ output: parked.hookOutput, message: parked.message });
      setMessage(parked.message);
      writeDraft(cwd, parked.message);
    }
  }, [cwd]);

  // Amend rewrites whatever HEAD is when Commit is clicked. An agent can
  // commit in the meantime, so the tick is cleared when the history shows that
  // HEAD moved (their own amend included). It narrows the window, it does not
  // close it: a commit the history has not shown yet can still be reworded.
  const headHash = log?.rows.find((row) => row.isHead)?.hash ?? null;
  const amendHeadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!amend) {
      amendHeadRef.current = null;
      return;
    }
    // No head to compare (the history is loading, or one read failed): keep the tick.
    if (headHash === null) return;
    if (amendHeadRef.current === null) amendHeadRef.current = headHash;
    else if (headHash !== amendHeadRef.current) setAmend(false);
  }, [amend, headHash]);

  const changeView = useCallback(
    (next: SourceControlView) => {
      if (view === "tree" && next !== "tree") treeScrollRef.current = bodyRef.current?.scrollTop ?? null;
      setView(next);
      if (cwd) writeView(cwd, next);
    },
    [view, cwd],
  );

  const changeMessage = useCallback(
    (next: string) => {
      setMessage(next);
      if (cwd) writeDraft(cwd, next);
    },
    [cwd],
  );

  const toggleSection = useCallback(
    (key: keyof SourceControlSections) => {
      const next = { ...sections, [key]: !sections[key] };
      setSections(next);
      if (cwd) rememberRepo(cwd, { sections: next });
    },
    [sections, cwd],
  );

  useLayoutEffect(() => {
    if (view !== "tree") return;
    const saved = treeScrollRef.current;
    treeScrollRef.current = null;
    if (saved !== null && bodyRef.current) bodyRef.current.scrollTop = saved;
  }, [view]);

  // Per-file counts are read again on every gitVersion bump, when the list of
  // changed files moves, and while an agent edits files already in it: that
  // changes neither of the two, only the files on disk.
  useEffect(() => {
    if (!cwd || !status?.isRepo) {
      setDiffStats(null);
      return;
    }
    if (collapsed) return;
    let cancelled = false;
    const read = (): void => {
      void window.spark.git.diffStats(cwd).then(
        (stats) => {
          if (!cancelled) setDiffStats((prev) => (JSON.stringify(prev) === JSON.stringify(stats) ? prev : stats));
        },
        () => {
          /* decoration only: keep the previous stats on a failed read */
        },
      );
    };
    read();
    let timer: number | null = null;
    const unsubscribe = window.spark.fs.onChanged((event) => {
      if (event.root !== cwd || timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        read();
      }, DIFF_STATS_THROTTLE_MS);
    });
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      unsubscribe();
    };
  }, [cwd, status, gitVersion, collapsed]);

  // Run one git mutation: block re-entrancy, surface failures, refresh after.
  // Returns false if skipped because another git action is already in flight.
  const runAction = useCallback(
    async (id: string, fn: () => Promise<GitOpResult>): Promise<boolean> => {
      if (busyRef.current) return false;
      setBusy(id);
      setOpError(null);
      // An action ends in the repository it started in: its error is not
      // shown in another one the panel moved to meanwhile.
      const startedIn = cwdRef.current;
      try {
        const result = await fn();
        if (!result.ok && cwdRef.current === startedIn) setOpError(result.error);
      } catch (err) {
        if (cwdRef.current === startedIn) setOpError((err as Error).message);
      } finally {
        setBusy(null);
        notifyChanged();
      }
      return true;
    },
    [notifyChanged],
  );

  // Passed to the branch / stash sections so a mutation they perform refreshes
  // the whole panel (and bumps the version the other sections re-read on).
  const handleGitChanged = notifyChanged;

  const stageOne = useCallback(
    (file: GitFileChange) => {
      if (cwd) void runAction("stage", () => window.spark.git.stage(cwd, [file.path]));
    },
    [cwd, runAction],
  );
  const unstageOne = useCallback(
    (file: GitFileChange) => {
      if (!cwd) return;
      // A rename is staged under both names. The old one has a row of its own
      // only when the file was copied, and that row is not this one's.
      const { path, oldPath } = file;
      const both = oldPath && !statusRef.current?.staged.some((other) => other.path === oldPath);
      void runAction("unstage", () => window.spark.git.unstage(cwd, both ? [path, oldPath] : [path]));
    },
    [cwd, runAction],
  );
  const discardOne = useCallback(
    (file: GitFileChange) => {
      if (cwd) void runAction("discard", () => window.spark.git.discard(cwd, [file]));
    },
    [cwd, runAction],
  );
  // A folded folder acts on exactly the files its row shows. Discard asks
  // main to list the folder again first and refuses if it changed since (an
  // agent wrote into it), so it never deletes a file nobody saw.
  const stageFolder = useCallback(
    (_dir: string, files: GitFileChange[]) => {
      if (cwd) void runAction("stage", () => window.spark.git.stage(cwd, files.map((file) => file.path)));
    },
    [cwd, runAction],
  );
  const discardFolder = useCallback(
    (dir: string, files: GitFileChange[]) => {
      if (!cwd) return;
      void runAction("discard", () =>
        window.spark.git.discardFolder(
          cwd,
          dir,
          files.map((file) => file.path),
        ),
      );
    },
    [cwd, runAction],
  );
  const prefix = status?.prefix ?? "";
  // Status paths are from the repository root; the workspace may sit below
  // it, so the root is the workspace folder minus the prefix's folders.
  const openFile = useCallback(
    (file: GitFileChange) => {
      if (!cwd || !onOpenFile) return;
      const sep = cwd.includes("\\") ? "\\" : "/";
      const up = prefix.split("/").filter(Boolean).length;
      const parts = cwd.replace(/[\\/]+$/, "").split(/[\\/]/);
      const root = parts.slice(0, parts.length - up).join(sep);
      onOpenFile(root + sep + file.path.replace(/\//g, sep));
    },
    [cwd, onOpenFile, prefix],
  );
  const stageAll = useCallback(() => {
    if (cwd) void runAction("stageAll", () => window.spark.git.stageAll(cwd));
  }, [cwd, runAction]);
  // Discard every working-tree change in one shot. The file list is read from
  // the live status ref rather than the render-time snapshot so a poll landing
  // between the hover and the click cannot make this act on stale paths.
  const discardAll = useCallback(() => {
    if (!cwd) return;
    void runAction("discardAll", () => {
      const files = statusRef.current?.unstaged ?? [];
      if (files.length === 0) return Promise.resolve<GitOpResult>({ ok: true });
      return window.spark.git.discard(cwd, files);
    });
  }, [cwd, runAction]);
  const unstageAll = useCallback(() => {
    if (cwd) void runAction("unstageAll", () => window.spark.git.unstageAll(cwd));
  }, [cwd, runAction]);
  // Push is the one action in this panel that changes what GitHub reports for
  // the branch — a new head commit, and with it the pull request's checks and
  // merge state. It therefore bumps the GitHub block's own key, exactly as
  // publish and merge do, so the next status read is loud and bypasses the
  // main-process cache. The generic `notifyChanged()` in `runAction` cannot
  // carry that signal: it also fires on every editor save, and reacting to it
  // per save is the `gh` subprocess storm this panel was fixed to stop.
  // Bumped after the action settles, success or not — a failed push can still
  // have reached the remote.
  const handlePush = useCallback(() => {
    if (!cwd) return;
    const startedIn = cwdRef.current;
    void runAction("push", () => window.spark.git.push(cwd)).then((ran) => {
      if (ran && cwdRef.current === startedIn) {
        setGitHubRefreshNonce((value) => value + 1);
      }
    });
  }, [cwd, runAction]);
  const handlePull = useCallback(() => {
    if (cwd) void runAction("pull", () => window.spark.git.pull(cwd));
  }, [cwd, runAction]);
  const handleFetch = useCallback(() => {
    if (cwd) void runAction("fetch", () => window.spark.git.fetch(cwd));
  }, [cwd, runAction]);
  const handleInit = useCallback(() => {
    if (cwd) void runAction("init", () => window.spark.git.init(cwd));
  }, [cwd, runAction]);
  const handleRefresh = useCallback(() => {
    setReloading(true);
    setGitHubRefreshNonce((value) => value + 1);
    void refresh(false);
  }, [refresh]);

  // History actions can move HEAD or the working tree. Open diff tabs derive
  // their state from the shared status, so they refresh (or show "no
  // changes") on the version bump — no explicit teardown needed here.
  const handleCheckout = useCallback(
    (ref: string) => {
      if (!cwd) return;
      void runAction("checkout", () => window.spark.git.checkout(cwd, ref));
    },
    [cwd, runAction],
  );
  const handleRevert = useCallback(
    (hash: string) => {
      if (!cwd) return;
      void runAction("revert", () => window.spark.git.revert(cwd, hash));
    },
    [cwd, runAction],
  );
  const handleUndoLastCommit = useCallback(() => {
    if (!cwd) return;
    void runAction("undo", () => window.spark.git.undoLastCommit(cwd));
  }, [cwd, runAction]);

  const handleGenerateMessage = useCallback(async (): Promise<void> => {
    if (!cwd || busyRef.current) return;
    const startedIn = cwdRef.current;
    setBusy("generateMessage");
    setOpError(null);
    try {
      const result = await window.spark.git.generateCommitMessage(cwd);
      if (cwdRef.current !== startedIn) return;
      if (result.ok) changeMessage(result.message);
      else setOpError(result.error);
    } catch (err) {
      if (cwdRef.current === startedIn) setOpError((err as Error).message);
    } finally {
      setBusy(null);
      void refresh(true);
    }
  }, [cwd, refresh, changeMessage]);

  // Commit. For a normal commit with nothing staged, stage everything first so
  // the button doubles as "Commit All" (matching VS Code). For an amend, never
  // auto-stage: amend rewrites the last commit with exactly what's staged (or
  // a pure reword when nothing is staged).
  const handleCommit = useCallback(
    async (amend: boolean): Promise<void> => {
      if (!cwd || busyRef.current) return;
      const text = message.trim();
      if (!text) return;
      const startedIn = cwd;
      const nothingStaged = (statusRef.current?.staged.length ?? 0) === 0;
      const fail = (error: string, hookOutput: string | null): void => {
        if (cwdRef.current !== startedIn) {
          parkedCommitFailuresRef.current.set(startedIn, { error, hookOutput, message: text });
          return;
        }
        setOpError(error);
        setChangesOpen(true);
        if (hookOutput !== null) setCommitFailure({ output: hookOutput, message: text });
        // The box was emptied while the commit ran: the message comes back.
        setMessage((current) => current || text);
        if (!readDraft(startedIn)) writeDraft(startedIn, text);
      };
      setBusy("commit");
      setOpError(null);
      setCommitFailure(null);
      try {
        if (!amend && nothingStaged) {
          const staged = await window.spark.git.stageAll(cwd);
          if (!staged.ok) {
            fail(staged.error, null);
            return;
          }
        }
        const result = await window.spark.git.commit(cwd, text, amend);
        if (!result.ok) fail(result.error, result.error);
        else {
          // Committed: the draft is gone for good, even if the panel moved on.
          writeDraft(startedIn, "");
          if (cwdRef.current === startedIn) setMessage("");
        }
      } catch (err) {
        fail((err as Error).message, null);
      } finally {
        setBusy(null);
        notifyChanged();
      }
    },
    [cwd, message, notifyChanged],
  );

  // Clicking a changed row opens (or focuses) its diff as a preview tab;
  // double-clicking pins it so the next row click opens a fresh tab.
  const openDiff = useCallback(
    (file: GitFileChange) => {
      setDetailHash(null);
      onOpenDiffTab(file);
    },
    [onOpenDiffTab],
  );
  const pinDiff = useCallback(
    (file: GitFileChange) => {
      setDetailHash(null);
      onOpenDiffTab(file, { pin: true });
    },
    [onOpenDiffTab],
  );

  // Open a commit in the inspection view (built by the history/inspection
  // agent). The list keeps its scroll position for the trip back — hiding it
  // takes it out of layout, which zeroes scrollTop, so it has to be read
  // before the state change.
  const openCommitDetail = useCallback((hash: string) => {
    savedScrollRef.current = bodyRef.current?.scrollTop ?? null;
    repoRestoreRef.current = false;
    setReturnHighlightHash(null);
    setDetailHash(hash);
  }, []);

  const closeCommitDetail = useCallback(() => {
    setReturnHighlightHash(detailHash);
    setDetailHash(null);
  }, [detailHash]);

  // Back to the list: put the scroll exactly where it was, then make sure the
  // commit the user ended on is actually on screen — after stepping through
  // prev/next it may be nowhere near the saved position, and seeing it beats
  // honouring a stale scrollTop.
  //
  // One pass is not enough. Unfolded rows and
  // the changed files finish loading on their own schedule, so at the moment of the restore the
  // list can still be short enough to clamp the saved offset. The restore
  // re-applies as the list resizes until the anchor row is genuinely in view,
  // then stops — bounded by a deadline so it can never keep fighting the user,
  // and abandoned outright the moment the user scrolls for themselves.
  //
  // A repository opened again is restored the same way, with one difference:
  // the render that shows it still holds the last repository's status (the
  // shared poll clears it after this), so landing on that content proves
  // nothing. The offset is re-applied until the deadline instead.
  useLayoutEffect(() => {
    if (detailHash !== null || view !== "tree") return;
    const body = bodyRef.current;
    const list = listRef.current;
    const saved = savedScrollRef.current;
    if (!body || saved === null) return;
    savedScrollRef.current = null;
    const untilDeadline = repoRestoreRef.current;
    repoRestoreRef.current = false;
    const anchorHash = returnHighlightHash;
    // Once the anchor row has had to pull the viewport off the saved offset,
    // the saved offset stops being re-applied — otherwise the two fight.
    let anchored = false;

    const apply = (): boolean => {
      if (!anchored) body.scrollTop = saved;
      // scrollTop is fractional on HiDPI, and a clamped restore lands short —
      // sub-pixel is landed, anything more means the list is still growing.
      const restored = Math.abs(body.scrollTop - saved) < 1;
      const row = anchorHash
        ? body.querySelector<HTMLElement>(`[data-commit-hash="${CSS.escape(anchorHash)}"]`)
        : null;
      // No row to anchor on (no highlight, history collapsed, log still
      // loading) — the saved offset landing exactly is all we can ask for.
      if (!row) return restored;
      const bodyBox = body.getBoundingClientRect();
      let rowBox = row.getBoundingClientRect();
      if (rowBox.top < bodyBox.top || rowBox.bottom > bodyBox.bottom) {
        row.scrollIntoView({ block: "nearest" });
        anchored = true;
        rowBox = row.getBoundingClientRect();
      }
      return rowBox.top >= bodyBox.top && rowBox.bottom <= bodyBox.bottom;
    };

    let observer: ResizeObserver | null = null;
    let timer = 0;
    const finish = (): void => {
      observer?.disconnect();
      observer = null;
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
      }
      body.removeEventListener("wheel", byPerson);
      body.removeEventListener("pointerdown", byPerson);
      body.removeEventListener("keydown", byPerson);
      body.removeEventListener("scroll", apply);
    };
    const byPerson = (): void => {
      repoRestoreUntilRef.current = 0;
      finish();
    };

    if ((apply() && !untilDeadline) || !list) return;
    const settleMs = untilDeadline ? REPO_RESTORE_SETTLE_MS : RESTORE_SETTLE_MS;
    if (untilDeadline) repoRestoreUntilRef.current = performance.now() + settleMs;
    // The scroll container's own box never changes, so the content wrapper is
    // what has to be watched for the rows settling.
    observer = new ResizeObserver(() => {
      if (apply() && !untilDeadline) finish();
    });
    observer.observe(list);
    timer = window.setTimeout(finish, settleMs);
    body.addEventListener("wheel", byPerson, { passive: true });
    body.addEventListener("pointerdown", byPerson);
    body.addEventListener("keydown", byPerson);
    // A list emptied and filled again within a frame ends at the same height,
    // which the observer does not report, but its scroll went to the top.
    if (untilDeadline) body.addEventListener("scroll", apply, { passive: true });
    return finish;
  }, [detailHash, returnHighlightHash, cwd, view]);

  // The flash is a one-shot cue, not a selection — let it go once it has faded.
  useEffect(() => {
    if (!returnHighlightHash) return;
    const timer = window.setTimeout(() => setReturnHighlightHash(null), 1200);
    return () => window.clearTimeout(timer);
  }, [returnHighlightHash]);

  // History is newest-first, so the previous row is the newer commit.
  const commitHashes = useMemo(
    () => (log?.rows ?? []).map((row) => row.hash).filter((hash): hash is string => Boolean(hash)),
    [log],
  );
  const detailIndex = detailHash ? commitHashes.indexOf(detailHash) : -1;
  const showNewerCommit =
    detailIndex > 0 ? () => setDetailHash(commitHashes[detailIndex - 1]) : null;
  const showOlderCommit =
    detailIndex >= 0 && detailIndex < commitHashes.length - 1
      ? () => setDetailHash(commitHashes[detailIndex + 1])
      : null;

  const disabled = busy !== null;
  const readFailure = status?.error ?? log?.error ?? readError ?? null;
  // The read repeats, and its error with it: a dismissed one stays away until
  // it changes or a read succeeds.
  const [dismissedFailure, setDismissedFailure] = useState<string | null>(null);
  useEffect(() => {
    if (readFailure !== dismissedFailure) setDismissedFailure(null);
  }, [readFailure, dismissedFailure]);
  const displayError = opError ?? (readFailure === dismissedFailure ? null : readFailure);
  const staged = status?.staged ?? [];
  const unstaged = status?.unstaged ?? [];
  const stagedCount = staged.length;
  const notListed = status?.untrackedNotListed;
  const unstagedCount = unstaged.length + (notListed?.count ?? 0);
  const changeCount = stagedCount + unstagedCount;
  const canCommit = message.trim().length > 0 && !status?.hasConflicts && (amend || changeCount > 0);
  const canGenerateMessage = changeCount > 0;
  const commitLabel = stagedCount === 0 && unstagedCount > 0 ? "Commit All" : "Commit";
  // Views only make sense over a repository; a folder that is not one keeps
  // the single page that offers to initialize it.
  const showTabs = !collapsed && Boolean(cwd) && Boolean(status?.isRepo);
  // A rejected commit's hook output and its Fix with agent sit with the error
  // they explain, wherever the commit box is scrolled to.
  const notices =
    cwd && status?.isRepo ? (
      <>
        <ConflictFixBanner cwd={cwd} status={status} />
        {displayError && (
          <ErrorStrip
            text={displayError}
            onDismiss={() => {
              if (opError === null) setDismissedFailure(readFailure);
              setOpError(null);
              setCommitFailure(null);
            }}
          />
        )}
        {commitFailure && opError === commitFailure.output ? (
          <CommitHookFix cwd={cwd} output={commitFailure.output} commitMessage={commitFailure.message} />
        ) : null}
      </>
    ) : null;
  const onGitHub = github && github.cwd === cwd && github.branch === status?.branch ? github.status : null;
  const repository = onGitHub?.kind === "ready" ? onGitHub.repository.nameWithOwner : null;
  const defaultBranch = onGitHub?.kind === "ready" ? (onGitHub.repository.defaultBranch ?? null) : null;
  const ownPullRequest = onGitHub?.kind === "ready" ? (onGitHub.pullRequest ?? null) : null;

  // The tree. Each step is remembered on its own inputs, so typing a commit
  // message or a poll that found nothing new draws none of it again.
  const rows = log?.rows;
  const laneList = useMemo(() => [...(lanes.own ? [lanes.own] : []), ...lanes.others], [lanes]);
  const sources = useMemo<BranchSources>(
    () => ({ lanes: laneList, watches, repository, own: ownPullRequest, items: githubItems ?? [], clashes: collisions }),
    [laneList, watches, repository, ownPullRequest, githubItems, collisions],
  );
  const headBranch = status?.detached ? null : (status?.branch ?? null);
  const upstream = status?.upstream ?? null;
  const composerShown = composing || message !== "" || amend || commitFailure !== null;
  const changesShown = changeCount > 0 || composerShown ? true : (lanes.own?.agents.length ?? 0) > 0 ? "trunk" : false;
  const layout = useMemo(
    () =>
      layoutTree({
        rows: rows ?? [],
        defaultBranch,
        headBranch,
        upstream,
        checkouts: laneList.map((lane) => ({
          id: lane.id,
          branch: lane.own ? headBranch : lane.branch,
          own: lane.own,
          idle: lane.agents.length === 0 && (lane.changes?.fileCount ?? 0) === 0,
        })),
        landed: new Set(lanes.merged.flatMap((lane) => lane.branch ?? [])),
        needs: branchNeeds(sources),
        limit,
        opened: openFolds,
        changes: changesShown,
      }),
    [rows, defaultBranch, headBranch, upstream, laneList, lanes.merged, sources, limit, openFolds, changesShown],
  );
  const pushed = useMemo(
    () =>
      new Set(
        (rows ?? []).flatMap((row) => (row.refs ?? []).filter((ref) => row.refKinds?.[ref] === "remote").map(remoteShortName)),
      ),
    [rows],
  );
  const listed = repository !== null && githubItems !== null;
  const tips = useMemo(() => {
    const byId = new Map(laneList.map((lane) => [lane.id, lane]));
    const out = new Map<string, BranchTip>();
    for (const row of layout.rows) {
      for (const tip of row.kind === "tip" ? [row.tip] : row.kind === "more" ? row.tips : []) {
        const place = { local: tip.remote === null, pushed: tip.branch !== null && pushed.has(tip.branch), listed, unsaved: row.kind === "tip" && row.here ? changeCount : 0 };
        out.set(tip.key, branchTip(tip.branch, tip.checkoutId ? (byId.get(tip.checkoutId) ?? null) : null, place, sources));
      }
    }
    return out;
  }, [layout, laneList, pushed, listed, sources, changeCount]);

  const changesOpenRef = useRef(changesOpen);
  changesOpenRef.current = changesOpen;
  const showChanges = useCallback(
    (open: boolean) => {
      setChangesOpen(open);
      if (cwd) rememberRepo(cwd, { changesOpen: open });
    },
    [cwd],
  );
  const toggleRow = useCallback(
    (key: string) => {
      setOpenRow((current) => {
        const next = current === key ? null : key;
        if (cwd) rememberRepo(cwd, { openRow: next });
        return next;
      });
    },
    [cwd],
  );
  const toggleFold = useCallback((key: string) => {
    setOpenFolds((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const openCommitMenu = useCallback((row: GitLogRow, x: number, y: number) => {
    if (row.hash) setCommitMenu({ row, x, y });
  }, []);
  // Any press elsewhere takes the menu away. The press that opened it is
  // stopped at its row, so it never gets here.
  useEffect(() => {
    if (!commitMenu) return;
    const close = (): void => setCommitMenu(null);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("resize", close);
    window.addEventListener("contextmenu", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("contextmenu", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [commitMenu]);

  const afterMerge = useCallback(() => {
    setGitHubRefreshNonce((value) => value + 1);
    notifyChanged();
  }, [notifyChanged]);
  const { mergeLane, mergePullRequest, dialog: mergeDialog } = useMergeDialog(afterMerge);
  const mergeTip = useCallback(
    (info: BranchTip) => {
      if (info.lane?.pullRequest) mergeLane(info.lane);
      else if (cwd && info.pr?.summary) mergePullRequest({ cwd, repository: info.pr.repository, pullRequest: info.pr.summary });
    },
    [cwd, mergeLane, mergePullRequest],
  );
  const openAgent = useCallback((info: BranchTip) => {
    const target = info.lane?.agents[0]?.target;
    if (target) void getAgentBoardSources().navigate?.(target);
  }, []);
  const openWorktree = useCallback(
    (lane: SourceLane) => {
      if (lane.workspaceId) {
        onActivateWorkspace(lane.workspaceId);
        return;
      }
      const entry = externalWorktrees?.find((item) => item.path === lane.path);
      if (entry?.branch) onOpenExternalWorktree?.(entry);
    },
    [externalWorktrees, onActivateWorkspace, onOpenExternalWorktree],
  );
  const agentsHere = useMemo<SourceAgentsValue>(
    () => ({
      workspaceId: workspace && !workspace.remote ? workspace.id : null,
      agents: openAgents(laneList),
      onOpenChat: (paneId) => {
        const target = laneList.flatMap((lane) => lane.agents).find((line) => line.target?.type === "terminal" && line.target.paneId === paneId)?.target;
        if (target) void getAgentBoardSources().navigate?.(target);
      },
      onOpenWorktree: openWorktree,
    }),
    [workspace, laneList, openWorktree],
  );
  const tipActions: TipDetailActions = {
    onOpenChat: openAgent,
    onOpenWorktree: (info) => {
      if (info.lane) openWorktree(info.lane);
    },
    onMerge: mergeTip,
    onOpenLaneFile: (info, file) => {
      const { lane } = info;
      if (!lane) return;
      const workspaceId = lane.own ? workspace?.id : lane.workspaceId;
      if (workspaceId) void openLaneFile({ workspaceId, path: lane.path }, file.path, { deleted: file.status === "deleted" });
      else openWorktree(lane);
    },
    onReviewCopy: (file) => {
      showChanges(true);
      openDiff(file);
    },
    onOpenFileDiff: onOpenCommitDiffTab,
    onInspect: openCommitDetail,
  };

  const commitByHand = (): void => {
    changeView("tree");
    setDetailHash(null);
    showChanges(true);
    setComposing(true);
    setFocusComposer(true);
  };
  useEffect(() => {
    if (!focusComposer) return;
    setFocusComposer(false);
    const box = bodyRef.current?.querySelector<HTMLTextAreaElement>(".scm-commit-message");
    box?.scrollIntoView({ block: "nearest" });
    box?.focus();
  }, [focusComposer]);

  // The arrow turns until everything the click asked for has been read.
  useEffect(() => {
    if (!reloading || loading || githubLoading) return;
    const timer = window.setTimeout(() => setReloading(false), 300);
    return () => window.clearTimeout(timer);
  }, [reloading, loading, githubLoading]);

  const canStartAgent = Boolean(workspace && !workspace.remote);
  const waiting = layout.rows.some((row) => row.kind === "more");
  const more: MoreItem[][] = [
    [
      { id: "fetch", label: "Fetch", title: "Look for new changes without taking them", disabled, run: handleFetch },
      { id: "pull", label: "Pull", title: "Take the new changes from the remote", disabled, run: handlePull },
      { id: "push", label: "Push", title: "Send your changes to the remote", disabled, run: handlePush },
    ],
    [
      { id: "commit", label: "Commit by hand", run: commitByHand },
      { id: "stashes", label: "Stashes", note: stashCount ? String(stashCount) : undefined, title: "Put changes aside and take them back", run: () => changeView("stashes") },
      ...(canRestore ? [{ id: "restore", label: "Restore discarded changes", run: () => changeView("stashes") }] : []),
    ],
    [
      ...(waiting
        ? [
            {
              id: "branches",
              label: "Show all branches",
              run: () => {
                changeView("tree");
                setOpenFolds((current) => new Set([...current, "more"]));
              },
            },
          ]
        : []),
      ...(canStartAgent
        ? [{ id: "new-agent", label: "New agent", title: "Start an agent on a task, in its own worktree. Spends that agent's usage", run: () => setNewAgentOpen(true) }]
        : []),
    ],
  ];

  const pullRequestCount = githubItems?.filter((item) => item.kind === "pull-request").length ?? (ownPullRequest?.state === "OPEN" ? 1 : 0);
  const issueCount = githubItems?.filter((item) => item.kind === "issue").length ?? 0;
  const ownAgent = lanes.own?.agents[0];
  const ownTip = layout.rows.find((row) => row.kind === "tip" && row.here);
  const ownInfo = lanes.own && !ownTip ? branchTip(null, lanes.own, { local: true, pushed: true, listed: true }, sources) : null;
  const conflicted = status?.hasConflicts ?? false;

  const changesDetail =
    cwd && status?.isRepo && changesOpen ? (
      <div className="tree-changes" data-testid="source-changes-detail">
        <div className="tree-actions">
          {changeCount > 0 && !conflicted ? (
            <FixWithAgentButton cwd={cwd} kind="commit" label="Ask an agent to commit" title="An agent reads the changes, writes the message and commits" className="tree-do is-main" />
          ) : null}
          {ownAgent?.target && ownInfo ? (
            <button type="button" className="tree-do" onClick={() => openAgent(ownInfo)}>
              Open its chat
            </button>
          ) : null}
          {composerShown || workspace?.remote ? null : (
            <button type="button" className="tree-do" data-testid="commit-by-hand" onClick={commitByHand}>
              Commit by hand
            </button>
          )}
        </div>
        {composerShown || workspace?.remote ? (
          <CommitComposer
            message={message}
            onMessageChange={changeMessage}
            onCommit={(nextAmend) => void handleCommit(nextAmend)}
            amend={amend}
            onAmendChange={setAmend}
            onGenerateMessage={() => void handleGenerateMessage()}
            canCommit={canCommit}
            canGenerateMessage={canGenerateMessage}
            commitLabel={commitLabel}
            stagedCount={stagedCount}
            busy={busy}
            branch={status.branch}
            repoName={otherRepo && cwd ? cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : undefined}
            detached={status.detached}
          />
        ) : null}
        {[true, false].map((indexed) => {
          const count = indexed ? stagedCount : unstagedCount;
          const key = indexed ? "staged" : "changes";
          if (!count) return null;
          return (
            <ChangeSection
              key={key}
              title={indexed ? "Staged" : "Unstaged"}
              count={count}
              collapsed={sections[key]}
              onToggle={() => toggleSection(key)}
              disabled={disabled}
              actions={
                indexed
                  ? [{ key: "unstage-all", title: "Unstage all changes", icon: <MinusGlyph />, onClick: unstageAll }]
                  : [
                      {
                        key: "discard-all",
                        title: notListed ? "Discard the listed changes" : "Discard all changes",
                        icon: <UndoIcon />,
                        onClick: discardAll,
                        confirm: {
                          question: unstaged.length === 1 ? "Discard 1 file?" : `Discard ${unstaged.length} files?`,
                          title: "Throw these changes away. This cannot be undone",
                        },
                      },
                      { key: "stage-all", title: "Stage all changes", icon: <PlusGlyph />, onClick: stageAll },
                    ]
              }
            >
              <ChangeList
                files={indexed ? staged : unstaged}
                staged={indexed}
                prefix={prefix}
                disabled={disabled}
                stats={indexed ? diffStats?.staged : diffStats?.unstaged}
                selectedPath={activeDiffTarget?.staged === indexed ? activeDiffTarget.path : null}
                onOpenDiff={openDiff}
                onPinDiff={pinDiff}
                onStage={stageOne}
                onUnstage={unstageOne}
                onDiscard={discardOne}
                onOpenFile={onOpenFile ? openFile : undefined}
                onStageFolder={stageFolder}
                onDiscardFolder={discardFolder}
              />
              {!indexed && notListed ? <UntrackedNotListed notListed={notListed} /> : null}
            </ChangeSection>
          );
        })}
      </div>
    ) : null;

  const panel = (
    <div
      style={{
        height: "100%",
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      <SectionHeader
        label="Source Control"
        collapsed={collapsed}
        onToggleCollapse={onToggleCollapse}
        {...headerDrag}
        count={collapsed && changeCount > 0 ? changeCount : undefined}
        meta={
          loading || busy ? (
            <span style={{ display: "inline-flex", paddingLeft: 2 }}>
              <Spinner size={11} />
            </span>
          ) : undefined
        }
      />

      {!collapsed && sourceRepo ? (
        <SourceRepoLine
          repo={sourceRepo}
          workspaceCwd={workspace?.cwd ?? null}
          branch={status?.isRepo ? (status.branch ?? null) : null}
        />
      ) : null}

      {showTabs && cwd && status ? (
        <>
          <BranchMenu
            key={cwd}
            fallbackBranch={status.branch}
            cwd={cwd}
            onChanged={handleGitChanged}
            refreshKey={gitVersion}
            disabled={disabled}
            trailing={
              <span className="scm-head-actions">
                <IconButton title="Reload" onClick={handleRefresh} disabled={disabled || reloading} size={26}>
                  <span style={{ display: "inline-flex", animation: reloading ? "spark-spin 0.8s linear infinite" : undefined }}>
                    <RefreshIcon />
                  </span>
                </IconButton>
                <MoreMenu groups={more} />
              </span>
            }
          />
          <SourceControlTabs view={view} counts={{ "pull-requests": pullRequestCount, issues: issueCount }} onChange={changeView} />
          {/* A conflict or a failed git action shows on every view, under the
              strip: a stash pop that conflicts happens on Stashes. */}
          {notices}
          {/* Pull requests and Issues share one block, so GitHub is read once
              for both. It stays mounted behind its tab: the counts and the
              tree's branches come from the same read. */}
          <div className="scm-tabpanel" {...tabPanelProps(["pull-requests", "issues"], view)}>
            <GitHubSection
              cwd={cwd}
              gitStatus={status}
              view={view === "issues" ? "issues" : "pull-requests"}
              sources={sources}
              onSnapshot={setGitHub}
              onItems={setGitHubItems}
              onLoading={setGitHubLoading}
              onMerge={(repositoryName, pullRequest) => mergePullRequest({ cwd, repository: repositoryName, pullRequest })}
              refreshKey={gitVersion}
              userRefreshKey={githubRefreshNonce}
              queue={
                workspace && !workspace.remote
                  ? {
                      sourceWorkspaceId: workspace.id,
                      refreshKey: githubRefreshNonce,
                      onOpenItem: onOpenGitHubQueueItem,
                    }
                  : null
              }
              onPublished={afterMerge}
            />
          </div>
          <div className="scm-tabpanel" {...tabPanelProps(["stashes"], view)}>
            <button type="button" className="tree-link scm-back" onClick={() => changeView("tree")}>
              ‹ Back
            </button>
            <StashSection
              cwd={cwd}
              onChanged={handleGitChanged}
              refreshKey={gitVersion}
              disabled={disabled}
              hasChanges={changeCount > 0}
              alwaysShow
              onCount={setStashCount}
            />
            {!prefix && workspaces.some((w) => !w.remote && w.cwd === cwd) && (
              <DiscardRecovery key={cwd} cwd={cwd} disabled={disabled} runAction={runAction} onAvailable={setCanRestore} />
            )}
          </div>
        </>
      ) : null}

      {!collapsed && (
        <div
          ref={bodyRef}
          {...(showTabs ? tabPanelProps(["tree"], view) : {})}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: detailHash ? "hidden" : "auto",
            overflowX: "hidden",
          }}
        >
          {!cwd ? (
            <PanelMessage text="No active workspace." />
          ) : (
            <>
              {detailHash && (
                <CommitDetail
                  cwd={cwd}
                  hash={detailHash}
                  onClose={closeCommitDetail}
                  onNewer={showNewerCommit}
                  onOlder={showOlderCommit}
                  onOpenFileDiff={onOpenCommitDiffTab}
                />
              )}
              {/* Hidden, never unmounted, while a commit's full view is open,
                  so the way back finds the tree as it was. */}
              <div ref={listRef} style={{ display: detailHash ? "none" : "block" }}>
                {!status?.isRepo && readFailure ? (
                  <ReadFailed text={readFailure} busy={disabled || loading} onRetry={handleRefresh} />
                ) : status === null ? (
                  <PanelMessage text="" />
                ) : !status.isRepo ? (
                  <>
                    {opError && <ErrorStrip text={opError} onDismiss={() => setOpError(null)} />}
                    <NonRepoState busy={disabled} onInit={handleInit} repoCount={sourceRepo?.choices.length ?? 0} />
                  </>
                ) : (
                  <>
                    <PullArea
                      status={status}
                      hasRemote={pushed.size > 0}
                      hasCommits={(rows?.length ?? 0) > 0}
                      busy={busy}
                      onPull={handlePull}
                      onPush={handlePush}
                    />
                    {!log ? <PanelMessage text="Reading the history…" /> : null}
                    <SourceTree
                      layout={layout}
                      tips={tips}
                      changes={
                        changesShown
                          ? {
                              title: conflicted
                                ? "Some files have conflicts"
                                : changeCount > 0
                                  ? `${changeCount} file${changeCount === 1 ? "" : "s"} not saved yet`
                                  : "Everything is saved",
                              line: ownInfo?.agent ? `${ownInfo.agent} · ${ownInfo.state.text}` : null,
                              tone: conflicted ? "bad" : (ownInfo?.state.tone ?? "quiet"),
                              live: ownInfo?.state.live ?? false,
                              open: changesOpen,
                              onToggle: () => showChanges(!changesOpenRef.current),
                              detail: changesDetail,
                            }
                          : null
                      }
                      openKey={openRow}
                      onOpen={toggleRow}
                      opened={openFolds}
                      onFold={toggleFold}
                      onMore={() => setLimit((value) => value + TREE_STEP)}
                      highlightHash={returnHighlightHash}
                      onMenu={openCommitMenu}
                      tipDetail={(tip, commit) => {
                        const info = tips.get(tip.key);
                        if (!info) return null;
                        return (
                          <TipDetails
                            cwd={cwd}
                            tip={tip}
                            info={info}
                            commit={commit ?? rows?.find((row) => row.hash === tip.hash) ?? null}
                            author={commit?.author ?? null}
                            overlaps={info.lane ? overlaps.get(info.lane.id) : undefined}
                            collision={info.lane ? collisions[info.lane.path] : undefined}
                            actions={tipActions}
                          />
                        );
                      }}
                      commitDetail={(commit) => (
                        <CommitDetails
                          cwd={cwd}
                          commit={commit}
                          disabled={disabled}
                          mine={layout.mine.has(commit.hash!)}
                          onOpenFileDiff={onOpenCommitDiffTab}
                          onInspect={openCommitDetail}
                          onUndo={handleRevert}
                        />
                      )}
                    >
                      <MergedWorktrees
                        merged={lanes.merged}
                        projectKey={laneKey ?? cwd}
                        onOpen={openWorktree}
                        onCleanUpWorkspace={onCleanUpWorkspace}
                      />
                    </SourceTree>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {commitMenu ? (
        <CommitMenu
          x={commitMenu.x}
          y={commitMenu.y}
          row={commitMenu.row}
          onView={openCommitDetail}
          onCheckout={handleCheckout}
          onRevert={handleRevert}
          onUndoLastCommit={handleUndoLastCommit}
          onClose={() => setCommitMenu(null)}
        />
      ) : null}
      {mergeDialog}
      {newAgentOpen && workspace && cwd ? (
        <NewAgentDialog
          workspaceId={workspace.id}
          cwd={cwd}
          defaultBase={lanes.own?.changes?.base ?? null}
          onClose={() => setNewAgentOpen(false)}
        />
      ) : null}
    </div>
  );
  return <SourceAgents.Provider value={agentsHere}>{panel}</SourceAgents.Provider>;
}

function PanelMessage({ text }: { text: string }): React.ReactElement {
  return (
    <div style={{ padding: "10px 14px", color: "var(--muted)", fontSize: 11 }}>{text}</div>
  );
}

// Git could not say what this folder is (a lost SSH connection, a folder owned
// by someone else): never offer to initialize a repository over it.
function ReadFailed({ text, busy, onRetry }: { text: string; busy: boolean; onRetry: () => void }): React.ReactElement {
  return (
    <div role="alert" style={{ padding: "16px 14px", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-dim)" }}>Could not read this folder with Git</div>
      <div style={{ fontSize: 11, lineHeight: 1.5, color: "var(--muted)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</div>
      <button type="button" className="tree-do" disabled={busy} onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

// The folder is not a git repository — offer to initialize one.
function NonRepoState({
  busy,
  onInit,
  repoCount,
}: {
  busy: boolean;
  onInit: () => void;
  repoCount: number;
}): React.ReactElement {
  const [hover, setHover] = useState(false);
  return (
    <div style={{ padding: "16px 14px", display: "flex", flexDirection: "column", gap: 6 }}>
      <div className="spark-eyebrow">Source control</div>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-dim)" }}>
        Not a Git repository
      </div>
      <div style={{ fontSize: 11, color: "var(--muted)", marginBottom: 6, lineHeight: 1.5 }}>
        {repoCount > 0
          ? `This folder holds ${repoCount === 1 ? "a repository" : `${repoCount} repositories`}. Pick one above to show it.`
          : "This workspace is not version controlled yet."}
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={onInit}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          appearance: "none",
          display: "inline-flex",
          alignItems: "center",
          gap: 7,
          alignSelf: "flex-start",
          padding: "7px 12px",
          borderRadius: 7,
          cursor: "default",
          fontFamily: "var(--font-sans)",
          fontSize: 11,
          fontWeight: 700,
          border: hover && !busy ? "1px solid var(--accent-edge)" : "1px solid var(--rule-strong)",
          background: hover && !busy ? "var(--accent-soft)" : "transparent",
          boxShadow: hover && !busy ? "var(--lift-hi)" : "none",
          color: busy ? "var(--muted-2)" : "var(--ink-dim)",
          opacity: busy ? 0.6 : 1,
          transition:
            "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
        }}
      >
        <InitRepoIcon />
        Initialize Repository
      </button>
    </div>
  );
}

// Dismissible inline strip for a git error (a failed op, or a status read).
function ErrorStrip({
  text,
  onDismiss,
}: {
  text: string;
  onDismiss: () => void;
}): React.ReactElement {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        margin: "8px 8px 0",
        padding: "7px 9px",
        borderRadius: 7,
        border: "1px solid color-mix(in oklch, var(--danger) 42%, var(--rule-soft))",
        background: "var(--danger-soft)",
      }}
    >
      <span
        style={{
          flex: 1,
          minWidth: 0,
          fontFamily: "var(--font-mono)",
          fontSize: 10.5,
          lineHeight: 1.5,
          color: "color-mix(in oklch, var(--danger) 80%, var(--ink))",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: 96,
          overflow: "auto",
        }}
      >
        {text}
      </span>
      <button
        type="button"
        title="Dismiss"
        onClick={onDismiss}
        style={{
          appearance: "none",
          flex: "0 0 auto",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 18,
          height: 18,
          borderRadius: 5,
          border: "none",
          background: "transparent",
          color: "var(--danger)",
          cursor: "default",
          fontSize: 12,
          lineHeight: 1,
          padding: 0,
          transition: "background var(--motion-fast) var(--ease-out)",
        }}
      >
        ✕
      </button>
    </div>
  );
}
