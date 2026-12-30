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
  GitStatus,
  Workspace,
} from "@shared/types";
import type { GitHubWorkQueueItem } from "@shared/github";
import type { WorktreeRailCleanupResult, WorktreeRailExternal } from "@shared/worktree-cleanup";
import type { RailCleanUpAnswer } from "../rail/RailCleanUp";
import SectionHeader, { type SectionHeaderDragProps } from "../../panels/SectionHeader";
import ChangeList from "./ChangeList";
import ChangeSection from "./ChangeSection";
import UntrackedNotListed from "./UntrackedNotListed";
import BranchMenu from "./BranchMenu";
import CommitComposer, { GitSyncButtons, GitSyncNote } from "./CommitComposer";
import CommitDetail from "./CommitDetail";
import CommitHistory from "./CommitHistory";
import DiscardRecovery from "./DiscardRecovery";
import GitHubSection, { type GitHubSnapshot } from "./GitHubSection";
import StashSection from "./StashSection";
import SourceControlTabs, { tabPanelProps, type SourceControlTab } from "./SourceControlTabs";
import SourceLanesList from "./lanes/SourceLanesList";
import SourceRepoLine from "./SourceRepoLine";
import type { SourceRepo } from "../../git/useSourceRepo";
import { useSourceLanes, type SourceLanesContext } from "./lanes/useSourceLanes";
import { CommitHookFix, ConflictFixBanner } from "./fix/GitPanelFixes";
import { setRailFold } from "../rail/railFolds";
import { laneOverlaps, overlapLabel } from "./lanes/overlaps";
import { useLaneCollisions } from "./lanes/LaneCollisions";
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
import {
  CommitIcon,
  IconButton,
  InitRepoIcon,
  MinusGlyph,
  PlusGlyph,
  RefreshIcon,
  Spinner,
  UndoIcon,
} from "./git-ui";

// How long the scroll restore keeps re-applying itself while the list above
// History finishes loading. Long enough for a local git read, short enough that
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

// Changes always acts on the selected checkout. Agents compares its work
// with the rest of the project. GitHub shares one read across both views.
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
  const shared = lanes.own ? overlaps.get(lanes.own.id) : undefined;
  const collision = lanes.own ? collisions[lanes.own.path] : undefined;
  const laneActions = useMemo(
    () => ({
      onOpenWorkspace: onActivateWorkspace,
      onOpenExternalWorktree,
      onCleanUpWorkspace,
      externalWorktrees,
      onChanged: notifyChanged,
      ...(workspace && !workspace.remote ? { newAgent: { workspaceId: workspace.id, cwd: cwd ?? workspace.cwd } } : {}),
    }),
    [onActivateWorkspace, onOpenExternalWorktree, onCleanUpWorkspace, externalWorktrees, notifyChanged, workspace, cwd],
  );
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
  const [tab, setTab] = useState<SourceControlTab>(() => (cwd ? readView(cwd) : "changes"));
  const [github, setGitHub] = useState<GitHubSnapshot | null>(null);
  const [reviewStaged, setReviewStaged] = useState(false);
  const [stashCount, setStashCount] = useState(0);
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
  // The Changes scroller's position while another tab is showing: a hidden
  // element drops its scrollTop, so it is read before the switch.
  const changesScrollRef = useRef<number | null>(null);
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
        : tab === "changes"
          ? (bodyRef.current?.scrollTop ?? null)
          : changesScrollRef.current;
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
    setReviewStaged(false);
    const kept = cwd ? recallRepo(cwd) : {};
    const sectionsKept = kept.sections ?? OPEN_SECTIONS;
    setSections((current) =>
      current.staged === sectionsKept.staged &&
      current.changes === sectionsKept.changes &&
      current.history === sectionsKept.history
        ? current
        : sectionsKept,
    );
    const view = cwd ? readView(cwd) : "changes";
    setTab(view);
    // A repository seen for the first time starts at the top. The panel's
    // first one has nothing to undo.
    const scroll = kept.scrollTop ?? (left ? 0 : null);
    savedScrollRef.current = view === "changes" ? scroll : null;
    repoRestoreRef.current = view === "changes" && scroll !== null;
    changesScrollRef.current = view === "changes" ? null : scroll;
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

  const changeTab = useCallback(
    (next: SourceControlTab) => {
      if (tab === "changes" && next !== "changes") changesScrollRef.current = bodyRef.current?.scrollTop ?? null;
      setTab(next);
      if (cwd) writeView(cwd, next);
    },
    [tab, cwd],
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
    if (tab !== "changes") return;
    const saved = changesScrollRef.current;
    changesScrollRef.current = null;
    if (saved !== null && bodyRef.current) bodyRef.current.scrollTop = saved;
  }, [tab]);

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
  // One pass is not enough. The sections above History (branch, GitHub, stash)
  // finish loading on their own schedule, so at the moment of the restore the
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
    if (detailHash !== null || tab !== "changes") return;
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
    };
    const byPerson = (): void => {
      repoRestoreUntilRef.current = 0;
      finish();
    };

    if ((apply() && !untilDeadline) || !list) return;
    const settleMs = untilDeadline ? REPO_RESTORE_SETTLE_MS : RESTORE_SETTLE_MS;
    if (untilDeadline) repoRestoreUntilRef.current = performance.now() + settleMs;
    // The scroll container's own box never changes, so the content wrapper is
    // what has to be watched for the sections above History settling.
    observer = new ResizeObserver(() => {
      if (apply() && !untilDeadline) finish();
    });
    observer.observe(list);
    timer = window.setTimeout(finish, settleMs);
    body.addEventListener("wheel", byPerson, { passive: true });
    body.addEventListener("pointerdown", byPerson);
    return finish;
  }, [detailHash, returnHighlightHash, cwd, tab]);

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
  // Tabs only make sense over a repository; a folder that is not one keeps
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
  useEffect(() => {
    if (!stagedCount) setReviewStaged(false);
  }, [stagedCount]);
  const summary = github && github.cwd === cwd && github.branch === status?.branch ? github.status : null;
  const pr = summary?.kind === "ready" ? summary.pullRequest : null;
  const checks = pr?.state === "OPEN" ? pr.checks : null;
  const warning = collision || (shared?.length ? overlapLabel(shared) : "");
  const commitBox =
    cwd && status?.isRepo ? (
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
    ) : null;

  return (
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
        actions={
          <>
            <IconButton
              title="Refresh"
              onClick={handleRefresh}
              disabled={disabled}
              size={22}
            >
              <RefreshIcon />
            </IconButton>
          </>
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
          <SourceControlTabs
            tab={tab}
            counts={{ changes: changeCount, agents: lanes.others.length, github: checks?.failed }}
            onChange={changeTab}
          />
          {/* A conflict or a failed git action shows on every tab, under the
              strip: a stash pop that conflicts happens on Stashes. */}
          {notices}
          <div className="scm-tabpanel" {...tabPanelProps(["agents"], tab)}>
            <SourceLanesList
              key={laneKey}
              lanes={lanes}
              projectKey={laneKey ?? cwd}
              actions={{
                ...laneActions,
                onReviewCopy: (file) => {
                  setReviewStaged(false);
                  changeTab("changes");
                  openDiff(file);
                },
              }}
              collisions={collisions}
              overlaps={overlaps}
              onShowChanges={() => changeTab("changes")}
            />
          </div>
          {/* Issues and Pull request share one GitHub block, so GitHub is read
              once for both. Like Stashes it stays mounted behind its tab, so
              the tab counts are known before a tab is opened. */}
          <div className="scm-tabpanel" {...tabPanelProps(["issues", "pull-request"], tab)}>
            <GitHubSection
              cwd={cwd}
              gitStatus={status}
              view={tab === "pull-request" ? "pull-request" : "issues"}
              onView={changeTab}
              onSnapshot={setGitHub}
              onShowChanges={() => changeTab("changes")}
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
              onRefresh={() => setGitHubRefreshNonce((value) => value + 1)}
              onPublished={() => {
                setGitHubRefreshNonce((value) => value + 1);
                notifyChanged();
              }}
            />
          </div>
          <div className="scm-tabpanel" {...tabPanelProps(["stashes"], tab)}>
            <div className="scm-tools">
              <button type="button" onClick={() => changeTab("changes")}>‹ Back to changes</button>
            </div>
            <StashSection
              cwd={cwd}
              onChanged={handleGitChanged}
              refreshKey={gitVersion}
              disabled={disabled}
              hasChanges={changeCount > 0}
              alwaysShow
              onCount={setStashCount}
            />
          </div>
        </>
      ) : null}

      {!collapsed && (
        <div
          ref={bodyRef}
          {...(showTabs ? tabPanelProps(["changes"], tab) : {})}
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
              {/* The list is hidden, never unmounted, while a commit is open.
                  Unmounting it would tear down the GitHub block and the work
                  queue on every inspection, so each trip back would re-run
                  `gh` and flash the spinner — the same reason the GitHub
                  section hides its own queue rather than dropping it. */}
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
                    <div className="scm-own-commit">
                      <BranchMenu
                        key={cwd}
                        fallbackBranch={status.branch}
                        cwd={cwd}
                        onChanged={handleGitChanged}
                        refreshKey={gitVersion}
                        disabled={disabled}
                        note={
                          <GitSyncNote
                            upstream={status.upstream}
                            ahead={status.ahead}
                            behind={status.behind}
                            detached={status.detached}
                          />
                        }
                        trailing={
                          <GitSyncButtons
                            busy={busy}
                            upstream={status.upstream}
                            ahead={status.ahead}
                            behind={status.behind}
                            onPush={handlePush}
                            onPull={handlePull}
                            onFetch={handleFetch}
                          />
                        }
                      />

                      <button type="button" className="scm-pr" title={pr?.title} onClick={() => changeTab("pull-request")}>
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden>
                          <circle cx="3" cy="3" r="1.75" /><circle cx="3" cy="13" r="1.75" />
                          <circle cx="13" cy="13" r="1.75" /><path d="M3 5v6M13 11V6q0-3-3-3H8m2-2L8 3l2 2" />
                        </svg>
                        {pr ? (
                          <>
                            <span>{pr.isDraft ? "Draft " : ""}#{pr.number}</span>
                            <span className="scm-truncate">into {pr.baseBranch}</span>
                            <span data-check={checks?.failed ? "failed" : checks?.pending ? "pending" : checks?.successful ? "passed" : ""}>
                              {!checks ? pr.state.toLowerCase() : checks.failed ? `${checks.failed} failed` :
                                checks.pending ? `${checks.pending} pending` : checks.successful ? "Checks passed" : "No checks"}
                            </span>
                          </>
                        ) : !summary ? "Checking GitHub…" : summary.kind === "ready" ? "No pull request" :
                          summary.kind === "not-repository" ? "Not on GitHub" : "GitHub unavailable"}
                        <span aria-hidden>›</span>
                      </button>
                      {warning && (
                        <button
                          type="button"
                          className="scm-pr scm-overlap"
                          onClick={() => {
                            if (shared?.length) setRailFold(`lane:${shared[0].other.id}`, true);
                            changeTab("agents");
                          }}
                        >
                          {warning} ›
                        </button>
                      )}
                      {commitBox}
                    </div>
                    <div className="scm-tools">
                      <button type="button" onClick={() => changeTab("stashes")}>
                        Stashes{stashCount ? ` · ${stashCount}` : ""}
                      </button>
                      {stagedCount > 0 && (
                        <button
                          type="button"
                          className="scm-review-staged"
                          aria-pressed={reviewStaged}
                          onClick={() => {
                            if (!reviewStaged) {
                              if (sections.staged) toggleSection("staged");
                              openDiff(staged[0]);
                            }
                            setReviewStaged(!reviewStaged);
                          }}
                        >
                          {reviewStaged ? "All changes" : "Review staged"} · {stagedCount}
                        </button>
                      )}
                    </div>
                    {[false, true].map((indexed) => {
                      const count = indexed ? stagedCount : unstagedCount;
                      const key = indexed ? "staged" : "changes";
                      if (!count || (!indexed && reviewStaged && stagedCount > 0)) return null;
                      return (
                        <ChangeSection
                          key={key}
                          title={indexed ? "Staged" : "Unstaged"}
                          count={count}
                          collapsed={sections[key]}
                          onToggle={() => toggleSection(key)}
                          disabled={disabled}
                          actions={indexed ? [
                            { key: "unstage-all", title: "Unstage all changes", icon: <MinusGlyph />, onClick: unstageAll },
                          ] : [
                            {
                              key: "discard-all",
                              title: notListed ? "Discard the listed changes" : "Discard all changes",
                              icon: <UndoIcon />,
                              onClick: discardAll,
                              danger: true,
                            },
                            { key: "stage-all", title: "Stage all changes", icon: <PlusGlyph />, onClick: stageAll },
                          ]}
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

                    {changeCount === 0 && <CleanState />}

                    {!prefix && workspaces.some((w) => !w.remote && w.cwd === cwd) && (
                      <DiscardRecovery key={cwd} cwd={cwd} disabled={disabled} runAction={runAction} />
                    )}

                    <CommitHistory
                      cwd={cwd}
                      rows={log?.rows ?? []}
                      loading={loading && !log}
                      collapsed={sections.history}
                      onToggle={() => toggleSection("history")}
                      disabled={disabled}
                      onCheckout={handleCheckout}
                      onRevert={handleRevert}
                      onUndoLastCommit={handleUndoLastCommit}
                      onOpenCommit={openCommitDetail}
                      onOpenFileDiff={onOpenCommitDiffTab}
                      onFetch={handleFetch}
                      onRefresh={handleRefresh}
                      highlightHash={returnHighlightHash}
                    />
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PanelMessage({ text }: { text: string }): React.ReactElement {
  return (
    <div style={{ padding: "10px 14px", color: "var(--muted)", fontSize: 11 }}>{text}</div>
  );
}

// Working tree clean — a calm confirmation, not an error.
function CleanState(): React.ReactElement {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "14px 14px",
        color: "var(--muted)",
        fontSize: 11,
      }}
    >
      <span style={{ color: "var(--ok)", display: "inline-flex" }}>
        <CommitIcon />
      </span>
      No changes, working tree clean.
    </div>
  );
}

// Git could not say what this folder is (a lost SSH connection, a folder owned
// by someone else): never offer to initialize a repository over it.
function ReadFailed({ text, busy, onRetry }: { text: string; busy: boolean; onRetry: () => void }): React.ReactElement {
  return (
    <div role="alert" style={{ padding: "16px 14px", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-dim)" }}>Could not read this folder with Git</div>
      <div style={{ fontSize: 11, lineHeight: 1.5, color: "var(--muted)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{text}</div>
      <button type="button" className="lane-action" disabled={busy} onClick={onRetry}>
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
