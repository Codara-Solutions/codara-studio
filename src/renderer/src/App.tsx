import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { OnboardingProgress, StudioTourFeature } from "@shared/onboarding";
import type {
  AppSettings,
  AppState,
  BoardCard,
  ChatBackendKind,
  FsEntry,
  GitFileChange,
  GitStatus,
  InAppNotificationKind,
  NavigationTarget,
  PtyExitInfo,
  ResolvedRunQuestion,
  RunState,
  RuntimeState,
  ShellInfo,
  SparkEvent,
  TerminalAgentTarget,
  TerminalAgentForegroundState,
  TerminalAgentStatePayload,
  WorkerSessionRuntime,
  WorkerSessionSummary,
  Workspace,
  WorkspaceGroup,
  MarkupOpenMode,
} from "@shared/types";
import {
  DEFAULT_TOAST_DURATION_MS,
  DEFAULT_WORKSPACE_SWITCH_HUD_MS,
  TERMINAL_SCROLLBACK_LINE_LIMIT_DEFAULT,
  runtimeStateIsBusy,
} from "@shared/types";
import type { WorktreeRailCleanupRequest, WorktreeRailCleanupResult, WorktreeRailExternal } from "@shared/worktree-cleanup";
import { autoCleanSummary } from "@shared/worktree-cleanup";
import type {
  GitHubIssueSummary,
  GitHubWorkQueueItem,
} from "@shared/github";
import { makeId } from "@shared/ids";
import { clearSeenAttention, railTerminalAttention } from "@shared/agent-status";
import {
  applyWorkspaceGroupShades,
  ensureWorkspaceGroupColors,
  normalizeWorkspaceColor,
  pickWorkspaceColor,
} from "@shared/workspace-colors";
import WindowChrome from "./components/WindowChrome";
import { requestAutomationFocus, requestWorkflowRunFocus } from "./components/automations/focus-request";
import { requestDraftPrefill } from "./components/chat/composer/pending-prefill";
import WorkspaceRail from "./components/WorkspaceRail";
import { publishAgentBoardSources } from "./components/agent-board/agentBoardSources";
import { isAgentPinHeld, openPinnedAgent } from "./components/agent-board/agentPins";
import { agentSessionNamesByPane } from "./components/agent-board/agentSessionNames";
import { BackgroundAgentNotice } from "./components/workspace-status/BackgroundAgentNotice";
import {
  onSessionSearchRequest,
  publishSessionSearchHost,
  offerWorkerSessions,
  type SessionSearchRequest,
  type WorkerSessionsOffer,
} from "./components/session-search/sessionSearchStore";
import { runShownInTab } from "./components/session-search/cora-runs";
import { isSafeSessionId, normalizeSessionSearchPreferences, type SessionSearchHit } from "@shared/session-search";
import StatusBar from "./components/StatusBar";
import ToastHost from "./components/Toast";
import WorkspaceSwitchHud from "./components/WorkspaceSwitchHud";
import WorktreeCleanupHost from "./components/worktree-cleanup/WorktreeCleanupHost";
import { openWorktreeCleanup } from "./components/worktree-cleanup/open-worktree-cleanup";
import type { RailCleanUpAnswer } from "./components/rail/RailCleanUp";
import {
  moveWorkspaceWithFamily,
  placeNewRailEntries,
  reorderRailEntry,
  repairRailFamilies,
} from "./components/rail/railFamilyMoves";
import { playNotificationSound } from "./components/notification-sounds";
import TabBar, { TAB_GROUP_MENU_EVENT, type PickerHints, type TabGroupActions } from "./tabs/TabBar";
import { boardBackend } from "./components/board/board-backend";
import { peekChatComposerChipConfig } from "./components/chat/composerChipCache";
import { sendToComposer } from "./components/chat/composerReady";
import { LazyPartBoundary, lazyPart, preloadWhenIdle, useLatch } from "./lazyParts";
import InnerTabStrip from "./tabs/InnerTabStrip";
import TerminalStack from "./tabs/TerminalStack";
import { buildDockIndex, isDockLeaf } from "./tabs/dock";
import SplitDropOverlay from "./tabs/SplitDropOverlay";
import {
  clearPreviewControl,
  findPreviewTabByWebContentsId,
  inheritPreviewTabOwner,
  isAgentOwnedPreviewTab,
  setActivePreviewTab,
  setClosePreviewTabFn,
  setLocatePaneWorkspaceFn,
  setOpenPreviewTabFn,
} from "./components/Preview/registry";
import { browserFullScreen } from "./components/Preview/fullScreen";
import { setBrowserWorkspaceNames } from "./components/Preview/tabs-memory/browserTabs";
import {
  setCloseAgentTerminalFn,
  setCreateAgentTerminalFn,
  setListDeliverablePanesFn,
  setListShareableStudioTerminalsFn,
  setWorkspaceAgentCounts,
  type ShareableStudioTerminal,
} from "./components/Terminal/terminalRegistry";
import { setPaneOverlayHostLocator } from "./components/Terminal/paneOverlays";
import { setTabFilesProbe, setWorkspaceHeldProbe } from "./components/Terminal/terminalRpc";
import { pathIsInside, tabFilePaths } from "./tabs/tabsShowingPath";
import { deliverablePanes } from "./routing/agent-destinations";
import { forgetTerminalSessionMemory } from "./components/Terminal/useTerminalSession";
import {
  alternateScreenPanesRevision,
  isTerminalPaneInAlternateScreen,
  subscribeAlternateScreenPanes,
} from "./components/Terminal/terminalScreenModes";
import { mergeSessionStart } from "./components/Terminal/resume-policy";
import { copyTerminalContext } from "./components/Terminal/terminalActions";
import { useSharedGitStatus } from "./git/useSharedGitStatus";
import { useSourceRepo } from "./git/useSourceRepo";
import { useWorkspaceBranches } from "./git/useWorkspaceBranches";
import { useWorktreeRailStates } from "./git/useWorktreeRailStates";
import RemoteAuthPrompt from "./components/remote/RemoteAuthPrompt";
import ChromePairingPrompt from "./components/chrome/ChromePairingPrompt";
import FirefoxReloadNotice from "./components/chrome/FirefoxReload";
import CrossWorkspacePrompt from "./components/cross-workspace/CrossWorkspacePrompt";
import TabActionPrompt from "./components/tab-actions/TabActionPrompt";
import HostKeyPrompt from "./components/remote/HostKeyPrompt";
import { isRemotePath, makeRemotePath, type RemoteHostConfig } from "@shared/remote";
import {
  useTabs,
  isDraftChatTabId,
  mergedTabsSnapshot,
  persistedLayoutTabs,
  persistedTerminalPaneIds,
  restoredChatRunIds,
  sameWorkerMeta,
  savedLayoutHoldsWork,
  savedLayoutFilePaths,
  savedLayoutTabs,
} from "./tabs/useTabs";
import { selectTerminalWorkspaceLayers } from "./tabs/terminalWorkspaceLayers";
import { useAgentHibernation } from "./lib/useAgentHibernation";
import { sleepingPaneIds } from "./lib/agentHibernation";
import { railTabCount, type RailTabCount } from "./tabs/railTabCount";
import { closeOthersTargets } from "./tabs/closeConfirm";
import { CloseAgentConfirmHost, confirmUserClose, setCloseConfirmWorkingPanes } from "./tabs/CloseAgentConfirm";
import type { TerminalLeafHibernation } from "./tabs/types";
import { fillSleepMark } from "@shared/agent-hibernation";
import { useChatSurfaces } from "./tabs/chatSurfaces";
import {
  createNavigateTo,
  useNotifyFocusRouting,
  type AutomationTarget,
  type NotifyTargetStatus,
} from "./notifications/routing";
import { openNotificationCenter } from "./notifications/RelayApproval";
import { targetWorkspaceId as notifyTargetWorkspaceId } from "@shared/notify-center";
import { emitLocalToast } from "./notifications/local-toast";
import { useGpuDrawingNotice } from "./notifications/gpu-drawing-notice";
import { startNewWorktreeSetup } from "./components/worktree-setup/start";
import {
  AGENT_WORKTREE_TOAST_GAP_MS,
  agentWorktreeToast,
} from "./notifications/agent-worktree-toast";
import { resolveAgentChordTarget } from "./tabs/agentChordTarget";
import {
  agentTerminalAnchor,
  locateCallerPane,
  locateTerminalPane,
  type WorkspaceTabs,
} from "./tabs/agentTerminalPlacement";
import { setTabGroupBridge } from "./tabs/tabGroupBridge";
import { flashTabStripItems, OPEN_TAB_LINK_EVENT, setTabLinkBridge } from "./tabs/tabLinkBridge";
import { setEditorOpenBridge, type EditorOpenRequest } from "./tabs/editorOpenBridge";
import { resolveTabLink, type SplitDirection, type TabLinkMember, type WorkspaceTabsSnapshot } from "./tabs/tabLinks";
import { collectLeaves } from "./tabs/paneTree";
import { parseTabLink, type TabLinkRef } from "@shared/tab-links";
import type { ActiveNotificationView } from "./notifications/viewed";
import { useViewedAutomation } from "./notifications/viewed-automation";
import type { TerminalPaneDragPayload } from "./tabs/terminalDrag";
import type {
  PaneNode,
  PreviewTabView,
  RunsTab,
  Tab,
  TabId,
  TerminalAgentSession,
  TerminalLeaf,
  TerminalLeafWorker,
  TerminalTab,
} from "./tabs/types";
import { isRunOwnedTab } from "./tabs/types";
import {
  applyTerminalAgentState,
  createManualAgentLaunchWorker,
  isListedStudioTerminal,
  terminalAgentCensus,
  workerForRunningAgent,
} from "./tabs/terminalAgentState";
import {
  resolveEffectiveActiveId,
  resolveTopStripActiveId,
  runOwnedTabRunId,
} from "./tabs/workbenchRouting";
import type { CoraView } from "./components/chat/cora-view";
import { basename } from "./path-utils";
import { useGlobalShortcuts, type ShortcutHandlers } from "./shortcuts/useGlobalShortcuts";
import { buildBindingTable, digitFromEvent, terminalKeepsChord, type BindingTable } from "./shortcuts/bindings";
import { BindingTableProvider } from "./shortcuts/BindingTableContext";
import TooltipHost from "./components/tooltip/Tooltip";
import { chordToHint } from "./shortcuts/chord";
import type { CommandId } from "./shortcuts/commands";
import { isRecording } from "./shortcuts/recording";
import { IS_MAC } from "./shortcuts/platform";
import { usePreferences } from "./preferences/usePreferences";
import {
  ANTIGRAVITY_CONTINUE_SESSION_ID,
  ANTIGRAVITY_LAUNCH_COMMAND,
  CLAUDE_LAUNCH_COMMAND,
  CODEX_LAUNCH_COMMAND,
  GROK_LAUNCH_COMMAND,
  PI_LAUNCH_COMMAND,
  type AgentSessionResumeRequest,
  runtimeFromAgentSessionLaunchCommand,
} from "./workers/launch-commands";
import {
  findOpenSessionPane,
  hasWorkspaceFolder,
  sessionForkLaunch,
  sessionResumeLaunch,
  workspaceForSessionFolder,
} from "./workers/session-resume";
import { continueShellRefusal, sessionContinueLaunch } from "./workers/session-continue";
import type { SessionHandoffTarget } from "@shared/session-handoff";
import { publishAntigravityLayouts } from "./workers/antigravity-panes";
import { agentBrandColor, agentBrandRuntime } from "./lib/agent-brand";
import { applyWorkspaceAccent } from "./lib/workspace-accent";
import { useTheme } from "./theme/theme-context";
import { usePanelLayout, type PanelSectionKey, type PanelSide } from "./panels/usePanelLayout";
import ResizeHandle from "./panels/ResizeHandle";
import { SelectionRoutingProvider } from "./routing/SelectionRoutingContext";
import { useSelectionRoutingApi } from "./routing/useSelectionRoutingApi";
import { setFixAgentHost } from "./components/git/fix/agent-launcher";
import { useQuickCommandsApi } from "./quick-commands/useQuickCommandsApi";
import { QuickCommandsProvider } from "./quick-commands/QuickCommandsContext";
import QuickCommandsHost from "./quick-commands/QuickCommandsHost";
import { requestQuickCommands } from "./quick-commands/events";
import { useGlobalRuns } from "./lib/useGlobalRuns";
import { onSettingsChanged, publishSettings } from "./lib/useOpenAiFastMode";
import { isRunningStatus } from "./lib/run-status";
import { isSettingsTab } from "./lib/settings-sections";
import { leavesRunListUnchanged } from "@shared/live-events";
import type { SettingsTab } from "./components/SettingsDialog";
import { isAppTearingDown, markAppTearingDown } from "./lib/app-lifecycle";
import { requestEditorReveal } from "./components/editor-cm/reveal";
import { workspaceRailSequence, worktreeSourceWorkspace } from "./components/jump/rail-order";
import { useWorkspaceJump } from "./components/jump/useWorkspaceJump";
import { nextTerminalStop, type TerminalSwitchScope } from "./components/jump/terminal-switch";
import type { JumpSources } from "./components/jump/jump-model";
import { requestShareOffer, setShareWorkspaceRoots } from "./components/share/offer-store";
import { routeZoom } from "./components/zoom/zoom-router";
import {
  buildAwayDigest,
  captureAwayDigestBaseline,
  describeRunStatus,
  findOpenQuestion,
  pruneAwayDigest,
  statusToneColor,
  workspaceRailTone,
  type AwayDigest,
  type AwayDigestBaseline,
  type ChatStatusTone,
} from "./components/chat/timeline";

function workerTabBrandColor(
  runtime: string | null | undefined,
  launchCommand?: string,
): string | undefined {
  const brand = agentBrandRuntime(runtime);
  if (brand) return agentBrandColor(brand);
  // Pi has no session runtime of its own here; its launch command names it.
  return launchCommand === PI_LAUNCH_COMMAND ? agentBrandColor("pi") : undefined;
}

// Closed dialogs and pickers stay out of the startup runtime. Their chunks are
// local files and begin loading as soon as the corresponding user intent is
// handled, so normal sessions do not retain UI code they never opened.
const loadSettingsDialog = () => import("./components/SettingsDialog");
const loadAgentCapabilitiesDialog = () => import("./components/AgentCapabilitiesDialog");
const SettingsDialog = lazy(loadSettingsDialog);
const OnboardingDialog = lazy(() => import("./components/onboarding/OnboardingDialog"));
const FeatureTipsHost = lazy(() => import("./components/feature-tips/FeatureTipsHost"));
const FeedbackHost = lazy(() => import("./components/feedback/FeedbackHost"));
const SessionSearchIntroHost = lazy(() => import("./components/session-search/SessionSearchIntroHost"));
const SessionInspector = lazy(() => import("./components/SessionInspector"));
const AgentCapabilitiesDialog = lazy(loadAgentCapabilitiesDialog);
const RunSwitcher = lazy(() => import("./components/RunSwitcher"));
const JumpPalette = lazy(() => import("./components/jump/JumpPalette"));
const SessionPicker = lazy(() => import("./components/session-search/SessionPicker"));
const CreateCopyDialog = lazy(() => import("./components/CreateCopyDialog"));
const WorktreeSetupTray = lazy(() => import("./components/worktree-setup/WorktreeSetupTray"));
const CopyBranchDeleteDialog = lazy(() =>
  import("./components/CopyBranchDialogs").then((module) => ({
    default: module.CopyBranchDeleteDialog,
  })),
);
const ShortcutsDialog = lazy(() => import("./shortcuts/ShortcutsDialog"));
// Loaded on first use, behind LazyPartBoundary. The chat and the two search
// panels are also preloaded once the window is idle after its first paint.
const SearchPanelPart = lazyPart("Find in files", () => import("./components/Search/SearchPanel"));
const SearchPanel = SearchPanelPart.Component;
const FileSearchPanelPart = lazyPart("Quick open", () => import("./components/Search/FileSearchPanel"));
const FileSearchPanel = FileSearchPanelPart.Component;
const SshManagerDialog = lazyPart("SSH hosts", () => import("./components/remote/SshManagerDialog")).Component;
const ChatStackPart = lazyPart("Chat", () => import("./tabs/ChatStack"));
const ChatStack = ChatStackPart.Component;
const DiffStack = lazyPart("Diff", () => import("./tabs/DiffStack")).Component;
const PreviewStack = lazyPart("Preview", () => import("./tabs/PreviewStack")).Component;
const EditorStack = lazy(() => import("./tabs/EditorStack"));
const RunsStack = lazy(() => import("./tabs/RunsStack"));
const AutomationsStack = lazy(() => import("./tabs/AutomationsStack"));
const UsageStack = lazy(() => import("./tabs/UsageStack"));
const WhiteboardStack = lazy(() => import("./tabs/WhiteboardStack"));

// React StrictMode intentionally remounts effects in development. The ready
// handshake is document-scoped, so send it once per evaluated renderer module
// rather than logging/disarming the same boot twice.
let rendererReadySignaled = false;

// Stable brand label for every chat tab in the top strip. The first-message-
// derived run.title is kept on the RunState for the chat panel header and the
// history popover; only the workspace tab strip is forced to this constant so
// short prompts ("hello") don't surface as truncated "He..." labels.
const CHAT_TAB_LABEL = "Cora";
const NO_TABS: readonly Tab[] = [];
const NO_DETECTED_AGENTS: Readonly<Record<string, true>> = {};

// The label is the same for every chat, so hovering is how parallel chats are
// told apart: the run's title and what it is doing.
function chatTabTooltip(run: RunState): string {
  const title = run.title?.trim() || CHAT_TAB_LABEL;
  return `${title} · ${describeRunStatus(run).label}`;
}
const EXACT_GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

const DEFAULT_SETTINGS: AppSettings = {
  defaultShellId: null,
  openAiFastMode: false,
  terminalScrollbackLineLimit: TERMINAL_SCROLLBACK_LINE_LIMIT_DEFAULT,
  openRouterApiKey: "",
  openRouterModel: "google/gemini-flash-latest",
  openRouterCoraModels: [],
  openRouterVerifiedKeyHash: "",
  commitMessageModel: "auto",
  coraWorkerModels: ["claude-opus-5", "claude-fable-5", "gpt-5.6-sol", "grok-4.6"],
  agentMcpSyncEnabled: true,
  agentSkillSyncEnabled: true,
  agentDisabledMcpIds: [],
  agentDisabledSkillIds: [],
  agentMcpCoraManagerIds: [],
  agentMcpPiWorkerIds: [],
  studioToolsInOtherApps: false,
  autopilotSandbox: false,
};

function resolveDefaultShell(
  shells: ShellInfo[],
  settings: AppSettings,
  detectedDefault: ShellInfo | null,
): ShellInfo | null {
  return shells.find((shell) => shell.id === settings.defaultShellId) ?? detectedDefault ?? shells[0] ?? null;
}

function entryFromPath(path: string): FsEntry {
  const segments = path.split(/[\\/]/);
  const name = segments[segments.length - 1] || path;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined;
  return { name, path, isDir: false, ext };
}

// Every file: URL (and other opaque ones) has the origin "null", which says
// nothing about two pages being the same site.
function sameOrigin(a: string, b: string): boolean {
  try {
    const origin = new URL(a).origin;
    return origin !== "null" && origin === new URL(b).origin;
  } catch {
    return a === b;
  }
}

// Resolve a single inline keybind hint string for a command id from the
// effective binding table. Uses the first/primary chord; returns undefined
// when the command is unbound (the picker then renders no hint at all).
function hintForCommand(table: BindingTable, id: CommandId): string | undefined {
  const binding = table.find((b) => b.command.id === id);
  const chord = binding?.chords[0];
  return chord ? chordToHint(chord) : undefined;
}

function isBrowserUrl(url: string): boolean {
  return /^(https?:|file:)/i.test(url);
}

// Every real Cora chat owns stable run surfaces from its first snapshot. Runs
// and Whiteboard must not pop into the navigation several seconds later just
// because planning or delegation finally produced an artifact.
// Runs the board engine started for a Cora Board card. Like loom-owned runs
// (automationId) they never auto-materialize chat tabs or cockpit rows — their
// surface is the board — except where a site deliberately resurfaces blocked
// runs ("needs you" must still reach the user).
function isBoardCardRun(run: RunState): boolean {
  return Boolean(run.boardCardId);
}

// Loom passes and workflow runs live in the Automations hub, which shows their
// workers and progress; neither is a chat, so neither gets a chat tab, a
// cockpit row or a done-unseen dot unless it is blocked on the user.
function isHubOwnedRun(run: RunState): boolean {
  return Boolean(run.automationId || run.workflow);
}

function runHasWorkbench(run: RunState): boolean {
  return Boolean(run.id);
}

function collectTerminalPaneIds(node: PaneNode, ids: Set<string>): void {
  if (node.kind === "leaf") {
    // Dock cells borrow the grid's geometry for another tab's content; their
    // id was never a PTY session.
    if (!isDockLeaf(node)) ids.add(node.paneId);
    return;
  }
  collectTerminalPaneIds(node.a, ids);
  collectTerminalPaneIds(node.b, ids);
}

function countTerminalPanes(node: PaneNode): number {
  if (node.kind === "leaf") return 1;
  return countTerminalPanes(node.a) + countTerminalPanes(node.b);
}

function disposeTerminalPanesInTabs(tabs: Tab[]): void {
  const paneIds = new Set<string>();
  for (const tab of tabs) {
    if (tab.kind === "terminal") collectTerminalPaneIds(tab.root, paneIds);
  }
  for (const paneId of paneIds) {
    void window.spark.pty.dispose(paneId).catch(() => undefined);
  }
}

function disposePersistedWorkspaceTerminalPanes(workspaceId: string): void {
  try {
    const raw = window.localStorage.getItem(`spark.tabs:${workspaceId}`);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { tabs?: Tab[] };
    if (Array.isArray(parsed.tabs)) disposeTerminalPanesInTabs(parsed.tabs);
  } catch {
    /* best-effort cleanup only */
  }
}

function findLeafByPaneId(node: PaneNode, paneId: string): TerminalLeaf | null {
  if (node.kind === "leaf") return node.paneId === paneId ? node : null;
  return findLeafByPaneId(node.a, paneId) ?? findLeafByPaneId(node.b, paneId);
}

// A shell that ended cleanly closes its pane, the way a terminal window closes.
// Anything else keeps the pane and its exit line: a non-zero status or signal
// is a failure worth reading; sanctioned, hibernated and teardown exits are
// Codara's own doing; Cora workers end through the run store; and a live agent
// pointer or agentRecoverable means the shell died under a running agent, which
// useTerminalSession may resume in place. Status 0 cannot prove the user typed `exit`: `exec true`
// closes the pane too.
function isCleanShellExit(leaf: TerminalLeaf, info?: PtyExitInfo): boolean {
  return (
    !!info &&
    !info.hibernated &&
    !info.sanctioned &&
    !isAppTearingDown() &&
    info.exitCode === 0 &&
    !info.signal &&
    !info.agentRecoverable &&
    leaf.worker?.source !== "spark" &&
    !leaf.agentSession?.active
  );
}

function findWorkerLeafByTaskId(node: PaneNode, workerTaskId: string): TerminalLeaf | null {
  // Prefer the pane hosting the task's LATEST attempt so open-from-graph lands
  // on the live retry, not a finished predecessor. attemptOrdinal is
  // best-effort metadata; `>=` keeps the later-in-tree pane on ties/absence
  // (retries historically appended to the right of the grid).
  let best: TerminalLeaf | null = null;
  forEachTerminalLeaf(node, (leaf) => {
    if (leaf.worker?.workerTaskId !== workerTaskId) return;
    if (!best || (leaf.worker.attemptOrdinal ?? 0) >= (best.worker?.attemptOrdinal ?? 0)) {
      best = leaf;
    }
  });
  return best;
}

// WorkerAttempt.command is stamped at launch: the Pi worker harness records a
// "Pi harness (...)" descriptor there instead of a CLI command line. Undefined
// before launch — the header simply omits the harness until then.
function workerHarnessFromCommand(command: string | undefined): "pi" | "cli" | undefined {
  if (!command) return undefined;
  return command.startsWith("Pi harness") ? "pi" : "cli";
}

// Value-equality proxy for the lifted runs list. Main bumps run.updatedAt on
// every committed run change, so id + updatedAt (plus the cheap renderer-
// visible scalars) identify an unchanged snapshot. Refresh paths use this to
// keep the previous state reference when a poll found nothing new — otherwise
// each 1s listRuns round-trip republishes a fresh array and re-renders the
// whole app.
function sameRunsList(a: RunState[], b: RunState[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.updatedAt !== y.updatedAt ||
      x.status !== y.status ||
      x.seen !== y.seen
    ) {
      return false;
    }
  }
  return true;
}

function forEachTerminalLeaf(node: PaneNode, fn: (leaf: TerminalLeaf) => void): void {
  if (node.kind === "leaf") {
    fn(node);
    return;
  }
  forEachTerminalLeaf(node.a, fn);
  forEachTerminalLeaf(node.b, fn);
}

function countRunningWorkerLeaves(node: PaneNode): number {
  if (node.kind === "leaf") {
    return node.worker?.state === "running" && node.worker.agentRunning !== false ? 1 : 0;
  }
  return countRunningWorkerLeaves(node.a) + countRunningWorkerLeaves(node.b);
}

function countRunningTerminalWorkers(tabs: Tab[]): number {
  return tabs.reduce(
    (count, tab) => count + (tab.kind === "terminal" ? countRunningWorkerLeaves(tab.root) : 0),
    0,
  );
}

function hasLiveAgentTerminal(tabs: Tab[]): boolean {
  for (const tab of tabs) {
    if (tab.kind !== "terminal") continue;
    let live = false;
    forEachTerminalLeaf(tab.root, (leaf) => {
      if (
        leaf.agentSession?.active === true ||
        leaf.worker?.state === "running" ||
        leaf.worker?.agentRunning === true
      ) {
        live = true;
      }
    });
    if (live) return true;
  }
  return false;
}

/** The dialog on screen that holds the keyboard, if any (hidden ones don't count). */
function visibleModalDialog(): Element | null {
  for (const el of document.querySelectorAll('[aria-modal="true"]')) {
    if (el.getClientRects().length > 0) return el;
  }
  return null;
}

/** Whether the focused terminal pane runs an agent CLI (detected, or a live worker chip). */
function focusedPaneRunsAgent(tabs: Tab[], activeTabId: string | null): boolean {
  if (resolveAgentChordTarget(tabs, activeTabId).kind !== "none") return true;
  const active = tabs.find((tab) => tab.id === activeTabId);
  if (active?.kind !== "terminal") return false;
  const worker = findLeafByPaneId(active.root, active.activePaneId)?.worker;
  return !!worker && worker.agentRunning !== false && worker.state !== "done";
}

function hasAlternateScreenTerminal(tabs: Tab[]): boolean {
  for (const tab of tabs) {
    if (tab.kind !== "terminal") continue;
    let alternate = false;
    forEachTerminalLeaf(tab.root, (leaf) => {
      if (isTerminalPaneInAlternateScreen(leaf.paneId)) alternate = true;
    });
    if (alternate) return true;
  }
  return false;
}

function normalizedWorkspaceRailOrder(
  order: readonly string[],
  workspaces: readonly Workspace[],
  groups: readonly WorkspaceGroup[],
): string[] {
  const eligible = new Set([
    ...workspaces.filter((workspace) => !workspace.groupId).map((workspace) => workspace.id),
    ...groups.map((group) => group.id),
  ]);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of order) {
    if (!eligible.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  const added = [...eligible].filter((id) => !seen.has(id));
  return [...placeNewRailEntries(result, added, workspaces)];
}

export default function App() {
  const { resolvedTheme } = useTheme();
  const [bootError, setBootError] = useState<string | null>(null);
  const [booted, setBooted] = useState(false);
  useGpuDrawingNotice(booted);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [createCopyDialogWs, setCreateCopyDialogWs] = useState<Workspace | null>(null);
  const [createCopyBusy, setCreateCopyBusy] = useState(false);
  const [createCopyError, setCreateCopyError] = useState<string | null>(null);
  const [workspaceGroups, setWorkspaceGroups] = useState<WorkspaceGroup[]>([]);
  const [workspaceRailOrder, setWorkspaceRailOrder] = useState<string[]>([]);
  const workspaceGroupsRef = useRef(workspaceGroups);
  workspaceGroupsRef.current = workspaceGroups;
  const workspaceRailOrderRef = useRef(workspaceRailOrder);
  workspaceRailOrderRef.current = workspaceRailOrder;
  const [pendingCopyDelete, setPendingCopyDelete] = useState<Workspace | null>(null);
  const [copyDeleteBusy, setCopyDeleteBusy] = useState(false);
  const [copyDeleteError, setCopyDeleteError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [compactWorkbench, setCompactWorkbench] = useState(
    () => window.matchMedia("(max-width: 1050px)").matches,
  );
  const [compactPanel, setCompactPanel] = useState<"left" | "right" | null>(null);
  // Runs for the currently active workspace, plus the user's selection. Lifted
  // here so the workbench RunsView and Codara chat tab both read from the same
  // source of truth: picking a chat updates the graph, deleting a chat removes
  // it everywhere.
  const [runs, setRuns] = useState<RunState[]>([]);
  // Identifies which workspace the async `runs` payload belongs to. During a
  // workspace switch the previous payload remains in state until listRuns
  // resolves; consumers use this owner id to retain the destination chat's
  // last snapshot instead of briefly painting an empty/new conversation.
  const [runsWorkspaceId, setRunsWorkspaceId] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  // Each workspace has its own Codara chat selection. The visible state stays
  // as a single activeRunId, but this map lets workspace switches restore the
  // previous chat instead of inheriting another workspace's draft/new-chat UI.
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const activeRunIdRef = useRef(activeRunId);
  activeRunIdRef.current = activeRunId;
  const activeRunIdsByWorkspaceRef = useRef<Record<string, string | null>>({});
  const [shells, setShells] = useState<ShellInfo[]>([]);
  const [defaultShell, setDefaultShell] = useState<ShellInfo | null>(null);
  const [detectedDefaultShell, setDetectedDefaultShell] = useState<ShellInfo | null>(null);
  // Default shell augmented with the bundled OSC 7/133/633/8888 shell
  // integration. Used as the launch profile for terminal tabs so a fresh
  // interactive pane reports cwd/prompt/open-file events to the renderer.
  const [integratedShell, setIntegratedShell] = useState<ShellInfo | null>(null);
  const [terminalShellResolved, setTerminalShellResolved] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab | undefined>(undefined);
  const [settingsInitialAnchor, setSettingsInitialAnchor] = useState<string | undefined>(undefined);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingProgress, setOnboardingProgress] = useState<OnboardingProgress>({ version: 1, step: "welcome", dismissed: false });
  const [remoteConnectOpen, setRemoteConnectOpen] = useState(false);
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
  const [capabilitiesInitialTab, setCapabilitiesInitialTab] = useState<
    "mcp" | "skills" | "profiles" | "memory" | "workers" | "policy"
  >("mcp");
  const [capabilitiesProfileId, setCapabilitiesProfileId] = useState<string | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const searchPanelMounted = useLatch(searchOpen);
  const fileSearchPanelMounted = useLatch(fileSearchOpen);
  // Pure renderer overlay — reads the active run, displays cost / events /
  // context-window / failure tabs. Toggled via the `session.openInspector`
  // shortcut (Mod+Shift+I).
  const [inspectorOpen, setInspectorOpen] = useState(false);
  // Cmd/Ctrl-K recent-run picker. It is mounted only while open so the closed
  // picker has zero rendering cost; RunSwitcher drops orphaned workspace
  // history and caps its rows.
  const [runSwitcherOpen, setRunSwitcherOpen] = useState(false);
  // Jump palette (jump.open): mounted only while open, like the run switcher.
  const [jumpPaletteOpen, setJumpPaletteOpen] = useState(false);
  // What the open picker was asked for; the chord and the + menu ask for nothing.
  const [sessionPicker, setSessionPicker] = useState<
    (Partial<SessionSearchRequest> & { offer?: WorkerSessionsOffer }) | null
  >(null);
  const openSessionPicker = useCallback(() => setSessionPicker({}), []);
  useEffect(() => onSessionSearchRequest(setSessionPicker), []);
  // Single "While you were away" digest surfaced on window focus-after-away.
  // Holds the snapshot computed at focus time; null when nothing landed or the
  // user dismissed it.
  const [awayDigest, setAwayDigest] = useState<AwayDigest | null>(null);
  const awayBaselineRef = useRef<AwayDigestBaseline>({});
  useEffect(() => {
    if (!awayDigest) return;
    const timer = window.setTimeout(() => {
      setAwayDigest(null);
    }, 3_000);
    return () => window.clearTimeout(timer);
  }, [awayDigest]);
  const [platform, setPlatform] = useState<string>("");
  const [home, setHome] = useState<string>("");
  // Side-panel layout: outer widths, internal split ratios, per-section
  // collapse. Persisted globally. Mirrored through a ref so the resize-drag
  // callbacks can read the latest widths at drag start with a stable identity.
  const panels = usePanelLayout();
  const panelsRef = useRef(panels);
  panelsRef.current = panels;
  // User preferences, hoisted to the top of App so callbacks defined before the
  // shortcuts wiring (e.g. handleDetectedUrl, ~auto-preview gating) can read the
  // latest values via the ref without re-subscribing. The shortcuts block below
  // reuses this same `preferences` object.
  const { preferences } = usePreferences();
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const [draggingPanelSection, setDraggingPanelSection] = useState<PanelSectionKey | null>(null);
  const saveTimer = useRef<number | null>(null);
  // Trailing-debounce timer for the orchestration-event → listRuns refresh.
  // A single run emits a burst of events (planning → running → many worker
  // lifecycle events → reviewing → complete); refreshing on every one would
  // fire dozens of IPC round-trips. We coalesce a burst into one refresh.
  const runRefreshTimer = useRef<number | null>(null);
  // Absolute max-wait deadline for the burst currently being coalesced. A
  // purely trailing debounce starves under a sustained event stream (events
  // closer together than the debounce window re-arm the timer forever, so it
  // never fires); the deadline guarantees a flush even mid-stream.
  const runRefreshDeadline = useRef<number | null>(null);
  const processedSpawnTerminalEventsRef = useRef<Set<string>>(new Set());
  // Edge events close failed worker panes immediately, while the debounced run
  // snapshot can still describe the attempt as live for another render. Keep a
  // short bounded tombstone so level-triggered reconciliation cannot recreate
  // that dead pane during the gap.
  const finishedWorkerAttemptsRef = useRef<Set<string>>(new Set());
  // Spawn-terminal specs that arrived for a workspace that wasn't active at the
  // time. We can't drop them into tabsRef (that's the ACTIVE workspace's tab
  // store), so we queue them per workspace and replay when that workspace is
  // activated — see the replay effect keyed on activeId below.
  const pendingSpawnTerminalsRef = useRef<
    Map<string, Array<{ command: string; runtime?: string }>>
  >(new Map());
  // Set of workspace ids that received an orchestration event since the last
  // debounced flush — so the flush refreshes counts for exactly the affected
  // workspaces (not a blanket re-list of everything).
  const runRefreshPendingRef = useRef<Set<string>>(new Set());
  // Live state per terminal-tab leaf: most recent OSC 7 cwd and the timestamp
  // of the latest PTY activity. Used by the orchestration claim logic to
  // decide whether a user pane is "doing nothing" and therefore safe to take
  // over for a new worker. Held in a ref so per-byte activity callbacks
  // don't trigger React re-renders.
  const paneRuntimeRef = useRef<
    Map<
      string,
      {
        cwd?: string;
        lastActivityAt: number;
        userInputAt?: number;
        // True while the PTY is in alt-screen mode — i.e. a TUI (any Ink-based
        // agent CLI, vim, less, htop, fzf, …) is in the foreground. Tracked
        // separately from `leaf.worker` so the worker keybind has a safety
        // net even when banner-based agent detection didn't fire (custom
        // builds, unrecognised CLIs). The keybind refuses to inject into a
        // pane with altScreenActive=true.
        altScreenActive?: boolean;
      }
    >
  >(new Map());
  // Per-pane URL auto-open dedupe. Pruned alongside paneRuntimeRef when its
  // terminal leaves every active/inactive workspace layout.
  const lastOpenedUrlByTerminalRef = useRef<Map<string, string>>(new Map());
  const knownTerminalPaneIdsRef = useRef<Set<string>>(new Set());
  // Panes with an in-flight session-id capture (post agent-detection), so
  // repeated "agent running" events don't kick off duplicate discovery calls.
  const capturingPanesRef = useRef<Set<string>>(new Set());
  // Session discovery can take up to 15 seconds. Track only positively
  // confirmed exits during that window so a visibility/terminal-tail false
  // negative cannot make a still-running session permanently non-resumable.
  const confirmedAgentExitAtRef = useRef<Map<string, number>>(new Map());
  const handlePaneCwd = useCallback(
    (tabId: string, paneId: string, cwd: string) => {
      const entry = paneRuntimeRef.current.get(paneId) ?? { lastActivityAt: 0 };
      entry.cwd = cwd;
      paneRuntimeRef.current.set(paneId, entry);
      // Mirror into the persisted leaf state so a reload remembers the cwd
      // and the smart-add picker can read it without a live OSC 7 round-trip.
      tabsRef.current?.setLeafCwd(tabId, paneId, cwd);
    },
    [],
  );
  const handlePaneActivity = useCallback((_tabId: string, paneId: string) => {
    const entry = paneRuntimeRef.current.get(paneId) ?? { lastActivityAt: 0 };
    entry.lastActivityAt = Date.now();
    paneRuntimeRef.current.set(paneId, entry);
  }, []);
  // Distinct from onActivity, which fires for every PTY chunk (including
  // shell output). This only fires on real user keystrokes — used by the
  // worker keybind to decide whether the active pane is "untouched" and
  // therefore safe to take over with an injected launch command, vs. a pane
  // the user is in the middle of typing in.
  const handlePaneUserInput = useCallback((_tabId: string, paneId: string) => {
    const entry = paneRuntimeRef.current.get(paneId) ?? { lastActivityAt: 0 };
    entry.userInputAt = Date.now();
    paneRuntimeRef.current.set(paneId, entry);
  }, []);

  const handlePaneScrollback = useCallback(
    (tabId: string, paneId: string, scrollback: string) => {
      tabsRef.current?.setLeafScrollback(tabId, paneId, scrollback);
    },
    [],
  );

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeId) ?? null,
    [workspaces, activeId],
  );

  // Stable set of existing workspace ids. Its identity changes ONLY when a
  // workspace is added/removed — not on a color/name edit — so handing it to
  // the memoized <Workspace> doesn't defeat that memo (e.g. during a live
  // workspace-color drag). It's used there to prune deleted workspaces from the
  // mounted-but-hidden terminal stacks.
  const workspaceIdsKey = workspaces.map((w) => w.id).join(",");
  const validWorkspaceIds = useMemo(
    () => new Set(workspaces.map((w) => w.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workspaceIdsKey],
  );

  // Self-heal a null/dangling active workspace id. The app renders the full
  // Workspace UI whenever `workspaces.length > 0` (see the NoWorkspace gate in
  // the render), but `activeWorkspace` is resolved by id — so a null or stale
  // `activeId` (e.g. a persisted pointer to a since-removed workspace, or a
  // transient gap) leaves the UI up with `activeWorkspace === null`, which
  // disables the chat composer and every workspace-gated control even though a
  // workspace plainly exists. Coerce to the first real workspace so the active
  // workspace is never null while workspaces exist. No-op in normal operation
  // (activeId already valid); only fires to recover from a broken pointer.
  useEffect(() => {
    if (!booted || workspaces.length === 0) return;
    if (activeId && workspaces.some((w) => w.id === activeId)) return;
    setActiveId(workspaces[0].id);
  }, [booted, workspaces, activeId]);

  // App-wide last-line guard against navigating the whole webContents to a
  // dropped file:// URL. The main-process will-navigate handler deliberately
  // allows file:// through, so a Finder file dropped on bare DOM that has no
  // drop handler — the terminal pane's 8px padding gutter, the 3px split-pane
  // gap, or any dead space — would otherwise replace the entire app (every tab,
  // terminal, and chat) with the file's raw contents.
  //
  // preventDefault here only cancels the browser's default navigation action;
  // it does NOT stop element-level handlers from running. The terminal drop
  // handler and the chat composer's attachment drop-zone are deeper targets, so
  // their handlers still fire first (bubble order target -> window) and do their
  // work. Gating on types.includes("Files") means text drags into inputs and
  // the internal pane-reorder drag (a custom MIME, not "Files") are untouched,
  // so nothing that relies on native drop behavior regresses.
  useEffect(() => {
    const guard = (event: DragEvent) => {
      if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) {
        event.preventDefault();
      }
    };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, []);

  // Tabs are scoped per-workspace so each workspace remembers its own layout.
  // useTabs internally swaps tab lists when the workspaceId argument changes.
  const tabs = useTabs(
    activeId,
    activeWorkspace?.cwd,
    settings.terminalScrollbackLineLimit,
    preferences.restoreAgentSessions === true,
    preferences.rememberFileViews !== false,
  );

  // Agent hibernation: stop finished, untouched agent terminals (any pane but
  // the one with the keyboard) after the idle time set in Settings
  // (lib/useAgentHibernation.ts).
  const updatePaneHibernation = tabs.updatePaneHibernation;
  const patchSleepingPane = tabs.patchPaneHibernation;
  // The pane's own exit may have marked it already, and the user may have
  // pressed Resume on that mark: the sleep's answer merges into it.
  const markPaneAsleep = useCallback(
    (paneId: string, hibernation: TerminalLeafHibernation) =>
      updatePaneHibernation(paneId, (current) => ({ ...(current ?? {}), ...hibernation })),
    [updatePaneHibernation],
  );
  useAgentHibernation({
    activeWorkspaceId: tabs.tabsWorkspaceId,
    activeTabs: tabs.tabs,
    activeTabId: tabs.activeId,
    inactiveLayouts: tabs.inactiveWorkspaceLayouts,
    settingsKey: `${preferences.agentHibernationMinutes}|${JSON.stringify(preferences.agentHibernationWorkspaces ?? {})}`,
    markPaneAsleep,
    setPaneAgentSession: tabs.setPaneAgentSession,
  });

  // One shared git status/log poll per active workspace — feeds the Source
  // Control panel, the explorer's changed-file decorations, and the diff
  // tabs from a single source of truth (was GitPanel's private poll).
  // In a folder that is not a repository, or with an agent working in another
  // one, Source Control may show another repository than the workspace's.
  const paneTabs = tabs.tabsWorkspaceId === activeWorkspace?.id ? tabs.tabs : NO_TABS;
  const sourceRepo = useSourceRepo(activeWorkspace, paneTabs, tabs.activeId);
  const gitCwd = sourceRepo.shown ?? activeWorkspace?.cwd ?? null;
  const sharedGit = useSharedGitStatus(gitCwd);
  // A repository other than the workspace folder (DESIGN.md, "Parent folders
  // and agents elsewhere") has no Explorer tree watching it: watch its folder
  // so a new or changed file there refreshes the panel as the workspace's do.
  const extraFolderKey = (activeWorkspace?.extraFolders ?? []).join("\0");
  useEffect(() => {
    const root = gitCwd;
    if (!root || !activeWorkspace || root === activeWorkspace.cwd || isRemotePath(root)) return undefined;
    if (extraFolderKey.split("\0").includes(root)) return undefined;
    void window.spark.fs.addWatchRoot(root).catch(() => undefined);
    return () => {
      void window.spark.fs.removeWatchRoot(root).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gitCwd, activeWorkspace?.cwd, extraFolderKey]);

  // Branch subtitle for every rail row. The per-row cache is slow on its own,
  // so the shared status (fs-watched, 10s poll) acts as its trigger: whenever
  // the active workspace's branch changes there, every row re-reads. The
  // shared status itself is never copied across, because right after a
  // switch it still describes the previous workspace.
  const branchByWorkspaceId = useWorkspaceBranches(
    workspaces,
    `${activeWorkspace?.cwd ?? ""}:${sharedGit.status?.branch ?? ""}`,
  );

  const railWorkspaceHeldRef = useRef<(workspaceId: string, folders?: readonly string[]) => boolean>(() => true);
  // Main asks again right before a removal (the automatic one and
  // codara_worktree_remove), under the repository lock: the answer above can
  // be old by then. With the worktree's folders it also counts a tab of any
  // workspace on a file inside them.
  const openTabFilesRef = useRef<() => string[] | null>(() => null);
  useEffect(() => {
    setWorkspaceHeldProbe((workspaceId, folders) => railWorkspaceHeldRef.current(workspaceId, folders));
    setTabFilesProbe(() => openTabFilesRef.current());
  }, []);
  // Merged and missing copy-branch workspaces for the rail. A missing one
  // whose branch is merged or gone is cleaned up without asking, and so is a
  // merged one nothing is left in or using (main refuses anything in use,
  // unpushed or possibly only unmounted). What main cannot see stays here:
  // a tab of the workspace, whatever it holds, keeps it.
  const {
    states: worktreeByWorkspaceId,
    external: externalWorktrees,
    loaded: worktreeStatesLoaded,
    refresh: refreshWorktreeStates,
  } = useWorktreeRailStates(
    workspaces,
    useCallback((removed: Array<{ result: WorktreeRailCleanupResult; mode: WorktreeRailCleanupRequest["mode"] }>) => {
      const summary = autoCleanSummary(removed);
      emitLocalToast(summary.title, summary.body, "success", undefined, summary.reveal);
    }, []),
    useCallback(
      (workspaceId: string, folders: readonly string[]) => railWorkspaceHeldRef.current(workspaceId, folders),
      [],
    ),
    activeWorkspace?.id ?? null,
  );

  // Switch HUD: bumps once per real workspace change (never on first load),
  // see WorkspaceSwitchHud for the hold/exit timing. It watches activeId
  // itself rather than one switch handler, because a workspace changes from
  // many places (rail, palette, an agent card, a notification, a session
  // resume, main's `cora start`) and every one of them should say where you
  // landed. The first id (restore on boot) and a set to the same id never
  // count.
  const [switchSignal, setSwitchSignal] = useState(0);
  const switchHudPrevIdRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = switchHudPrevIdRef.current;
    switchHudPrevIdRef.current = activeId;
    if (previous && activeId && previous !== activeId) setSwitchSignal((n) => n + 1);
  }, [activeId]);

  // Evict frozen terminal layouts for deleted workspaces so they don't linger
  // in state. Render already prunes them (the validWorkspaceIds gate in
  // terminalWorkspaceLayers), but useTabs' switch effect alone can't catch an
  // inactive workspace closed without a subsequent switch. Runs only when the
  // workspace-id set changes; the callback no-ops when nothing is stale. Fires
  // after useTabs' own switch effect (registered earlier in this component), so
  // a just-appended leaving workspace is correctly pruned in the same pass.
  useEffect(() => {
    tabs.pruneWorkspaceLayouts(validWorkspaceIds);
  }, [validWorkspaceIds, tabs.pruneWorkspaceLayouts]);

  // Runtime-only pane records must follow the tab trees, not the lifetime of
  // the renderer. A normal close removes the React listener before the PTY's
  // delayed exit arrives, so relying on onTerminalPaneExit alone leaked one
  // record per closed pane during a long Studio session.
  useEffect(() => {
    const livePaneIds = new Set<string>();
    const collect = (items: Tab[]) => {
      for (const tab of items) {
        if (tab.kind !== "terminal") continue;
        forEachTerminalLeaf(tab.root, (leaf) => livePaneIds.add(leaf.paneId));
      }
    };
    collect(tabs.tabs);
    for (const layout of tabs.inactiveWorkspaceLayouts) collect(layout.tabs);
    for (const paneId of knownTerminalPaneIdsRef.current) {
      if (!livePaneIds.has(paneId)) {
        forgetTerminalSessionMemory(paneId);
      }
    }
    knownTerminalPaneIdsRef.current = livePaneIds;
    for (const paneId of paneRuntimeRef.current.keys()) {
      if (!livePaneIds.has(paneId)) paneRuntimeRef.current.delete(paneId);
    }
    for (const paneId of lastOpenedUrlByTerminalRef.current.keys()) {
      if (!livePaneIds.has(paneId)) lastOpenedUrlByTerminalRef.current.delete(paneId);
    }
    for (const paneId of confirmedAgentExitAtRef.current.keys()) {
      if (!livePaneIds.has(paneId) && !capturingPanesRef.current.has(paneId)) {
        confirmedAgentExitAtRef.current.delete(paneId);
      }
    }
  }, [tabs.tabs, tabs.inactiveWorkspaceLayouts]);

  const visibleWorkbenchTabs = useMemo(
    () => tabs.tabs.filter((tab) => isTabVisibleForRun(tab, activeRunId)),
    [tabs.tabs, activeRunId],
  );
  const activeVisibleTabId = useMemo(() => {
    if (tabs.activeId && visibleWorkbenchTabs.some((tab) => tab.id === tabs.activeId)) {
      return tabs.activeId;
    }
    return visibleWorkbenchTabs[0]?.id ?? null;
  }, [tabs.activeId, visibleWorkbenchTabs]);

  // useTabs returns a fresh object every render, which would force any
  // useCallback/useEffect that depends on `tabs` to re-run on every render.
  // We mirror it through a ref so the run-selection callbacks stay stable
  // and the auto-reopen effect only fires when its real input (runs)
  // actually changes.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  // Keyed on the primitives that define the view, not on the active tab
  // object (rebuilt on every tab-state publish), so consumers see a new view
  // only when the surface on screen really changed.
  const activeViewTab = tabs.activeTab;
  const activeViewRunId = visibleRunIdForTab(activeViewTab);
  const activeViewTerminalTabId = activeViewTab?.kind === "terminal" ? activeViewTab.id : null;
  const activeViewPaneId = activeViewTab?.kind === "terminal" ? activeViewTab.activePaneId : null;
  // Reported by the Automations hub while an automation's page is on screen.
  const viewedAutomation = useViewedAutomation();
  const activeNotificationView = useMemo<ActiveNotificationView>(() => {
    const workspaceId = tabs.tabsWorkspaceId;
    return {
      workspaceId,
      visibleRunId: activeViewRunId,
      terminal:
        activeViewTerminalTabId && activeViewPaneId && workspaceId
          ? { workspaceId, tabId: activeViewTerminalTabId, paneId: activeViewPaneId }
          : null,
      automation: viewedAutomation?.workspaceId === workspaceId ? viewedAutomation : null,
    };
  }, [tabs.tabsWorkspaceId, activeViewRunId, activeViewTerminalTabId, activeViewPaneId, viewedAutomation]);

  // The useTabs API's methods are stable for the hook instance's lifetime
  // (only its data fields re-key the memo). Destructure the ones the hoisted
  // callbacks below need so those callbacks can depend on truly stable
  // references instead of the whole `tabs` object, whose identity changes on
  // every tab-state publish. Callbacks that read DATA off `tabs` (tabs.tabs,
  // tabs.activeId, ...) must still list that data as a dep.
  const {
    setActiveTab: setActiveTabStable,
    newAgentTerminalTabInWorkspace,
    newPreviewTab,
    closePreviewTab,
    addDraftChatTab,
    newWhiteboardTab,
    hideRunsTabs,
    closeChatTabForRun,
    renameChatTab,
    setPreviewUrl,
    setPreviewView,
    setDetectedUrl,
    openEditorTab,
    closeEditorByPath,
    setEditorEntry,
    moveTerminalPane,
    detachTerminalPaneToNewTab,
  } = tabs;

  // Mirror the runs list through a ref so run-selection callbacks can read
  // the latest chat titles without taking `runs` as a dependency.
  const runsRef = useRef(runs);
  runsRef.current = runs;
  const runsWorkspaceIdRef = useRef(runsWorkspaceId);
  runsWorkspaceIdRef.current = runsWorkspaceId;
  // Run selection can happen while a debounced orchestration-event refresh is
  // still carrying an older snapshot (for example, run.created immediately
  // followed by human.note). The history picker refreshes through this ref so
  // the selected conversation always converges on its durable run.json state.
  const refreshRunsForRef = useRef<(workspaceId: string | null) => Promise<void>>(
    async () => undefined,
  );
  // Several sources can request the same list concurrently (workspace
  // activation, orchestration events, and an explicit history selection).
  // Only the newest request may publish its result; otherwise a slower read
  // that started before a message was persisted can overwrite the fresher
  // conversation with its older snapshot.
  const runsRefreshGenerationRef = useRef(0);
  // Distinguish a genuine later user selection from the runs[] reconciliation
  // effect temporarily clearing a just-selected id while React is applying a
  // previously queued list snapshot.
  const runSelectionGenerationRef = useRef(0);
  const pendingCrossWorkspaceRunSelectionRef = useRef<{
    runId: string;
    workspaceId: string;
    generation: number;
    route: "run" | "automation";
  } | null>(null);

  // Cross-workspace runs feed for the walk-away cockpit surfaces (run
  // switcher, rail tone dots, focus digest). Independent of the lifted `runs`
  // state above, which is scoped to the active workspace only.
  const globalRuns = useGlobalRuns(booted);

  const handleRunSnapshot = useCallback(
    (
      run: RunState,
      options?: { select?: boolean; focusRuns?: boolean },
    ) => {
      // Loom-owned and board-card runs never enter the lifted chat state
      // (defensive — the listRuns filter is the primary gate). Board runs the
      // user explicitly opened from their card are exempt.
      if (isHubOwnedRun(run)) return;
      if (isBoardCardRun(run) && !openedBoardRunIdsRef.current.has(run.id)) return;
      if (run.workspaceId === activeIdRef.current) {
        const sameWorkspace = runsWorkspaceIdRef.current === run.workspaceId;
        runsWorkspaceIdRef.current = run.workspaceId;
        setRunsWorkspaceId(run.workspaceId);
        setRuns((current) => {
          const withoutRun = (sameWorkspace ? current : []).filter(
            (item) => item.id !== run.id,
          );
          const next = [run, ...withoutRun];
          next.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
          // A redelivered snapshot (same run version, same order) must not
          // republish the list — snapshots arrive on every daemon event.
          return sameRunsList(current, next) ? current : next;
        });
      }

      if (!options?.select) return;
      const workspaceId = run.workspaceId;
      activeRunIdsByWorkspaceRef.current[workspaceId] = run.id;
      // A retained background panel can deliver this snapshot after the user
      // switched workspaces (its startAutopilot/forcePauseRun IPC was still in
      // flight). Remember the run for its own workspace above, but never
      // repoint the live selection of the workspace on screen now.
      if (workspaceId !== activeIdRef.current) return;
      activeRunIdRef.current = run.id;
      setActiveRunId(run.id);
      const focusRuns = options.focusRuns ?? false;
      // If the user sent their first message from a draft chat tab, repurpose
      // that tab for this run instead of creating a sibling tab — otherwise
      // the strip would briefly show both the orphan draft and the new
      // run-backed tab.
      const activeTab = tabsRef.current.activeTab;
      const draftToPromote =
        activeTab && activeTab.kind === "chat" && isDraftChatTabId(activeTab.id)
          ? activeTab.id
          : null;
      if (draftToPromote) {
        // The top-strip chat tab always reads "Cora" — the first-
        // message-derived run.title would otherwise truncate to fragments
        // like "He..." for short prompts. The real title is still surfaced
        // in the chat panel header and the history popover.
        tabsRef.current.promoteDraftChatTab(draftToPromote, run.id, CHAT_TAB_LABEL);
      }
      if (runHasWorkbench(run)) {
        tabsRef.current.openRunsTab(run.id, "Runs", focusRuns);
        if (!focusRuns) tabsRef.current.openChatTab({ runId: run.id, focus: true });
      } else {
        tabsRef.current.hideRunsTabs();
        tabsRef.current.openChatTab({ runId: run.id, focus: true });
      }
    },
    [],
  );

  const handleSelectRun = useCallback(
    (
      runId: string | null,
      workspaceId?: string | null,
      options?: { focus?: "chat" | "runs" | "none" },
    ) => {
      pendingCrossWorkspaceRunSelectionRef.current = null;
      const targetWorkspaceId = workspaceId ?? activeIdRef.current;
      // The Settings run manager lists runs of deleted workspaces by design.
      // There is no workspace to restore such a selection into, so it must be
      // a no-op — recording it or touching the live selection would blank the
      // workspace currently on screen.
      if (
        targetWorkspaceId &&
        !workspacesRef.current.some((w) => w.id === targetWorkspaceId)
      ) {
        return;
      }
      const selectionGeneration = ++runSelectionGenerationRef.current;
      if (targetWorkspaceId) {
        activeRunIdsByWorkspaceRef.current[targetWorkspaceId] = runId;
        // A history row may have arrived from the run.created event just
        // before the first human.note event. Refresh the collection, then
        // read the chosen run directly so selecting it always converges on
        // the latest durable run.json rather than displaying that stale row.
        void (async () => {
          await refreshRunsForRef.current(targetWorkspaceId);
          if (!runId) return;
          const fresh = await window.spark.orchestration.getRun(runId).catch(() => null);
          if (
            !fresh ||
            fresh.workspaceId !== targetWorkspaceId ||
            activeIdRef.current !== targetWorkspaceId ||
            runSelectionGenerationRef.current !== selectionGeneration
          ) {
            return;
          }
          // A runs[] reconciliation scheduled before this click may have
          // temporarily cleared the id because that older list did not yet
          // contain the run. Reassert the still-current user intent alongside
          // the exact durable snapshot. A later user selection increments the
          // generation and prevents this from stealing focus back.
          activeRunIdsByWorkspaceRef.current[targetWorkspaceId] = runId;
          activeRunIdRef.current = runId;
          setActiveRunId(runId);
          handleRunSnapshot(fresh);
        })();
      }
      // A selection targeting a background workspace (mid-await workspace
      // switch, handleSelectRunAnywhere) only records intent in the restore
      // map above — the workspace-switch effect re-applies it on activation.
      if (targetWorkspaceId !== activeIdRef.current) return;
      activeRunIdRef.current = runId;
      setActiveRunId(runId);
      const focus = options?.focus ?? "chat";
      if (runId === null) {
        tabsRef.current.hideRunsTabs();
        if (focus === "chat") tabsRef.current.openChatTab({ runId: null, focus: true });
        return;
      }
      const target = runsRef.current.find((r) => r.id === runId) ?? null;
      const hasWorkbench = target ? runHasWorkbench(target) : false;
      if (hasWorkbench) {
        tabsRef.current.openRunsTab(runId, "Runs", focus === "runs");
      } else {
        tabsRef.current.hideRunsTabs();
      }
      if (focus === "chat" || (!hasWorkbench && focus === "runs")) {
        tabsRef.current.openChatTab({ runId, focus: true });
      }
    },
    [handleRunSnapshot],
  );

  // "Show in Runs" from inside a Cora worker: the chat's own run, on its
  // Runs tab.
  useEffect(() => {
    const handler = (event: Event) => {
      const runId = (event as CustomEvent<{ runId?: unknown }>).detail?.runId;
      if (typeof runId === "string") handleSelectRun(runId, undefined, { focus: "runs" });
    };
    window.addEventListener("spark:show-run-in-runs", handler);
    return () => window.removeEventListener("spark:show-run-in-runs", handler);
  }, [handleSelectRun]);

  // Cross-workspace run selection used by the global RunSwitcher and the
  // focus-after-away digest. Queue the requested surface before switching so
  // the old workspace's tab store remains untouched. The replay effect below
  // applies it after useTabs has loaded the destination layout.
  // Board-card runs a user explicitly opened from a card's "Open chat". Runs
  // in this set are exempt from the board-run suppression below — without the
  // exemption the lifted runs list never contains the run and the chat tab
  // handleSelectRun focuses would render empty.
  const openedBoardRunIdsRef = useRef<Set<string>>(new Set());

  const handleSelectRunAnywhere = useCallback(
    (runId: string, workspaceId?: string) => {
      const target = globalRuns.runsRef.current.find((r) => r.id === runId);
      const route = target && isHubOwnedRun(target) ? "automation" : "run";
      const generation = ++runSelectionGenerationRef.current;
      pendingCrossWorkspaceRunSelectionRef.current = null;

      // Board-card runs are suppressed from the lifted list until explicitly
      // opened (openedBoardRunIdsRef). A RunSwitcher / away-digest /
      // notification click is such an explicit open. Register the exemption
      // before either the immediate selection or the deferred replay rebuilds
      // the lifted run list.
      if (target && isBoardCardRun(target)) {
        openedBoardRunIdsRef.current.add(runId);
      }

      if (workspaceId && workspaceId !== activeIdRef.current) {
        const currentWorkspaceId = activeIdRef.current;
        if (currentWorkspaceId) {
          activeRunIdsByWorkspaceRef.current[currentWorkspaceId] = activeRunIdRef.current;
        }
        if (route === "run") {
          activeRunIdsByWorkspaceRef.current[workspaceId] = runId;
        }
        pendingCrossWorkspaceRunSelectionRef.current = {
          runId,
          workspaceId,
          generation,
          route,
        };
        setActiveId(workspaceId);
        return;
      }

      // Loom-owned runs have no chat surface anywhere because the lifted list
      // filters them. Their home is the Automations Hub.
      if (route === "automation") {
        setAwayDigest((current) =>
          current ? pruneAwayDigest(current, runId) : current,
        );
        if (target?.workflow) requestWorkflowRunFocus(runId);
        else if (target?.automationId) requestAutomationFocus(target.automationId, runId);
        tabsRef.current.openAutomationsTab();
        return;
      }
      handleSelectRun(runId, workspaceId);
    },
    [handleSelectRun, globalRuns.runsRef],
  );

  useEffect(() => {
    const pending = pendingCrossWorkspaceRunSelectionRef.current;
    if (!pending || pending.workspaceId === activeId) return;
    pendingCrossWorkspaceRunSelectionRef.current = null;
    runSelectionGenerationRef.current += 1;
  }, [activeId]);

  useEffect(() => {
    if (!booted) return;
    const pending = pendingCrossWorkspaceRunSelectionRef.current;
    if (!pending || pending.workspaceId !== tabs.tabsWorkspaceId) return;
    pendingCrossWorkspaceRunSelectionRef.current = null;
    if (
      pending.generation !== runSelectionGenerationRef.current ||
      activeIdRef.current !== pending.workspaceId
    ) {
      return;
    }
    if (pending.route === "automation") {
      setAwayDigest((current) =>
        current ? pruneAwayDigest(current, pending.runId) : current,
      );
      const target = globalRuns.runsRef.current.find((run) => run.id === pending.runId);
      if (target?.workflow) requestWorkflowRunFocus(pending.runId);
      else if (target?.automationId) requestAutomationFocus(target.automationId, pending.runId);
      tabsRef.current.openAutomationsTab();
      return;
    }
    handleSelectRun(pending.runId, pending.workspaceId);
  }, [booted, tabs.tabsWorkspaceId, handleSelectRun, globalRuns.runsRef]);

  // Unseen terminal-agent alerts, keyed workspace → pane. Set when main
  // fires a terminal alert (event arrives even with all notification
  // channels muted); cleared when the user visits the pane's tab. This is
  // what keeps the workspace rail showing "something in there wants you"
  // after the transient toast/native notification is gone.
  const [terminalAttention, setTerminalAttention] = useState<
    Record<string, Record<string, { tabId: string; kind: InAppNotificationKind }>>
  >({});

  // Manual terminal panes whose agent is actively working, keyed
  // workspaceId → paneId → true, tracked across ALL workspaces (the
  // main-process notifier keeps watching panes in non-active workspaces).
  // Feeds the workspace rail's activity spin alongside live/loom runs.
  const [terminalWorking, setTerminalWorking] = useState<
    Record<string, Record<string, true>>
  >({});
  // Manual terminal panes that currently host an agent CLI at all, working or
  // idle at its prompt, keyed the same way. The rail's per-workspace agent
  // count reads this so an idle Claude Code session still counts as one
  // agent; the working map above only says which of them are mid-turn.
  const [terminalAgents, setTerminalAgents] = useState<
    Record<string, Record<string, true>>
  >({});

  // Keep the rail's per-pane activity map level-triggered and idempotent. Both
  // detectors feed this: the main-process PTY monitor covers hidden workspaces,
  // while the visible terminal poller is the authoritative fallback for the
  // pane currently drawing the worker chip. If either one confirms working,
  // the workspace dot animates; any non-working state from that same detector
  // clears its pane entry.
  const setPaneFlag = useCallback(
    (
      setter: typeof setTerminalWorking,
      workspaceId: string,
      paneId: string,
      active: boolean,
    ) => {
      if (!workspaceId || !paneId) return;
      setter((current) => {
        const workspace = current[workspaceId];
        if (active) {
          if (workspace?.[paneId]) return current;
          return {
            ...current,
            [workspaceId]: { ...(workspace ?? {}), [paneId]: true },
          };
        }
        if (!workspace?.[paneId]) return current;
        const { [paneId]: _droppedPane, ...remainingPanes } = workspace;
        if (Object.keys(remainingPanes).length === 0) {
          const { [workspaceId]: _droppedWorkspace, ...remainingWorkspaces } = current;
          return remainingWorkspaces;
        }
        return { ...current, [workspaceId]: remainingPanes };
      });
    },
    [],
  );
  const setTerminalPaneWorking = useCallback(
    (workspaceId: string, paneId: string, active: boolean) =>
      setPaneFlag(setTerminalWorking, workspaceId, paneId, active),
    [setPaneFlag],
  );
  const setTerminalPaneAgent = useCallback(
    (workspaceId: string, paneId: string, present: boolean) =>
      setPaneFlag(setTerminalAgents, workspaceId, paneId, present),
    [setPaneFlag],
  );

  // Per-workspace status-tone for the WorkspaceRail dots: the tone of each
  // workspace's highest-attention run (blocked > done-unseen > live > …),
  // sourced from the global feed so the dot reflects every project, not just
  // the active one. Runs that want nothing resolve to null and the row shows
  // no dot at all — see workspaceRailTone. Unseen terminal-agent alerts fold
  // into the same dot — blocked terminals rank like blocked runs, finished
  // ones like done-unseen — so the rail has ONE attention cue, not two
  // competing ones.
  const toneByWorkspaceId = useMemo(() => {
    // Merge ranking for the run tone vs the terminal tone. Only attention
    // tones can appear on either side (workspaceRailTone filters the run
    // side; the terminal side is blocked/done-unseen by construction), so the
    // settled entries exist solely to satisfy the Record.
    const rank: Record<ChatStatusTone, number> = {
      blocked: 6,
      failed: 5,
      "done-unseen": 4,
      live: 3,
      paused: 2,
      done: 1,
      idle: 0,
    };
    const m: Record<string, ChatStatusTone | null> = {};
    for (const w of workspaces) {
      // Loom passes count only while blocked ("needs you" must light the dot);
      // their completions are per-iteration noise — and since no chat tab ever
      // views a loom run, an unfiltered feed would pin "done-unseen" forever.
      const wr = globalRuns.runs.filter(
        (r) => r.workspaceId === w.id && (!isHubOwnedRun(r) || r.status === "blocked"),
      );
      // workspaceRailTone drops settled runs (acknowledged-done, failed,
      // cancelled, idle) BEFORE ranking, so a project whose only history is a
      // chat it already finished rolls up to null and its dot goes dark.
      let tone: ChatStatusTone | null = workspaceRailTone(wr);
      // A sleeping pane's alert lights no dot: asleep wins on the rail
      // (DESIGN.md, "Sleeping agents in the rail").
      const layoutTabs = w.id === tabs.tabsWorkspaceId
        ? tabs.tabs
        : tabs.inactiveWorkspaceLayouts.find((layout) => layout.workspaceId === w.id)?.tabs ?? [];
      const attention = railTerminalAttention(terminalAttention[w.id], sleepingPaneIds(layoutTabs));
      if (attention) {
        const termTone: ChatStatusTone = attention === "blocked" ? "blocked" : "done-unseen";
        if (tone === null || rank[termTone] > rank[tone]) tone = termTone;
      }
      m[w.id] = tone;
    }
    return m;
  }, [workspaces, globalRuns.runs, terminalAttention, tabs.tabs, tabs.tabsWorkspaceId, tabs.inactiveWorkspaceLayouts]);

  // Per-workspace "something inside is working" flag for the rail's activity
  // spin. Unlike toneByWorkspaceId this does NOT filter out automation (loom)
  // runs — a running loom pass still counts as work in progress. The active
  // workspace also derives directly from the same leaf.runtimeState that
  // paints each visible worker chip. That direct path is the final invariant:
  // if a pane says "CLAUDE working" / "CODEX working", its workspace ring
  // animates even if the independent main-process state event was missed.
  const workingByWorkspaceId = useMemo(() => {
    const m: Record<string, boolean> = {};
    let activeLayerHasWorkingTerminal = false;
    for (const tab of tabs.tabs) {
      if (tab.kind !== "terminal" || activeLayerHasWorkingTerminal) continue;
      forEachTerminalLeaf(tab.root, (leaf) => {
        if (runtimeStateIsBusy(leaf.worker?.runtimeState)) {
          activeLayerHasWorkingTerminal = true;
        }
      });
    }
    for (const w of workspaces) {
      m[w.id] =
        globalRuns.runs.some((r) => r.workspaceId === w.id && isRunningStatus(r.status)) ||
        Object.keys(terminalWorking[w.id] ?? {}).length > 0 ||
        (w.id === tabs.tabsWorkspaceId && activeLayerHasWorkingTerminal);
    }
    return m;
  }, [workspaces, globalRuns.runs, terminalWorking, tabs.tabs, tabs.tabsWorkspaceId]);

  // Per-workspace agent census for the rail: `total` is every agent session
  // the workspace holds right now (a Cora run in an active phase counts its
  // manager plus each running worker; every manual terminal pane hosting an
  // agent CLI counts one, idle or not), and `working` is how many of those
  // are mid-turn. The rail shows the total and brightens it while any work.
  const agentsByWorkspaceId = useMemo(() => {
    const m: Record<string, { total: number; working: number; sleeping: number }> = {};
    for (const w of workspaces) {
      let total = 0;
      let working = 0;
      for (const r of globalRuns.runs) {
        if (r.workspaceId !== w.id || !isRunningStatus(r.status)) continue;
        total += 1;
        working += 1;
        for (const task of r.workerTasks) {
          if (task.status === "running" || task.status === "claimed") {
            total += 1;
            working += 1;
          }
        }
      }
      const layoutTabs = w.id === tabs.tabsWorkspaceId
        ? tabs.tabs
        : tabs.inactiveWorkspaceLayouts.find((layout) => layout.workspaceId === w.id)?.tabs ?? [];
      const terminals = terminalAgentCensus(layoutTabs, terminalAgents[w.id], terminalWorking[w.id]);
      total += terminals.total;
      working += terminals.working;
      // Sleeping agents (agent hibernation) still count as the workspace's
      // agents; the rail says how many of them are asleep.
      const sleeping = sleepingPaneIds(layoutTabs).length;
      m[w.id] = { total: Math.max(total, sleeping), working, sleeping };
    }
    return m;
  }, [workspaces, globalRuns.runs, terminalWorking, terminalAgents, tabs.tabs, tabs.tabsWorkspaceId, tabs.inactiveWorkspaceLayouts]);

  useEffect(() => {
    setWorkspaceAgentCounts(agentsByWorkspaceId);
    return () => setWorkspaceAgentCounts(null);
  }, [agentsByWorkspaceId]);

  // Panes whose shell runs a command, across every workspace. Main pushes each
  // change; the first read covers a renderer that loaded after them.
  const [busyShellPaneIds, setBusyShellPaneIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const heard = new Set<string>();
    const apply = ({ id, busy }: { id: string; busy: boolean }) => {
      heard.add(id);
      setBusyShellPaneIds((current) => {
        if (current.has(id) === busy) return current;
        const next = new Set(current);
        if (busy) next.add(id);
        else next.delete(id);
        return next;
      });
    };
    const off = window.spark.pty.onShellBusy?.(apply);
    // An event that arrived before the read is newer than it.
    void window.spark.pty.shellBusyIds?.().then((ids) => {
      const fresh = ids.filter((id) => !heard.has(id));
      if (fresh.length > 0) setBusyShellPaneIds((current) => new Set([...current, ...fresh]));
    }).catch(() => undefined);
    return () => off?.();
  }, []);

  // The rail's number: each workspace's tabs and how many run (railTabCount).
  const tabCountsByWorkspaceId = useMemo(() => {
    const runningRunIds = new Set(
      globalRuns.runs.filter((run) => isRunningStatus(run.status)).map((run) => run.id),
    );
    const m: Record<string, RailTabCount> = {};
    for (const w of workspaces) {
      const layoutTabs = w.id === tabs.tabsWorkspaceId
        ? tabs.tabs
        : tabs.inactiveWorkspaceLayouts.find((layout) => layout.workspaceId === w.id)?.tabs ?? [];
      m[w.id] = railTabCount(layoutTabs, {
        runningRunIds,
        agentPaneIds: terminalAgents[w.id],
        workingPaneIds: terminalWorking[w.id],
        busyShellPaneIds,
      });
    }
    return m;
  }, [workspaces, globalRuns.runs, terminalWorking, terminalAgents, busyShellPaneIds, tabs.tabs, tabs.tabsWorkspaceId, tabs.inactiveWorkspaceLayouts]);

  const terminalWorkingRef = useRef(terminalWorking);
  terminalWorkingRef.current = terminalWorking;
  useEffect(() => {
    setCloseConfirmWorkingPanes(() => Object.assign({}, ...Object.values(terminalWorkingRef.current)));
    return () => setCloseConfirmWorkingPanes(() => undefined);
  }, []);

  // Reclaim activity-spin records for workspaces that no longer exist: a
  // workspace deleted while a hidden pane was mid-turn never receives a
  // clearing state event, so its map entry would otherwise live forever
  // (invisible — workingByWorkspaceId iterates live workspaces — but leaked).
  // The empty-list guard skips the pre-boot render where workspaces haven't
  // loaded yet.
  useEffect(() => {
    if (workspaces.length === 0) return;
    const live = new Set(workspaces.map((w) => w.id));
    const prune = (current: Record<string, Record<string, true>>) => {
      const stale = Object.keys(current).filter((id) => !live.has(id));
      if (stale.length === 0) return current;
      const next = { ...current };
      for (const id of stale) delete next[id];
      return next;
    };
    setTerminalWorking(prune);
    setTerminalAgents(prune);
  }, [workspaces]);

  // Keep every active chat's stable Runs surface in existence without stealing
  // focus. Whiteboard lives beside it in the inner strip, so no
  // destination appears late when planning or delegation starts.
  useEffect(() => {
    if (!activeRunId) {
      tabsRef.current.hideRunsTabs();
      return;
    }
    // During a workspace switch `runs` still holds the previous workspace's
    // payload until listRuns resolves; resolving the restored selection
    // against that stale list would tear down the just-restored Runs tab.
    // refreshRunsFor publishes runsWorkspaceId and runs together, so the
    // effect re-fires against the owned payload once it lands.
    if (runsWorkspaceIdRef.current !== activeIdRef.current) return;
    const target = runsRef.current.find((r) => r.id === activeRunId) ?? null;
    if (target && runHasWorkbench(target)) {
      tabsRef.current.openRunsTab(activeRunId, "Runs", false);
    } else {
      tabsRef.current.hideRunsTabs();
    }
  }, [activeRunId, runs]);

  // Mirror the workbench selection back into the active chat: clicking a
  // chat's node-graph tab makes the Codara chat tab follow along.
  useEffect(() => {
    const tab = tabs.activeTab;
    if (tab && tab.kind === "runs" && tab.runId) {
      const runId = tab.runId;
      const workspaceId = activeIdRef.current;
      if (workspaceId) activeRunIdsByWorkspaceRef.current[workspaceId] = runId;
      activeRunIdRef.current = runId;
      setActiveRunId((current) => (current === runId ? current : runId));
    }
  }, [tabs.activeTab]);

  // Sync top-strip chat tabs to the run store: add tabs for new runs,
  // remove tabs for deleted runs, refresh titles when a run is renamed.
  // Drafts are left alone — they hold their position until the user
  // closes them or sends their first message (which then rekeys the draft
  // tab id to the new run id via promoteDraftChatTab).
  useEffect(() => {
    // All chat tabs in the top strip render as "Cora" — see
    // CHAT_TAB_LABEL above. Run.title is preserved on the RunState for the
    // chat panel header and history popover; only the tab label is forced
    // to a stable brand so short prompts don't surface as "He...".
    //
    // Automation-architect chats (chatMode "automation") live in the
    // Automations tab's assist view now, so they never auto-materialize a
    // chat tab here. A run whose chat tab is ALREADY open stays in the sync
    // list, though — syncChatTabsToRuns drops tabs for unlisted runs, and a
    // legacy automation chat opened via deep link (toast, run switcher) must
    // survive the next runs refresh. tabsRef is read fresh on every sync, so
    // an automation tab opened after this effect ran is protected by the
    // following one.
    const openChatTabIds = new Set(
      tabsRef.current.tabs
        .filter((tab) => tab.kind === "chat")
        .map((tab) => tab.id),
    );
    tabsRef.current.syncChatTabsToRuns(
      runs
        .filter((run) => run.chatMode !== "automation" || openChatTabIds.has(run.id))
        .map((run) => ({ id: run.id, title: CHAT_TAB_LABEL, tooltip: chatTabTooltip(run) })),
    );
  }, [runs]);

  // Clicking a chat tab in the top strip selects that run. The shape mirrors
  // the runs-tab → chat sync above, but for the chat-tab kind.
  useEffect(() => {
    const tab = tabs.activeTab;
    if (!tab || tab.kind !== "chat") return;
    // Drafts represent a not-yet-created chat: clear the active run so the
    // composer renders in "new chat" mode (matches the old onSelectRun(null)
    // behavior). The first message will promote the draft via the
    // handleStartChat callback below.
    const runId = isDraftChatTabId(tab.id) ? null : tab.id;
    const workspaceId = activeIdRef.current;
    if (workspaceId) activeRunIdsByWorkspaceRef.current[workspaceId] = runId;
    activeRunIdRef.current = runId;
    setActiveRunId((current) => (current === runId ? current : runId));
  }, [tabs.activeTab]);

  // Initial load
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [state, appSettings, sh, def, plat, hm] = await Promise.all([
          window.spark.state.load(),
          window.spark.settings.load(),
          window.spark.shells.list(),
          window.spark.shells.default(),
          window.spark.app.platform(),
          window.spark.app.home(),
        ]);
        if (cancelled) return;
        const coloredGroups = ensureWorkspaceGroupColors(state.workspaceGroups ?? []);
        // An order saved with a workspace between a project and its
        // worktrees is put right here; it reaches disk with the next save.
        const repaired = repairRailFamilies(state.workspaces, state.workspaceRailOrder ?? []);
        setWorkspaces(applyWorkspaceGroupShades([...repaired.workspaces], coloredGroups));
        setWorkspaceGroups(coloredGroups);
        setWorkspaceRailOrder([...repaired.railOrder]);
        setActiveId(state.activeWorkspaceId);
        setSettings(appSettings);
        setShells(sh);
        setDetectedDefaultShell(def);
        setDefaultShell(resolveDefaultShell(sh, appSettings, def));
        setPlatform(plat);
        setHome(hm);
        setBooted(true);
        void window.spark.onboarding?.load().then((progress) => {
          if (cancelled) return;
          setOnboardingProgress(progress);
          if (!progress.dismissed && (state.workspaces.length === 0 || progress.step !== "welcome")) setOnboardingOpen(true);
        }).catch((error) => console.warn("[onboarding] Could not load progress", error));
      } catch (err) {
        setBootError((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The `cora start --cwd …` path can register or activate a workspace from
  // the main process while this renderer is already mounted. The main process
  // changes activeWorkspaceId only for executable sessions whose visible
  // worker PTYs must belong to that workspace; Talk/Plan starts preserve the
  // existing active id. Mirror that authoritative selection here.
  const disposeWorkspaceResourcesRef = useRef<((id: string) => void) | null>(null);
  useEffect(() => {
    const off = window.spark.state.onChanged?.((state) => {
      const kept = new Set(state.workspaces.map((workspace) => workspace.id));
      for (const workspace of workspacesRef.current) {
        if (kept.has(workspace.id)) continue;
        disposeWorkspaceResourcesRef.current?.(workspace.id);
        for (const worker of workspace.workers) void window.spark.pty.dispose(worker.id);
      }
      const coloredGroups = ensureWorkspaceGroupColors(state.workspaceGroups ?? []);
      setWorkspaces(applyWorkspaceGroupShades(state.workspaces, coloredGroups));
      setWorkspaceGroups(coloredGroups);
      setWorkspaceRailOrder(state.workspaceRailOrder ?? []);
      const next = state.activeWorkspaceId;
      activeIdRef.current = next;
      setActiveId(next);
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    const lastToastAt = new Map<string, number>();
    const off = window.spark.workspace?.onAgentEvent?.((event) => {
      const now = Date.now();
      const key = `${event.kind}:${event.workspaceId}`;
      if (now - (lastToastAt.get(key) ?? 0) < AGENT_WORKTREE_TOAST_GAP_MS) return;
      lastToastAt.set(key, now);
      const toast = agentWorktreeToast(event);
      emitLocalToast(toast.title, toast.body, "success", toast.target);
    });
    return () => off?.();
  }, []);

  // Resolve the integrated-shell launch profile lazily. Materializing the
  // bundled scripts touches the user's home directory; no need to block
  // initial paint on it. A failure here just means the strip falls back to
  // the orchestration default shell, which still works (without inline
  // OSC 7/8888 from a Unix shell). Re-runs once `home` is known so the
  // call is gated on the main process having a usable HOME.
  useEffect(() => {
    if (!booted) return;
    let cancelled = false;
    (async () => {
      try {
        const shell = await window.spark.shells.integratedDefault();
        if (!cancelled) setIntegratedShell(shell);
      } catch {
        /* fall back to defaultShell */
      } finally {
        if (!cancelled) setTerminalShellResolved(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [booted]);

  // Persist on change (debounced). The first run after boot is skipped: the
  // state in hand is exactly what state:load returned, and writing it back
  // opened a 200 ms window where a workspace the `cora` CLI had just
  // registered through the agent socket was overwritten by this stale echo
  // until the next change-driven save restored it.
  const persistArmed = useRef(false);
  useEffect(() => {
    if (!booted) return;
    if (!persistArmed.current) {
      persistArmed.current = true;
      return;
    }
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
    }
    saveTimer.current = window.setTimeout(() => {
      const state: AppState = {
        workspaces,
        workspaceGroups,
        workspaceRailOrder,
        activeWorkspaceId: activeId,
      };
      void window.spark.state.save(state);
    }, 200);
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
  }, [workspaces, workspaceGroups, workspaceRailOrder, activeId, booted]);

  // Keep the mixed top-level rail sequence complete as workspaces are created,
  // grouped, ungrouped, or deleted. The equality guard makes this a no-op for
  // ordinary renders and preserves every explicit drag order.
  useEffect(() => {
    setWorkspaceRailOrder((current) => {
      const next = normalizedWorkspaceRailOrder(current, workspaces, workspaceGroups);
      return next.length === current.length && next.every((id, index) => id === current[index])
        ? current
        : next;
    });
  }, [workspaces, workspaceGroups]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 1050px)");
    const sync = () => {
      setCompactWorkbench(query.matches);
      if (!query.matches) setCompactPanel(null);
    };
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  const leftPanelVisible = compactWorkbench ? compactPanel === "left" : showLeft;
  const rightPanelVisible = compactWorkbench ? compactPanel === "right" : showRight;

  // Close editor when rail hidden — kept for parity with old behaviour.
  useEffect(() => {
    if (!leftPanelVisible) setEditingId(null);
  }, [leftPanelVisible]);

  // Comma-joined sorted list of workspace cwds plus any attached external
  // Explorer folders. Used as a stable dep for the setAllowedRoots push so we
  // only re-send when the actual root set changes (renaming a workspace's
  // color, for instance, must not re-fire the IPC).
  const workspaceCwdsKey = useMemo(
    () =>
      workspaces
        .flatMap((w) => [w.cwd, ...(w.extraFolders ?? [])])
        .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0)
        .slice()
        .sort()
        .join("\0"),
    [workspaces],
  );

  // Push the renderer's set of active workspace cwds to main so the fs:*
  // read handlers know which paths are in scope. Main treats this list as the
  // authoritative source of allowed workspace roots; if the renderer never
  // calls this, only the static CLI/config dirs in fs-sandbox.ts remain
  // reachable — that's the safe default for a fresh boot.
  useEffect(() => {
    if (!booted) return;
    const cwds = workspaceCwdsKey ? workspaceCwdsKey.split("\0").filter((c) => c.length > 0) : [];
    // The same folders bound what a shared page may embed (components/share/).
    setShareWorkspaceRoots(cwds);
    void window.spark.ui?.setAllowedRoots(cwds).catch(() => {
      /* sandbox push is best-effort; failures only restrict reachable reads */
    });
  }, [booted, workspaceCwdsKey]);

  // Refresh the lifted runs list for whichever workspace is active right now.
  // Reads activeId via the closure, so wrap the body in a function that takes
  // the workspaceId explicitly to avoid stale-closure issues in subscriptions.
  const refreshRunsFor = useCallback(async (workspaceId: string | null) => {
    const generation = ++runsRefreshGenerationRef.current;
    if (!workspaceId) {
      runsWorkspaceIdRef.current = null;
      setRunsWorkspaceId(null);
      setRuns([]);
      return;
    }
    try {
      const next = await window.spark.orchestration.listRuns(workspaceId);
      if (
        generation !== runsRefreshGenerationRef.current ||
        activeIdRef.current !== workspaceId
      ) {
        return;
      }
      // Loom-owned runs live inside the Automations tab (Workers sub-tab +
      // per-loom history) — keeping them out of the lifted list is what keeps
      // chat tabs / RunsStack rows from materializing for them.
      runsWorkspaceIdRef.current = workspaceId;
      setRunsWorkspaceId(workspaceId);
      // Board-card exemptions survive a relaunch by DERIVATION: a board run
      // whose chat tab sat in this workspace's persisted layout was explicitly
      // opened by the user last session, so it re-registers here before the
      // filter runs (the exemption set itself is session-scoped).
      const restored = restoredChatRunIds(workspaceId);
      if (restored.size > 0) {
        for (const run of next) {
          if (isBoardCardRun(run) && restored.has(run.id)) {
            openedBoardRunIdsRef.current.add(run.id);
          }
        }
      }
      setRuns((current) => {
        const filtered = next.filter(
          (run) =>
            !isHubOwnedRun(run) &&
            (!isBoardCardRun(run) || openedBoardRunIdsRef.current.has(run.id)),
        );
        return sameRunsList(current, filtered) ? current : filtered;
      });
    } catch {
      /* Surface details elsewhere; this is opportunistic. */
    }
  }, []);
  refreshRunsForRef.current = refreshRunsFor;

  // Initial load + reload on workspace change. Run selection is scoped per
  // workspace, so coming back to a project restores the chat the user was
  // reading there instead of inheriting another workspace's draft/new-chat
  // state.
  useEffect(() => {
    if (!booted) return;
    const remembered =
      activeId && Object.prototype.hasOwnProperty.call(activeRunIdsByWorkspaceRef.current, activeId)
        ? activeRunIdsByWorkspaceRef.current[activeId]
        : null;
    activeRunIdRef.current = remembered;
    setActiveRunId((current) => (current === remembered ? current : remembered));
    void refreshRunsFor(activeId);
  }, [activeId, booted, refreshRunsFor]);

  // When the runs list changes, reconcile the active selection. A null
  // selection is intentional now (the draft/new-chat state), so don't jump
  // into the latest run unless the user actually had a selected chat that
  // disappeared.
  useEffect(() => {
    setActiveRunId((current) => {
      const workspaceId = activeIdRef.current;
      if (!workspaceId) {
        activeRunIdRef.current = null;
        return null;
      }
      if (!current) {
        activeRunIdsByWorkspaceRef.current[workspaceId] = null;
        activeRunIdRef.current = null;
        return null;
      }
      if (current && runs.some((run) => run.id === current)) {
        activeRunIdsByWorkspaceRef.current[workspaceId] = current;
        activeRunIdRef.current = current;
        return current;
      }
      // Automation-architect chats never become the fallback selection — they
      // live in the Automations tab's assist view, and silently landing one in
      // the Cora chat panel would surface a conversation the chat tab
      // deliberately hides. (An EXPLICIT selection of one — the deep-link case
      // — is the `current` branch above, which doesn't filter.)
      const selectable = runs.filter((run) => run.chatMode !== "automation");
      const live = selectable.find((run) =>
        ["planning", "running", "reviewing", "blocked", "paused"].includes(run.status),
      );
      const fallback = live?.id ?? selectable[0]?.id ?? null;
      activeRunIdsByWorkspaceRef.current[workspaceId] = fallback;
      activeRunIdRef.current = fallback;
      return fallback;
    });
  }, [runs]);

  useEffect(() => {
    if (!booted) return undefined;

    // Trailing-debounce window. A burst of orchestration events (a run going
    // planning → running → N worker events → complete) collapses into a
    // single refresh once events stop arriving for this long.
    const RUN_REFRESH_DEBOUNCE_MS = 250;
    // Upper bound on how long a refresh can be deferred while events keep
    // arriving. Without it, a stream of events spaced under the debounce
    // window (a busy run's worker chatter) would postpone the flush forever
    // and the runs list would go stale for the whole burst.
    const RUN_REFRESH_MAX_WAIT_MS = 1_000;

    // Drain the pending-workspace set: refresh the run count for every
    // workspace that saw an event, and the lifted runs list if the currently
    // active workspace was among them. Reads activeId via the ref so this is
    // always against the workspace on screen *now*, not whenever the listener
    // was registered.
    const flushRunRefresh = (): void => {
      runRefreshTimer.current = null;
      runRefreshDeadline.current = null;
      const pending = runRefreshPendingRef.current;
      if (pending.size === 0) return;
      const workspaceIds = Array.from(pending);
      pending.clear();
      const currentActiveId = activeIdRef.current;
      for (const workspaceId of workspaceIds) {
        if (workspaceId === currentActiveId) {
          void refreshRunsFor(workspaceId);
        }
      }
    };

    // (Re)arm the coalescing timer: trailing-debounce by default, but never
    // later than the burst's max-wait deadline (set when the burst started).
    const armRunRefresh = (): void => {
      const now = Date.now();
      if (runRefreshDeadline.current === null) {
        runRefreshDeadline.current = now + RUN_REFRESH_MAX_WAIT_MS;
      }
      const delay = Math.max(
        0,
        Math.min(RUN_REFRESH_DEBOUNCE_MS, runRefreshDeadline.current - now),
      );
      if (runRefreshTimer.current !== null) {
        window.clearTimeout(runRefreshTimer.current);
      }
      runRefreshTimer.current = window.setTimeout(flushRunRefresh, delay);
    };

    return window.spark.orchestration.onEvent((event) => {
      if (!event.workspaceId || leavesRunListUnchanged(event)) return;
      // Record the affected workspace and (re)arm the trailing timer. The
      // active workspace's runs/counts still update — just batched into one
      // refresh per burst rather than one per event.
      runRefreshPendingRef.current.add(event.workspaceId);
      armRunRefresh();

      if (event.type === "run.status_updated" && event.runId) {
        const payload = event.payload as Record<string, unknown> | undefined;
        const status = payload?.status ?? payload?.nextStatus;
        if (status === "complete" || status === "failed" || status === "cancelled") {
          clearPreviewControl(event.runId);
        }
      }

      // A deletion can race with the orchestration runner still flushing the
      // run file; a delayed second pass picks up the settled state. We just
      // re-mark the workspace ~500ms later so the regular debounced flush
      // re-lists it once things have quiesced.
      if (event.type === "run.deleted") {
        if (event.runId) {
          tabsRef.current.closeRunsTabFor(event.runId);
          tabsRef.current.closeWorkerTerminalTabFor(event.runId);
          clearPreviewControl(event.runId);
          tabsRef.current.pruneDeletedRunTabsFromInactiveWorkspaces(event.runId);
          // Drop the chat tab too, so the active selection can't keep pointing
          // at a deleted run until the debounced refresh catches up. Unlike the
          // two calls above (which only mutate the active workspace's setTabs and
          // no-op for foreign runs), closeChatTabForRun writes the active
          // workspace's persisted closedChatRunIds set as a side-effect — so gate
          // it to the owning workspace, else a background workspace's deletion
          // leaks a dead id into the active workspace's dismissed-set.
          if (event.workspaceId === activeIdRef.current) {
            tabsRef.current.closeChatTabForRun(event.runId);
          }
          // The runs[] reconciliation only maintains the ACTIVE workspace's
          // remembered selection; scrub the dead id from every workspace's
          // restore map so switching into a background workspace can't
          // resurrect the deleted chat as its selection.
          for (const wsId of Object.keys(activeRunIdsByWorkspaceRef.current)) {
            if (activeRunIdsByWorkspaceRef.current[wsId] === event.runId) {
              activeRunIdsByWorkspaceRef.current[wsId] = null;
            }
          }
        }
        const deletedWorkspaceId = event.workspaceId;
        window.setTimeout(() => {
          runRefreshPendingRef.current.add(deletedWorkspaceId);
          armRunRefresh();
        }, 500);
      }

      // A spawn_terminals decision: Codara opened interactive terminals for
      // the user to drive. Each request gets a fresh numbered terminal tab
      // so it doesn't disturb whatever terminal layout the user already has.
      if (event.type === "spark.spawn_terminals") {
        if (processedSpawnTerminalEventsRef.current.has(event.id)) return;
        processedSpawnTerminalEventsRef.current.add(event.id);
        // Bound the dedup set so it can't grow forever over a long session.
        if (processedSpawnTerminalEventsRef.current.size > 500) {
          const ids = Array.from(processedSpawnTerminalEventsRef.current);
          processedSpawnTerminalEventsRef.current = new Set(ids.slice(ids.length - 250));
        }
        const payload = event.payload as
          | { terminals?: Array<{ command?: unknown; runtime?: unknown }> }
          | undefined;
        const spawnWorkspaceId = event.workspaceId;
        const cwd = workspacesRef.current.find(
          (w) => w.id === spawnWorkspaceId,
        )?.cwd;
        const specs = (payload?.terminals ?? [])
          .map((spec) => ({
            command: typeof spec.command === "string" ? spec.command : "",
            runtime: typeof spec.runtime === "string" ? spec.runtime : "",
          }))
          .filter((spec) => spec.command.length > 0);
        if (specs.length > 0) {
          if (spawnWorkspaceId && spawnWorkspaceId !== activeIdRef.current) {
            // Background run: don't drop its grid into the ACTIVE workspace's
            // tab store (that would land a cd'd-into-B terminal inside
            // workspace A and steal focus). Queue it; the replay effect spawns
            // it when this workspace is activated.
            const queue = pendingSpawnTerminalsRef.current.get(spawnWorkspaceId) ?? [];
            queue.push(...specs);
            pendingSpawnTerminalsRef.current.set(spawnWorkspaceId, queue);
          } else {
            window.setTimeout(() => {
              window.requestAnimationFrame(() => {
                tabsRef.current.newTerminalGrid(cwd, specs);
              });
            }, 0);
          }
        }
      }
    });
  }, [booted, refreshRunsFor]);

  // The event channel above only refreshes when orchestration APPENDS an
  // event. A live worker's activity readout (WorkerAttempt.runtimeActivity)
  // is deliberately event-less and in-memory (one journal append per tool
  // call would be spam), so a long worker turn can change it for minutes
  // without a single event. While any attempt is live, poll just those
  // readouts at 1Hz and patch them in. Polling listRuns here cloned every run
  // in the workspace each second, and the activity's updatedAt bump defeated
  // sameRunsList, so the whole app re-rendered every tick. Only runs whose
  // readout moved get a new object; every other run keeps its reference.
  useEffect(() => {
    if (!booted) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const workspaceId = activeIdRef.current;
      if (!workspaceId) return;
      const hasLiveAttempt = runsRef.current.some((run) =>
        run.workerAttempts.some((attempt) =>
          ["launching", "running", "finishing"].includes(attempt.status),
        ),
      );
      if (!hasLiveAttempt) return;
      void window.spark.orchestration
        .getLiveActivity(workspaceId)
        .then((live) => {
          if (activeIdRef.current !== workspaceId || live.length === 0) return;
          const byAttempt = new Map(live.map((item) => [item.attemptId, item]));
          setRuns((current) => {
            let changed = false;
            const next = current.map((run) => {
              const moved = run.workerAttempts.some((attempt) => {
                const item = byAttempt.get(attempt.id);
                return (
                  item !== undefined &&
                  (item.runtimeActivity !== attempt.runtimeActivity ||
                    item.runtimeActivityAt !== attempt.runtimeActivityAt)
                );
              });
              if (!moved) return run;
              changed = true;
              return {
                ...run,
                workerAttempts: run.workerAttempts.map((attempt) => {
                  const item = byAttempt.get(attempt.id);
                  return item
                    ? { ...attempt, runtimeActivity: item.runtimeActivity, runtimeActivityAt: item.runtimeActivityAt }
                    : attempt;
                }),
              };
            });
            return changed ? next : current;
          });
        })
        .catch(() => undefined);
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [booted]);

  // Replay any spawn-terminal specs queued for a workspace while it was in the
  // background. Runs whenever the active workspace changes (and once after
  // boot): if the now-active workspace has pending specs, drop them into its
  // tab store (which useTabs has already swapped to this workspace). The grid's
  // cwd is re-resolved from the live workspace list at replay time.
  useEffect(() => {
    if (!booted || !activeId) return;
    const queued = pendingSpawnTerminalsRef.current.get(activeId);
    if (!queued || queued.length === 0) return;
    pendingSpawnTerminalsRef.current.delete(activeId);
    const cwd = workspacesRef.current.find((w) => w.id === activeId)?.cwd;
    window.setTimeout(() => {
      window.requestAnimationFrame(() => {
        tabsRef.current.newTerminalGrid(cwd, queued);
      });
    }, 0);
  }, [activeId, booted]);

  // Clear the run-refresh debounce timer on unmount so a pending flush can't
  // fire into an unmounted tree.
  useEffect(() => {
    return () => {
      if (runRefreshTimer.current !== null) {
        window.clearTimeout(runRefreshTimer.current);
        runRefreshTimer.current = null;
      }
      runRefreshDeadline.current = null;
    };
  }, []);

  // Sibling components that receive a fresh RunState from an IPC mutation can
  // dispatch `spark:run-snapshot` to push it through immediately, instead of
  // waiting for the debounced refresh that the orchestration event channel
  // drives. Used by the chat-message undo flow so the undo pill disappears
  // the instant the IPC call resolves rather than after a 250ms listRuns
  // roundtrip.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ run?: RunState }>).detail;
      if (detail?.run) handleRunSnapshot(detail.run);
    };
    window.addEventListener("spark:run-snapshot", handler);
    return () => window.removeEventListener("spark:run-snapshot", handler);
  }, [handleRunSnapshot]);

  // ── Focus-after-away digest + markRunSeen finalization ─────────────────────
  //
  // The walk-away thesis: the user delegates, leaves, and comes back. On
  // window 'blur' we stamp when they left; on 'focus' we compute one
  // "While you were away" digest from the global feed and surface it instead
  // of letting unseen-complete runs silently flip seen. Showing the digest is
  // also where markRunSeen finishes its wiring: every done-unseen run in the
  // digest is acknowledged (seen=true) so the teal "done while you were
  // elsewhere" cues clear deliberately, not behind the user's back.
  const awayAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (!booted) return undefined;

    // Ignore sub-threshold focus flickers (e.g. a transient OS focus steal or
    // an alt-tab-and-back within the same glance) — "away" means the user
    // actually left for a beat, not every momentary blur.
    const AWAY_THRESHOLD_MS = 60_000;

    const managedRuns = () =>
      globalRuns.runsRef.current.filter(
        (run) => (!isHubOwnedRun(run) && !isBoardCardRun(run)) || run.status === "blocked",
      );
    const onBlur = () => {
      awayAtRef.current = Date.now();
      awayBaselineRef.current = captureAwayDigestBaseline(managedRuns());
    };
    const onFocus = () => {
      const awayAt = awayAtRef.current;
      awayAtRef.current = null;
      if (awayAt === null || Date.now() - awayAt < AWAY_THRESHOLD_MS) return;
      // Same cockpit rule as the rail dots: loom runs surface only while
      // blocked (clicks route to the Automations Hub); their per-pass
      // completions never enter done-unseen.
      const digest = buildAwayDigest(
        managedRuns(),
        awayBaselineRef.current,
        visibleRunIdForTab(tabsRef.current.activeTab),
      );
      if (digest.total === 0) return;
      setAwayDigest(digest);
      // Finish markRunSeen wiring: acknowledge every done-unseen run so the
      // OS/unseen cues clear once surfaced. Best-effort; refresh the global
      // feed afterward so the rail dots/switcher drop the teal immediately.
      for (const run of digest.doneUnseen) {
        window.spark.orchestration
          .markRunSeen({ runId: run.id })
          .then(() => globalRuns.refresh())
          .catch(() => {
            /* best-effort: a stale seen flag self-heals on the next focus */
          });
      }
    };

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
    // globalRuns.runsRef / refresh are stable refs; gate solely on booted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booted]);

  const visibleAttentionRunId = visibleRunIdForTab(tabs.activeTab);
  useEffect(() => {
    if (!visibleAttentionRunId) return;
    setAwayDigest((current) =>
      current ? pruneAwayDigest(current, visibleAttentionRunId) : current,
    );
  }, [visibleAttentionRunId]);

  // Visiting a workspace answers its rail dot. The teal done-unseen cue exists
  // to pull the user TO the workspace; once they have dwelt there a beat, its
  // finished-unseen chats are acknowledged even if each one was never opened —
  // otherwise a chat that completed in the background keeps the dot lit
  // forever for a user who never blurs the window long enough for the away
  // digest to sweep it.
  const activeDoneUnseenCount = useMemo(
    () =>
      globalRuns.runs.filter(
        (r) =>
          r.workspaceId === activeId &&
          !isHubOwnedRun(r) &&
          r.status === "complete" &&
          r.seen !== true,
      ).length,
    [globalRuns.runs, activeId],
  );
  useEffect(() => {
    if (!booted || !activeId || activeDoneUnseenCount === 0) return undefined;
    const workspaceId = activeId;
    const timer = window.setTimeout(() => {
      // An unfocused window is not "looking" — leave the cue for the digest.
      if (!document.hasFocus()) return;
      const pending = globalRuns.runsRef.current.filter(
        (r) =>
          r.workspaceId === workspaceId &&
          !isHubOwnedRun(r) &&
          r.status === "complete" &&
          r.seen !== true,
      );
      if (pending.length === 0) return;
      void Promise.allSettled(
        pending.map((run) => window.spark.orchestration.markRunSeen({ runId: run.id })),
      ).then(() => globalRuns.refresh());
    }, 2500);
    return () => window.clearTimeout(timer);
    // runsRef/refresh are stable; the unseen count re-arms the dwell timer
    // when a run finishes while this workspace is already active.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booted, activeId, activeDoneUnseenCount]);

  // Subscribe to renderer-side notification channels. The toast channel is
  // owned by <ToastHost/> below; this effect handles the embedded-sound
  // channel by synthesizing the kind's chime whenever main fires
  // "notification:sound". The main process has already filtered against
  // the user's preferences before sending — by the time we get here, the
  // user has the sound channel enabled, so we just play.
  useEffect(() => {
    const off = window.spark.notifications.onNotificationSound(({ kind }) => {
      playNotificationSound(kind);
    });
    return () => off();
  }, []);

  // Open the Automations Hub when main asks for it — fired by the tray menu's
  // "Open Automations" item and the global CommandOrControl+Shift+A
  // accelerator. tabsRef keeps the subscription stable across tab-state churn.
  useEffect(() => {
    const off = window.spark.windowControls.onOpenAutomations(() => {
      tabsRef.current.openAutomationsTab();
    });
    // Renderer-side twin of the same intent: surfaces without tab-store access
    // (the new-chat welcome's Automations row) broadcast this instead of prop
    // drilling through the chat stack.
    const onOpenTab = () => tabsRef.current.openAutomationsTab();
    window.addEventListener("spark:open-automations-tab", onOpenTab);
    return () => {
      off();
      window.removeEventListener("spark:open-automations-tab", onOpenTab);
    };
  }, []);

  // Main signals a quit is starting BEFORE it kills the PTYs (before-quit /
  // window-all-closed). Mark teardown so the pty:exit events that quit produces
  // don't deactivate running agents' restore pointers — otherwise the boot-once
  // resume is dropped and panes reopen as plain shells (the "resume only works
  // sometimes" bug). pagehide/beforeunload also set this, but on a Cmd+Q / tray
  // Quit the PTYs are killed while the renderer is still alive, before any
  // unload fires — so this earlier main-driven signal is what makes it reliable.
  useEffect(() => {
    const off = window.spark.app.onBeforeQuit?.(({ activeAgentPaneIds, authoritative }) => {
      markAppTearingDown();
      if (authoritative) {
        tabsRef.current.flushAgentSessionsNow(activeAgentPaneIds);
        return;
      }
      const active = new Set(activeAgentPaneIds);
      for (const [paneId, runtime] of paneRuntimeRef.current) {
        if (runtime.altScreenActive === true) active.add(paneId);
      }
      // The worker chip is a third independent liveness signal. It covers a
      // just-launched agent whose raw-stream watcher has not identified its
      // banner yet and a TUI that does not use the alternate screen.
      const collectLiveWorkers = (node: PaneNode): void => {
        if (node.kind === "leaf") {
          if (
            node.agentSession?.sessionId &&
            node.worker?.state === "running" &&
            node.worker.agentRunning !== false
          ) {
            active.add(node.paneId);
          }
          return;
        }
        collectLiveWorkers(node.a);
        collectLiveWorkers(node.b);
      };
      for (const tab of tabsRef.current.tabs) {
        if (tab.kind === "terminal") collectLiveWorkers(tab.root);
      }
      tabsRef.current.flushAgentSessionsNow(Array.from(active));
    });
    return () => off?.();
  }, []);

  // Live pane → session-identity updates from the SessionStart hook. This is
  // what keeps a pane's restore pointer tracking in-TUI `/resume` and `/clear`
  // — both swap the session id with no filesystem signal, so the discovery
  // capture below never sees them and the pointer would go stale until the
  // next boot's registry heal. Panes in hidden workspace layers miss this
  // write (setLeafAgentSession only reaches the active workspace); their
  // pointers heal from the registry at next mount instead.
  useEffect(() => {
    const off = window.spark.agentSession.onStarted?.((rec) => {
      const t = tabsRef.current;
      for (const tab of t.tabs) {
        if (tab.kind !== "terminal") continue;
        const leaf = findLeafByPaneId(tab.root, rec.paneId);
        if (!leaf) continue;
        const healed = mergeSessionStart(leaf.agentSession ?? null, rec);
        if (healed) {
          t.setLeafAgentSession(tab.id, rec.paneId, {
            ...healed,
            // Process tracking and the quit census override renderer liveness.
            active: rec.active !== undefined
              ? rec.active
              : paneRuntimeRef.current.get(rec.paneId)?.altScreenActive === true || healed.active === true,
          });
        }
        return;
      }
    });
    return () => off?.();
  }, []);

  // Theme the UI with the workspace's exact identity color. The frame lets
  // ThemeProvider stamp its palette first so our per-workspace accent remains
  // authoritative after a theme change.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      applyWorkspaceAccent(activeWorkspace?.color || "#2AA298");
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeWorkspace?.color, resolvedTheme]);

  // Open the unified in-app SettingsDialog when any part of the app
  // dispatches the `spark:open-settings` window event. Previously this
  // routed to a dedicated Settings BrowserWindow (still on disk under
  // src/renderer/settings); we fold both surfaces into the polished old
  // dialog so users only see one settings UI.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: unknown; anchor?: unknown } | undefined>).detail;
      const section = detail?.section;
      setSettingsInitialTab(isSettingsTab(section) ? section : undefined);
      setSettingsInitialAnchor(isSettingsTab(section) && typeof detail?.anchor === "string" ? detail.anchor : undefined);
      void loadSettingsDialog();
      setSettingsOpen(true);
    };
    window.addEventListener("spark:open-settings", handler);
    return () => window.removeEventListener("spark:open-settings", handler);
  }, []);

  // Mirror the workspaces list through a ref so the orchestration listener
  // doesn't re-subscribe on every workspace state change (which is often
  // — runs trigger updates).
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  useEffect(() => {
    setBrowserWorkspaceNames(workspaces.map((workspace) => [workspace.id, workspace.name] as const));
  }, [workspaces]);

  // When the orchestration runner emits `launch_requested`, the worker is
  // being launched and is waiting for a renderer-side PTY at sessionId =
  // attemptId. Cora workers live in one run-scoped terminal tab titled
  // "workers" instead of claiming arbitrary user shells. The tab stays mounted
  // across chat switches so PTYs continue running, but the tab strip only
  // reveals it while its run is the active chat.
  //
  // Deliberately NOT `envelope_prepared`: that one fires when the prompt is
  // written to disk (attempt status prompt_ready), which can precede the launch
  // by a whole manager turn — or forever, if the run pauses first. It opened a
  // worker terminal for an agent that did not exist, and the user went looking
  // for the agent and found an empty shell (run-ms9ikoef-mnucvq).
  // `launch_requested` is emitted inside launchWorkerAttempt in the same commit
  // that flips the attempt to "launching", so a CLI worker's pane (whose
  // creation drives the actual pty:spawn) materializes right at launch. Pi
  // attempts skip this path entirely — see the harness gate below.
  useEffect(() => {
    if (!booted) return;

    const handleLaunchRequested = async (event: SparkEvent) => {
      if (event.type !== "worker_attempt.launch_requested") return;
      if (!event.runId || !event.workerTaskId || !event.attemptId) return;
      if (!event.workspaceId) return;
      // Loom workers: main owns their pty (direct-worker.ts) and the
      // Automations Hub renders them — never open a workers terminal tab.
      // Payload check is synchronous; a missing stamp falls through (fail-open
      // to the visible tab rather than an invisible worker).
      const payload = event.payload as Record<string, unknown> | undefined;
      if (payload?.automationId || payload?.workflow) return;

      // A useTabs instance only owns the workspace currently loaded into its
      // live store. A worker event for a background workspace must not create
      // its pane in whichever project happens to be on screen; the durable
      // reconciliation effect below will attach it when that workspace is
      // selected.
      if (tabsRef.current.tabsWorkspaceId !== event.workspaceId) return;

      const ws = workspacesRef.current.find((w) => w.id === event.workspaceId);
      if (!ws) return;
      const workspaceCwd = ws.cwd;

      // Pull the task/attempt metadata that names the pane header (title,
      // runtime, attempt ordinal). Best-effort — the header is decoration; the
      // PTY claim itself doesn't depend on it.
      let runtime: "claude" | "codex" | "grok" | undefined;
      let title: string | undefined;
      let attemptOrdinal: number | undefined;
      let nativeCodexProfileId =
        typeof event.payload?.nativeCodexProfileId === "string"
          ? event.payload.nativeCodexProfileId
          : undefined;
      let nativeClaudeProfileId =
        typeof event.payload?.nativeClaudeProfileId === "string"
          ? event.payload.nativeClaudeProfileId
          : undefined;
      let nativeGrokProfileId =
        typeof event.payload?.nativeGrokProfileId === "string"
          ? event.payload.nativeGrokProfileId
          : undefined;
      let harness: "pi" | "cli" | undefined;
      let startedAt: string | undefined;
      let model: string | undefined;
      try {
        const run = await window.spark.orchestration.getRun(event.runId);
        const task = run?.workerTasks.find((item) => item.id === event.workerTaskId);
        if (
          task?.runtimePreference === "claude" ||
          task?.runtimePreference === "codex" ||
          task?.runtimePreference === "grok"
        ) {
          runtime = task.runtimePreference;
        }
        title = task?.title;
        const attempt = run?.workerAttempts.find((item) => item.id === event.attemptId);
        attemptOrdinal = attempt?.attemptNumber;
        nativeCodexProfileId = attempt?.nativeCodexProfileId;
        nativeClaudeProfileId = attempt?.nativeClaudeProfileId;
        nativeGrokProfileId = attempt?.nativeGrokProfileId;
        harness = workerHarnessFromCommand(attempt?.command);
        startedAt = attempt?.startedAt;
        // The attempt's resolved model beats the task's hint: the planner's
        // hint is a request, and the spawn path may coerce it onto the roster.
        model = attempt?.model ?? task?.modelHint;
      } catch {
        /* header metadata is decorative */
      }

      // getRun is asynchronous. The user may have switched workspaces while
      // it was in flight, so repeat the ownership gate immediately before the
      // tab mutation.
      if (tabsRef.current.tabsWorkspaceId !== event.workspaceId) return;

      const workerMeta = {
        runtime,
        nativeCodexProfileId,
        nativeClaudeProfileId,
        nativeGrokProfileId,
        runId: event.runId,
        workerTaskId: event.workerTaskId,
        attemptId: event.attemptId,
        source: "spark" as const,
        state: "running" as const,
        title,
        attemptOrdinal,
        harness,
        model,
        startedAt,
      };

      const t = tabsRef.current;
      if (!t) return;
      // Pi-harness workers run in-process over RPC; main creates their display
      // pty a beat AFTER this launch event, so a pane materialized here would
      // have nothing to attach to yet. The 1s reconcile loop below owns Pi
      // panes instead: it waits for pty.exists(attemptId) and attaches then.
      if (harness === "pi") return;
      // ensureWorkerTerminalTab activates a newly materialized pane itself; a
      // repeat event for an existing pane must not steal the user's selection.
      const tabId = t.ensureWorkerTerminalTab(event.runId, workspaceCwd, event.attemptId, workerMeta, {
        focus: false,
      });
      t.setLeafCwd(tabId, event.attemptId, workspaceCwd);
    };

    // Keep successful worker evidence inspectable, but close failed worker
    // panes immediately. The run transcript owns the durable error + retry
    // lineage; a dead red terminal only looks like a provider is still live.
    const handleAttemptFinished = (event: SparkEvent) => {
      if (event.type !== "worker_attempt.finished") return;
      const attemptId = event.attemptId;
      if (!attemptId) return;
      finishedWorkerAttemptsRef.current.add(attemptId);
      if (finishedWorkerAttemptsRef.current.size > 1_000) {
        const ids = Array.from(finishedWorkerAttemptsRef.current);
        finishedWorkerAttemptsRef.current = new Set(ids.slice(ids.length - 500));
      }
      const payload = event.payload as Record<string, unknown> | undefined;
      const exitCode = typeof payload?.exitCode === "number" ? payload.exitCode : 0;
      const failed =
        exitCode !== 0 ||
        (typeof payload?.error === "string" && payload.error.length > 0);
      // Kill by durable attempt id even if renderer tab metadata was lost
      // during reload. The run transcript still owns the failure, and the
      // tombstone above prevents the reconciliation loop from respawning it.
      if (failed) {
        void window.spark.pty.dispose(attemptId).catch(() => undefined);
      }
      const t = tabsRef.current;
      if (!t) return;
      for (const tab of t.tabs) {
        if (tab.kind !== "terminal") continue;
        const leaf = findLeafByPaneId(tab.root, attemptId);
        if (leaf) {
          if (failed) {
            t.closeTerminalPane(tab.id, attemptId);
            return;
          }
          const prior = leaf.worker;
          t.setLeafWorker(tab.id, attemptId, {
            runtime: prior?.runtime,
            runId: event.runId ?? prior?.runId ?? "",
            workerTaskId: event.workerTaskId ?? prior?.workerTaskId ?? "",
            attemptId,
            source: "spark",
            state: "done",
            agentRunning: prior?.agentRunning,
            title: prior?.title,
            attemptOrdinal: prior?.attemptOrdinal,
            harness: prior?.harness,
            // The header names the MODEL and falls back to the harness only
            // when it has none; rebuilding the worker without it renamed every
            // finished pane back to "Pi · Claude". runtimeState carries the
            // finish through as well: an attempt that reached here without
            // error ended cleanly, and "done" is what keeps a late pty exit
            // from finding an unsettled worker to brand.
            model: prior?.model,
            runtimeState: "done",
            startedAt: prior?.startedAt,
          });
          return;
        }
      }
      // Not in the active workspace's store: the attempt's pane may live in a
      // mounted-but-hidden workspace's frozen layout. Apply the same cleanup
      // there, or switching back would restore a failed pane verbatim with its
      // chip stuck on "running" — the attempt is terminal and tombstoned, so
      // no reconcile pass ever heals it.
      const hidden = t.findTerminalPaneInInactiveWorkspaces(attemptId);
      if (!hidden) return;
      if (failed) {
        t.closeTerminalPaneInWorkspace(hidden.workspaceId, hidden.tabId, attemptId);
        return;
      }
      t.updateLeafWorkerInWorkspace(hidden.workspaceId, hidden.tabId, attemptId, (prior) => ({
        runtime: prior?.runtime,
        runId: event.runId ?? prior?.runId ?? "",
        workerTaskId: event.workerTaskId ?? prior?.workerTaskId ?? "",
        attemptId,
        source: "spark",
        state: "done",
        agentRunning: prior?.agentRunning,
        title: prior?.title,
        attemptOrdinal: prior?.attemptOrdinal,
        harness: prior?.harness,
        // Same identity + settled-state carry as the active-workspace branch
        // above: a hidden pane must come back named and calm, not crashed.
        model: prior?.model,
        runtimeState: "done",
        startedAt: prior?.startedAt,
      }));
    };

    return window.spark.orchestration.onEvent((event) => {
      void handleLaunchRequested(event);
      handleAttemptFinished(event);
    });
  }, [booted]);

  // Worker panes used to be edge-triggered: the renderer had exactly one
  // chance to hear the launch event. If that event landed before this
  // subscription mounted, during renderer reload, or while the worker's
  // workspace was in the background, no pane existed to call pty:spawn and main
  // eventually timed the worker out. Reconcile the durable run snapshot itself:
  // every LAUNCHED attempt gets a pane whether or not its PTY exists yet.
  // TerminalPane then creates a missing PTY or attaches to a main-owned one,
  // making the launch level-triggered instead of a one-shot renderer event.
  useEffect(() => {
    if (!booted || !activeId) return;

    const workspaceId = activeId;

    let disposed = false;
    let reconciling = false;
    // Last worker literal handed to useTabs per attempt. Re-passing the SAME
    // reference on a no-change tick lets setLeafField's Object.is bail without
    // even reaching the shallow meta compare.
    const workerMetaByAttempt = new Map<string, TerminalLeafWorker>();
    const reconcile = async () => {
      if (reconciling) return;
      if (document.visibilityState !== "visible") return;
      reconciling = true;
      try {
        // Read runs through the ref: a `runs` dep would tear down and re-arm
        // this interval (plus run an extra immediate reconcile) on every 1s
        // refresh, even when nothing changed.
        // Launched only. "preparing"/"prompt_ready" mean a prompt on disk and
        // no process: they own no pty to attach to and may never launch at all,
        // so a pane for one is an empty shell wearing a worker's name. The
        // statuses here are the same ones deriveComposerWorkerActivity calls
        // live, so the chip, the rows and the terminal agree on what exists.
        const liveAttempts = runsRef.current.flatMap((run) =>
          run.workerAttempts
            .filter((attempt) =>
              ["launching", "running", "finishing"].includes(attempt.status),
            )
            .map((attempt) => ({ run, attempt })),
        );
        await Promise.all(
          liveAttempts.map(async ({ run, attempt }) => {
            // Loom/direct automation workers have their own durable Workers
            // surface and must never materialize as chat-owned terminal tabs.
            if (isHubOwnedRun(run) || run.workspaceId !== workspaceId) return;
            if (finishedWorkerAttemptsRef.current.has(attempt.id)) return;
            // A Pi-harness worker runs in-process over RPC; MAIN owns its
            // display pty (ensurePiWorkerDisplayPty in run-store) and the pane
            // only ever ATTACHES to that session (TerminalStack hands pi
            // leaves a fail-closed shell, so pane creation cannot spawn one).
            // Gate on the session actually existing: a stale "running" attempt
            // whose session is gone (boot recovery, killed display) must not
            // materialize a pane that has nothing to attach to.
            if (workerHarnessFromCommand(attempt.command) === "pi") {
              const hasDisplaySession = await window.spark.pty
                .exists(attempt.id)
                .catch(() => false);
              if (!hasDisplaySession) return;
            }

            if (disposed) return;
            if (tabsRef.current.tabsWorkspaceId !== workspaceId) return;

            const task = run.workerTasks.find((item) => item.id === attempt.workerTaskId);
            const runtime =
              attempt.runtime === "claude" || attempt.runtime === "codex" || attempt.runtime === "grok"
                ? attempt.runtime
                : task?.runtimePreference === "claude" ||
                    task?.runtimePreference === "codex" ||
                    task?.runtimePreference === "grok"
                  ? task.runtimePreference
                  : undefined;
            const snapshotCwd = run.settingsSnapshot?.workspaceCwd;
            const cwd =
              attempt.cwd ||
              (typeof snapshotCwd === "string" ? snapshotCwd : undefined) ||
              workspacesRef.current.find((workspace) => workspace.id === workspaceId)?.cwd;
            const candidateMeta: TerminalLeafWorker = {
              runtime,
              nativeCodexProfileId: attempt.nativeCodexProfileId,
              nativeClaudeProfileId: attempt.nativeClaudeProfileId,
              nativeGrokProfileId: attempt.nativeGrokProfileId,
              runId: run.id,
              workerTaskId: attempt.workerTaskId,
              attemptId: attempt.id,
              source: "spark",
              state: "running",
              runtimeState: attempt.runtimeState,
              title: task?.title,
              attemptOrdinal: attempt.attemptNumber,
              harness: workerHarnessFromCommand(attempt.command),
              model: attempt.model ?? task?.modelHint,
              startedAt: attempt.startedAt,
            };
            const cached = workerMetaByAttempt.get(attempt.id);
            const workerMeta =
              cached && sameWorkerMeta(cached, candidateMeta) ? cached : candidateMeta;
            workerMetaByAttempt.set(attempt.id, workerMeta);
            const tabId = tabsRef.current.ensureWorkerTerminalTab(
              run.id,
              cwd,
              attempt.id,
              workerMeta,
              // Level-triggered re-ensures run every second; they must never
              // move the user's pane selection. (A pane the loop MATERIALIZES
              // still activates — creation, not re-ensure, drives focus, and
              // pane creation is also what drives pty:spawn.)
              { focus: false, activate: false },
            );
            if (cwd) tabsRef.current.setLeafCwd(tabId, attempt.id, cwd);
          }),
        );
        // The cache only serves live attempts; without pruning it would grow
        // by one entry per attempt for the lifetime of the effect.
        if (workerMetaByAttempt.size > liveAttempts.length) {
          const live = new Set(liveAttempts.map(({ attempt }) => attempt.id));
          for (const id of workerMetaByAttempt.keys()) {
            if (!live.has(id)) workerMetaByAttempt.delete(id);
          }
        }
      } finally {
        reconciling = false;
      }
    };

    void reconcile();
    const interval = window.setInterval(() => void reconcile(), 1_000);
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, [booted, activeId]);

  // Apply both live daemon events and level-triggered snapshots through one
  // idempotent path. Cold hydration intentionally strips transient worker
  // metadata, so a known-active durable session is the one safe case where a
  // main-process state may recreate the manual chip instead of merely updating
  // an existing one.
  const reconcileTerminalAgentState = useCallback((payload: TerminalAgentStatePayload) => {
    if (payload?.workspaceId && payload.paneId && payload.state) {
      // Background work (subagents, shells after the turn) is work too.
      setTerminalPaneWorking(
        payload.workspaceId,
        payload.paneId,
        runtimeStateIsBusy(payload.state),
      );
      // An identified CLI in any state but "done" is an agent session the
      // workspace holds; a pane back at a plain shell reports runtime null.
      setTerminalPaneAgent(
        payload.workspaceId,
        payload.paneId,
        payload.runtime !== null && payload.state !== "done",
      );
    }
    if (!payload?.tabId || !payload.paneId || !payload.state) return;
    const t = tabsRef.current;
    const targetWorkspaceId = payload.workspaceId ?? t.tabsWorkspaceId;
    if (!targetWorkspaceId) return;

    // Only inspect the active in-memory layer for mint authority. Hidden
    // workspace caches still receive updates to existing workers through
    // updateLeafWorkerInWorkspace, but cannot accidentally resurrect one from
    // a stale daemon event. They reconcile when their layer mounts.
    const activeTab =
      targetWorkspaceId === t.tabsWorkspaceId
        ? t.tabs.find((item) => item.id === payload.tabId && item.kind === "terminal")
        : null;
    const activeLeaf =
      activeTab?.kind === "terminal"
        ? findLeafByPaneId(activeTab.root, payload.paneId)
        : null;
    const sessionRuntime = activeLeaf?.agentSession?.active
      ? activeLeaf.agentSession.runtime
      : null;
    const canRehydrateManualWorker =
      payload.state !== "done" &&
      sessionRuntime !== null &&
      (payload.runtime === null || payload.runtime === sessionRuntime);

    t.updateLeafWorkerInWorkspace(
      targetWorkspaceId,
      payload.tabId,
      payload.paneId,
      (existing) => {
        if (!existing) {
          if (!canRehydrateManualWorker || !sessionRuntime) return existing;
          return {
            runtime: payload.runtime ?? sessionRuntime,
            runId: "manual",
            workerTaskId: `manual-${payload.paneId}`,
            attemptId: payload.paneId,
            source: "manual",
            state: "running",
            agentRunning: true,
            runtimeState: payload.state,
          };
        }
        return applyTerminalAgentState(existing, payload.state, {
          runtime: payload.runtime,
          paneId: payload.paneId,
          runtimeFromScreen: payload.runtimeFromScreen,
        });
      },
    );
  }, [setTerminalPaneWorking, setTerminalPaneAgent]);

  // ── Terminal-agent notifications (manual claude/codex panes) ──────────────
  //
  // The main-process watcher (terminal-agent-notify.ts) taps the raw pty
  // streams of user-facing terminal panes and alerts when a Claude/Codex CLI
  // finishes a turn or stops for permission while the user isn't
  // looking at that tab. The renderer owns three pieces of the loop:
  //
  //   1. The pane registry — which pty sessions are user terminal panes, and
  //      which workspace/tab each lives in (for routing the click back).
  //      Cora-orchestrated worker panes register excluded: run-store events
  //      already alert for those.
  //   2. The active context — which workspace + tab + split pane is selected,
  //      so main can suppress only the terminal that can currently receive
  //      input (a sibling permission prompt should still get attention).
  //   3. Click navigation — native-notification and toast clicks both land
  //      in focusTerminalTarget, which switches workspace if needed (queue +
  //      replay, same pattern as pendingSpawnTerminalsRef) and then activates
  //      the tab + pane.
  useEffect(() => {
    if (!booted) return;
    const layouts = [
      ...tabs.inactiveWorkspaceLayouts,
      ...(tabs.tabsWorkspaceId ? [{ workspaceId: tabs.tabsWorkspaceId, tabs: tabs.tabs }] : []),
    ];
    for (const layout of layouts) {
      const workspaceId = layout.workspaceId;
      const panes: Array<{
        paneId: string;
        tabId: string;
        tabTitle: string;
        excluded: boolean;
        catchUpSession?: Pick<TerminalAgentSession, "runtime" | "sessionId">;
        runtimeHint?: "claude" | "codex" | "grok" | "pi" | "antigravity" | null;
      }> = [];
      for (const tab of layout.tabs) {
        if (tab.kind !== "terminal") continue;
        const workersTab = tab.scope?.kind === "workers";
        forEachTerminalLeaf(tab.root, (leaf) => {
          const session = leaf.agentSession;
          const attached = session && (session.active || leaf.hibernation || leaf.bootResume || leaf.autorun ||
            (leaf.worker?.runtime === session.runtime && leaf.worker.agentRunning !== false && leaf.worker.state !== "done"));
          panes.push({
            paneId: leaf.paneId,
            tabId: tab.id,
            tabTitle: tab.title,
            catchUpSession: attached ? { runtime: session.runtime, sessionId: session.sessionId } : undefined,
            // Cora-spawned worker panes are excluded from terminal-agent alerts
            // for their WHOLE lifetime, not just while state==="running". The
            // run-store lifecycle already alerts these workers; the pty tap must
            // never speak for them. The old state gate leaked at TEARDOWN: state
            // leaves "running" (worker_attempt.finished flips it to "done") while
            // the CLI is still painting its exit / a lingering permission prompt,
            // so the pane became watched and that boot/exit prompt matched the
            // broad "blocked" patterns → a bogus "needs you" toast for a prompt
            // nobody had to answer. `leaf.worker.source` is never cleared to null
            // once set to "spark" (only manual chips clear; spark panes keep their
            // metadata with agentRunning:false), so this covers the pane until it
            // is closed.
            //
            // Reachability: `source:"spark"` panes are created inside a
            // workers-scoped tab (ensureWorkerTerminalTab), already covered by the
            // `workersTab` clause. The spark clause therefore only bites once such
            // a pane is DETACHED/moved into a plain tab (detachTerminalPaneToNewTab
            // / moveTerminalPane carry the worker meta across). No chip regression
            // for the orchestration lifecycle: a running spark pane was ALREADY not
            // fed by this tap; its chip comes from the run-store worker lifecycle
            // (worker_attempt.* → setLeafWorker) and the renderer visible-buffer
            // poller, both independent of `excluded`.
            //
            // Known trade-off (accepted): if a user DETACHES a done worker pane and
            // manually runs `claude`/`codex` in it, that reused session no longer
            // fires done/blocked toasts and — while the pane is hidden — its chip
            // runtimeState can go stale (the notifier tap was the only hidden-pane
            // writer; teardown via alt-screen exit still clears it). This is a rare
            // path and the bogus-alert fix is worth it; if it ever needs alerts,
            // clear leaf.worker on detach so the pane reads as a plain terminal.
            excluded: workersTab || leaf.worker?.source === "spark",
            runtimeHint:
              leaf.agentSession?.active === true
                ? leaf.agentSession.runtime
                : leaf.worker?.agentRunning !== false &&
                    (leaf.worker?.runtime === "claude" || leaf.worker?.runtime === "codex")
                  ? leaf.worker.runtime
                  : null,
          });
        });
      }
      // Prune activity-spin entries for panes that closed while this workspace
      // was hidden: a pane removed off-screen never gets a clearing state event,
      // so drop any tracked paneId no longer in the live pane list. Same
      // same-object-when-unchanged discipline as the notifier effect.
      const livePaneIds = new Set(panes.map((p) => p.paneId));
      const pruneClosedPanes = (current: Record<string, Record<string, true>>) => {
        const ws = current[workspaceId];
        if (!ws) return current;
        const kept: Record<string, true> = {};
        let changed = false;
        for (const paneId of Object.keys(ws)) {
          if (livePaneIds.has(paneId)) kept[paneId] = true;
          else changed = true;
        }
        if (!changed) return current;
        if (Object.keys(kept).length === 0) {
          const { [workspaceId]: _droppedWs, ...restWorkspaces } = current;
          return restWorkspaces;
        }
        return { ...current, [workspaceId]: kept };
      };
      setTerminalWorking(pruneClosedPanes);
      setTerminalAgents(pruneClosedPanes);
      // Optional chaining: during dev HMR the renderer can be newer than the
      // preload of a long-lived instance; degrade to no-op instead of throwing
      // inside the effect.
      const workspaceName = workspaces.find((w) => w.id === workspaceId)?.name ?? "";
      window.spark.terminalNotify
        ?.sync?.({ workspaceId, workspaceName, panes })
        ?.then((states) => {
          for (const state of states ?? []) reconcileTerminalAgentState(state);
        })
        ?.catch(() => {
          /* registry sync is best-effort; the next layout change retries */
        });
    }
  }, [booted, tabs.tabs, tabs.tabsWorkspaceId, tabs.inactiveWorkspaceLayouts, workspaces, reconcileTerminalAgentState]);

  useEffect(() => {
    if (!booted) return;
    // Report the unified attention snapshot — window focus plus the
    // (workspace, tab, run, pane) the user is looking at — so the notify
    // policy can suppress alerts for the surface already on screen. The
    // (workspace, tab) pair comes from the tabs state itself so it stays
    // internally consistent even on the one render where a workspace switch
    // has flipped activeId but tabs still hold the previous layout.
    const activeTab = tabs.tabs.find((t) => t.id === tabs.activeId);
    const send = () => {
      window.spark.ui
        .setAttention?.({
          focused: document.hasFocus(),
          workspaceId: tabs.tabsWorkspaceId,
          tabId: tabs.activeId,
          runId: visibleRunIdForTab(activeTab),
          paneId: activeTab?.kind === "terminal" ? activeTab.activePaneId : null,
          zoomedPaneId: activeTab?.kind === "terminal" ? (activeTab.zoomedPaneId ?? null) : null,
        })
        ?.catch(() => {
          /* suppression context is best-effort */
        });
    };
    send();
    // Re-send on focus/blur so the `focused` bit tracks alt-tab (main also
    // queries live window focus; this keeps the snapshot honest).
    window.addEventListener("focus", send);
    window.addEventListener("blur", send);
    return () => {
      window.removeEventListener("focus", send);
      window.removeEventListener("blur", send);
    };
  }, [booted, tabs.tabs, tabs.tabsWorkspaceId, tabs.activeId]);

  // ── Terminal-agent attention (rail dot) ─────────────────────────────────
  useEffect(() => {
    const off = window.spark.terminalNotify?.onAttention?.((payload) => {
      const target = payload?.target;
      if (!target?.workspaceId || !target.tabId || !target.paneId) return;
      setTerminalAttention((current) => ({
        ...current,
        [target.workspaceId]: {
          ...(current[target.workspaceId] ?? {}),
          [target.paneId]: { tabId: target.tabId, kind: payload.kind },
        },
      }));
    });
    return () => off?.();
  }, []);

  // ── Terminal-agent live chip state (focus-independent) ──────────────────
  // The main-process notifier derives working/blocked/idle/done turn boundaries
  // from the RAW pty stream, so this fires even while the pane is hidden/
  // unfocused — exactly when the renderer's own visible-buffer poller is frozen
  // and the chip would otherwise stay stuck on "working". We write the state
  // onto the matching leaf.worker.runtimeState. Live IPC is the fast path;
  // snapshot reconciliation makes the channel level-triggered so a renderer
  // restart cannot permanently miss an already-working transition.
  useEffect(() => {
    if (!booted) return;
    const off = window.spark.terminalNotify?.onState?.(reconcileTerminalAgentState);
    let disposed = false;
    const reconcile = () => {
      void window.spark.terminalNotify
        ?.snapshot?.()
        ?.then((states) => {
          if (disposed) return;
          for (const state of states ?? []) reconcileTerminalAgentState(state);
        })
        ?.catch(() => {
          /* daemon reconciliation is best-effort; the next tick retries */
        });
    };
    reconcile();
    // Skip ticks while the window is hidden — the live onState channel above
    // keeps delivering transitions either way, and a hidden window has no chip
    // to correct. Returning to visible reconciles immediately so anything the
    // renderer missed is repaired before the user reads the tabs.
    const interval = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      reconcile();
    }, 1_500);
    const onVisibility = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
      off?.();
    };
  }, [booted, reconcileTerminalAgentState]);

  // Attention is "seen" once the user lands on the pane's tab — also prune
  // entries whose tab no longer exists so a closed tab can't pin the dot
  // forever. Reads tabsRef so the focus listener below can reuse it.
  const clearSeenTerminalAttention = useCallback(() => {
    const t = tabsRef.current;
    const wsId = t.tabsWorkspaceId;
    if (!wsId) return;
    const liveTabIds = new Set(t.tabs.map((tab) => tab.id));
    setTerminalAttention(
      (current) => clearSeenAttention(current, wsId, t.activeId, liveTabIds) as typeof current,
    );
  }, []);

  useEffect(() => {
    clearSeenTerminalAttention();
  }, [tabs.tabsWorkspaceId, tabs.activeId, tabs.tabs, clearSeenTerminalAttention]);

  // An alert can fire for the very tab the user has open in an UNFOCUSED
  // window (not watching by the suppression rule). Landing back on the
  // window means they see the pane — clear it then too.
  useEffect(() => {
    window.addEventListener("focus", clearSeenTerminalAttention);
    return () => window.removeEventListener("focus", clearSeenTerminalAttention);
  }, [clearSeenTerminalAttention]);

  const pendingFocusTerminalRef = useRef<TerminalAgentTarget | null>(null);

  const applyTerminalFocus = useCallback((target: TerminalAgentTarget) => {
    const t = tabsRef.current;
    let tab: TerminalTab | undefined;
    const byId = t.tabs.find((item) => item.id === target.tabId);
    if (byId?.kind === "terminal" && findLeafByPaneId(byId.root, target.paneId)) {
      tab = byId;
    } else {
      // The pane may have been dragged to a different tab (or its tab
      // closed) after the alert fired — locate it by paneId instead.
      tab = t.tabs.find(
        (item): item is TerminalTab =>
          item.kind === "terminal" && findLeafByPaneId(item.root, target.paneId) !== null,
      );
    }
    if (!tab) {
      // Callers check the pane exists first; this covers one closed in the
      // render between that check and a cross-workspace switch landing.
      emitLocalToast("That pane was closed", "Opened its workspace instead.", "warning");
      return;
    }
    t.setActiveTab(tab.id);
    // Behind the tab's zoom the pane is display:none and would take the
    // keyboard out of sight, so the zoom moves to it.
    if (tab.zoomedPaneId && tab.zoomedPaneId !== target.paneId) {
      t.toggleTerminalPaneZoom(tab.id, target.paneId);
    }
    t.setActiveTerminalPane(tab.id, target.paneId);
  }, []);

  const focusTerminalTarget = useCallback(
    (target: TerminalAgentTarget) => {
      if (!target?.workspaceId || !target.paneId) return;
      if (activeIdRef.current !== target.workspaceId) {
        if (!workspacesRef.current.some((w) => w.id === target.workspaceId)) return;
        // Cross-workspace: switch first; the replay effect below applies the
        // tab/pane focus once useTabs has swapped in that workspace's layout.
        pendingFocusTerminalRef.current = target;
        setActiveId(target.workspaceId);
        return;
      }
      if (tabsRef.current.tabsWorkspaceId !== target.workspaceId) {
        // The workspace is already active but the tabs swap is still in
        // flight (one-render lag after a switch) — queue for the replay
        // effect instead of poking the previous workspace's layout.
        pendingFocusTerminalRef.current = target;
        return;
      }
      applyTerminalFocus(target);
    },
    [applyTerminalFocus],
  );

  // Replay a queued cross-workspace focus once the target workspace's tab
  // layout is actually loaded (tabsWorkspaceId catches up with activeId one
  // render after a switch). setTimeout + rAF mirrors the spawn-terminal
  // replay above and lets the swap commit paint before we move focus.
  useEffect(() => {
    if (!booted) return;
    const pending = pendingFocusTerminalRef.current;
    if (!pending || pending.workspaceId !== tabs.tabsWorkspaceId) return;
    pendingFocusTerminalRef.current = null;
    window.setTimeout(() => {
      window.requestAnimationFrame(() => {
        applyTerminalFocus(pending);
      });
    }, 0);
  }, [booted, tabs.tabsWorkspaceId, applyTerminalFocus]);

  const handleActivateWorkspace = useCallback((id: string) => {
    pendingCrossWorkspaceRunSelectionRef.current = null;
    runSelectionGenerationRef.current += 1;
    const currentWorkspaceId = activeIdRef.current;
    if (currentWorkspaceId) {
      activeRunIdsByWorkspaceRef.current[currentWorkspaceId] = activeRunIdRef.current;
    }
    activeIdRef.current = id;
    setActiveId(id);
  }, []);

  // Teammate-push notification click: switch to the workspace and put its
  // Source Control section on screen. The "graph" section may sit on either
  // rail, be collapsed, or be hidden along with its whole rail (or, in the
  // compact workbench, not be the one rail currently shown) — undo all three.
  const compactWorkbenchRef = useRef(compactWorkbench);
  compactWorkbenchRef.current = compactWorkbench;
  const openWorkspacePanel = useCallback(
    (workspaceId: string, panel?: "git" | "notifications") => {
      if (!workspacesRef.current.some((workspace) => workspace.id === workspaceId)) return;
      if (activeIdRef.current !== workspaceId) handleActivateWorkspace(workspaceId);
      if (panel === "notifications") openNotificationCenter();
      if (panel !== "git") return;
      const side: PanelSide = panelsRef.current.sections.left.includes("graph")
        ? "left"
        : "right";
      if (compactWorkbenchRef.current) setCompactPanel(side);
      else if (side === "left") setShowLeft(true);
      else setShowRight(true);
      panelsRef.current.revealSection("graph");
    },
    [handleActivateWorkspace],
  );

  // Automation notification click: the automation's own workspace, its
  // Automations hub, and in it the workflow run the alert names or else the
  // automation itself. The hub tab belongs to the workspace's layout, so a
  // switch queues the landing until that layout is loaded.
  const pendingAutomationTargetRef = useRef<AutomationTarget | null>(null);
  const applyAutomationTarget = useCallback(
    (target: AutomationTarget) => {
      const runId = target.runId;
      if (runId) {
        setAwayDigest((current) => (current ? pruneAwayDigest(current, runId) : current));
      }
      const run = runId ? globalRuns.runsRef.current.find((r) => r.id === runId) : undefined;
      const automationId = target.jobId || run?.automationId;
      if (run?.workflow) requestWorkflowRunFocus(run.id);
      else if (automationId) requestAutomationFocus(automationId);
      tabsRef.current.openAutomationsTab();
    },
    [globalRuns.runsRef],
  );
  const openAutomationTarget = useCallback(
    (target: AutomationTarget) => {
      const workspaceId = target.workspaceId ?? activeIdRef.current;
      if (!workspaceId || !workspacesRef.current.some((w) => w.id === workspaceId)) return;
      if (activeIdRef.current !== workspaceId || tabsRef.current.tabsWorkspaceId !== workspaceId) {
        pendingAutomationTargetRef.current = { ...target, workspaceId };
        if (activeIdRef.current !== workspaceId) handleActivateWorkspace(workspaceId);
        return;
      }
      pendingAutomationTargetRef.current = null;
      applyAutomationTarget(target);
    },
    [applyAutomationTarget, handleActivateWorkspace],
  );
  useEffect(() => {
    if (!booted) return;
    const pending = pendingAutomationTargetRef.current;
    if (!pending) return;
    if (pending.workspaceId !== activeId) {
      pendingAutomationTargetRef.current = null;
      return;
    }
    if (pending.workspaceId !== tabs.tabsWorkspaceId) return;
    pendingAutomationTargetRef.current = null;
    applyAutomationTarget(pending);
  }, [booted, activeId, tabs.tabsWorkspaceId, applyAutomationTarget]);

  // Whether a notification's target still exists, so the center can show a
  // closed pane or deleted run as gone and a click can land on its workspace
  // instead of doing nothing. The id sets are keyed on their contents, so the
  // callback (and the memoized chrome holding it) changes only when a
  // workspace, run or pane actually comes or goes.
  const notifyWorkspaceIdsKey = workspaces.map((w) => w.id).join("\n");
  const notifyWorkspaceIds = useMemo(
    () => new Set(notifyWorkspaceIdsKey ? notifyWorkspaceIdsKey.split("\n") : []),
    [notifyWorkspaceIdsKey],
  );
  const notifyRunIdsKey = globalRuns.loaded ? globalRuns.runs.map((r) => r.id).join("\n") : null;
  const notifyRunIds = useMemo(
    () => (notifyRunIdsKey === null ? null : new Set(notifyRunIdsKey ? notifyRunIdsKey.split("\n") : [])),
    [notifyRunIdsKey],
  );
  const notifyPaneIndexKey = useMemo(() => {
    const parts: string[] = [];
    const collect = (workspaceId: string, items: Tab[]) => {
      parts.push(workspaceId);
      for (const tab of items) {
        if (tab.kind !== "terminal") continue;
        forEachTerminalLeaf(tab.root, (leaf) => parts.push(`${workspaceId}\t${leaf.paneId}`));
      }
    };
    if (tabs.tabsWorkspaceId) collect(tabs.tabsWorkspaceId, tabs.tabs);
    for (const layout of tabs.inactiveWorkspaceLayouts) collect(layout.workspaceId, layout.tabs);
    return parts.join("\n");
  }, [tabs.tabs, tabs.tabsWorkspaceId, tabs.inactiveWorkspaceLayouts]);
  const describeNotifyTarget = useMemo(() => {
    // A bare workspace id line marks a layout this renderer holds live; its
    // "<workspace>\t<pane>" lines follow.
    const live = new Map<string, Set<string>>();
    for (const line of notifyPaneIndexKey ? notifyPaneIndexKey.split("\n") : []) {
      const [workspaceId, paneId] = line.split("\t");
      let set = live.get(workspaceId);
      if (!set) live.set(workspaceId, (set = new Set()));
      if (paneId) set.add(paneId);
    }
    const persisted = new Map<string, Set<string>>();
    const paneIdsOf = (workspaceId: string): Set<string> => {
      const held = live.get(workspaceId);
      if (held) return held;
      let set = persisted.get(workspaceId);
      if (!set) persisted.set(workspaceId, (set = persistedTerminalPaneIds(workspaceId)));
      return set;
    };
    return (target: NavigationTarget): NotifyTargetStatus => {
      const workspaceId = notifyTargetWorkspaceId(target);
      if (workspaceId && !notifyWorkspaceIds.has(workspaceId)) {
        return { state: "gone", reason: "workspace" };
      }
      if (target.type === "terminal") {
        return paneIdsOf(target.workspaceId).has(target.paneId)
          ? { state: "live" }
          : { state: "gone", reason: "pane" };
      }
      // An automation alert opens the automation, which outlives its runs.
      const runId = target.type === "run" ? target.runId : undefined;
      if (runId && notifyRunIds && !notifyRunIds.has(runId)) return { state: "gone", reason: "run" };
      return { state: "live" };
    };
  }, [notifyPaneIndexKey, notifyWorkspaceIds, notifyRunIds]);

  // One navigation entry point for every notification surface (toast cards,
  // native-notification clicks via "notify:focus", the notification center).
  const navigateToNotifyTarget = useMemo(
    () =>
      createNavigateTo({
        // A run alert without a workspace (one fired from the cora CLI) still
        // belongs to the run's own workspace, not the one on screen.
        selectRun: (runId, workspaceId) =>
          handleSelectRunAnywhere(
            runId,
            workspaceId ?? globalRuns.runsRef.current.find((run) => run.id === runId)?.workspaceId,
          ),
        focusTerminal: focusTerminalTarget,
        resumePane: (paneId) => patchSleepingPane(paneId, { resumeRequested: true, wakeError: null }),
        openAutomation: openAutomationTarget,
        openWorkspace: openWorkspacePanel,
        describeTarget: describeNotifyTarget,
        explain: (title, body) => emitLocalToast(title, body, "warning"),
      }),
    [
      handleSelectRunAnywhere,
      globalRuns.runsRef,
      focusTerminalTarget,
      patchSleepingPane,
      openAutomationTarget,
      openWorkspacePanel,
      describeNotifyTarget,
    ],
  );
  const notifyWorkspaceMeta = useMemo(
    () => workspaces.map((w) => ({ id: w.id, name: w.name, color: w.color })),
    [workspaces],
  );
  useNotifyFocusRouting(navigateToNotifyTarget, booted);
  const closeAgentBoardPane = useCallback((workspaceId: string, tabId: string, paneId: string) => {
    tabsRef.current.closeTerminalPaneInWorkspace(workspaceId, tabId, paneId);
  }, []);
  // The rail's Agents view reads these from its own store, so an agent
  // changing state re-renders that view and not the memoized rail.
  useEffect(() => {
    publishAgentBoardSources({
      workspaces,
      runs: globalRuns.runs,
      layouts: tabs.tabsWorkspaceId
        ? [{ workspaceId: tabs.tabsWorkspaceId, tabs: tabs.tabs }, ...tabs.inactiveWorkspaceLayouts]
        : tabs.inactiveWorkspaceLayouts,
      savedLayout: savedLayoutTabs,
      attention: terminalAttention,
      activeWorkspaceId: tabs.tabsWorkspaceId,
      activePaneId: activeViewPaneId,
      navigate: navigateToNotifyTarget,
      branches: branchByWorkspaceId,
      closePane: closeAgentBoardPane,
      worktreeStates: worktreeByWorkspaceId,
    });
  }, [
    workspaces,
    globalRuns.runs,
    tabs.tabs,
    tabs.tabsWorkspaceId,
    tabs.inactiveWorkspaceLayouts,
    terminalAttention,
    activeViewPaneId,
    navigateToNotifyTarget,
    branchByWorkspaceId,
    closeAgentBoardPane,
    worktreeByWorkspaceId,
  ]);
  useEffect(() => () => publishAgentBoardSources(null), []);

  // Shared by the toast cards and the notification center: resolve the exact
  // linked open question for inline answers. Main owns blocker clearing and the
  // resume strategy, including direct Loom behavior. The map is derived from
  // the run list, not read from a ref, so a question that arrives after its
  // notification (the run list refreshes later than the center) re-renders
  // the surfaces showing it. It keeps its identity while the open questions
  // stay the same, so ordinary run updates do not re-render them.
  const openRunQuestionsRef = useRef<{ key: string; map: ReadonlyMap<string, ResolvedRunQuestion> }>({
    key: "",
    map: new Map(),
  });
  const openRunQuestions = useMemo(() => {
    const map = new Map<string, ResolvedRunQuestion>();
    for (const run of globalRuns.runs) {
      if (run.status !== "blocked" && !run.blockedOn) continue;
      const question = findOpenQuestion(run);
      // The question's message id rides along so answer surfaces can link
      // their answer to it (consent gates only accept linked answers).
      if (question) map.set(run.id, { questionMessageId: question.id, options: question.questionOptions ?? [] });
    }
    const key = [...map]
      .map(([runId, q]) => `${runId}\t${q.questionMessageId}\t${q.options.map((o) => o.id).join(",")}`)
      .join("\n");
    if (key !== openRunQuestionsRef.current.key) openRunQuestionsRef.current = { key, map };
    return openRunQuestionsRef.current.map;
  }, [globalRuns.runs]);
  const resolveRunQuestion = useCallback(
    (runId: string) => openRunQuestions.get(runId) ?? null,
    [openRunQuestions],
  );
  // WorkspaceRail prop callbacks. `setActiveId` / `setEditingId` are stable
  // React setters, so these can carry empty dep arrays and stay referentially
  // stable for the lifetime of the component — which lets the React.memo on
  // WorkspaceRail actually skip renders.
  const handleEditWorkspace = useCallback((id: string) => {
    setEditingId((prev) => (prev === id ? null : id));
  }, []);

  const handleCloseWorkspaceEditor = useCallback(() => {
    setEditingId(null);
  }, []);

  // WindowChrome prop callbacks — hoisted to stable references so the
  // React.memo on WindowChrome can skip re-renders triggered by unrelated
  // App state churn (color edits, orchestration events, run polls).
  const handleToggleLeft = useCallback(() => {
    if (compactWorkbench) {
      setCompactPanel((panel) => panel === "left" ? null : "left");
      return;
    }
    setShowLeft((v) => !v);
  }, [compactWorkbench]);

  const handleToggleRight = useCallback(() => {
    if (compactWorkbench) {
      setCompactPanel((panel) => panel === "right" ? null : "right");
      return;
    }
    setShowRight((v) => !v);
  }, [compactWorkbench]);

  // Panel resize: snapshot the panel's current width when a drag starts, then
  // translate the pointer delta the ResizeHandle reports into a new width.
  // usePanelLayout clamps, so an over-drag is harmless.
  const leftWidthAtDragStart = useRef(0);
  const rightWidthAtDragStart = useRef(0);
  const handleLeftWidthStart = useCallback(() => {
    leftWidthAtDragStart.current = panelsRef.current.leftWidth;
  }, []);
  const handleLeftWidthResize = useCallback((delta: number) => {
    panelsRef.current.setLeftWidth(leftWidthAtDragStart.current + delta);
  }, []);
  const handleRightWidthStart = useCallback(() => {
    rightWidthAtDragStart.current = panelsRef.current.rightWidth;
  }, []);
  const handleRightWidthResize = useCallback((delta: number) => {
    // The right handle sits on the panel's inner edge, so dragging left (a
    // negative delta) widens the panel.
    panelsRef.current.setRightWidth(rightWidthAtDragStart.current - delta);
  }, []);
  const togglePanelSection = useCallback((section: PanelSectionKey) => {
    panelsRef.current.toggleCollapse(section);
  }, []);
  const movePanelSection = useCallback((section: PanelSectionKey, side: PanelSide, index: number) => {
    panelsRef.current.moveSection(section, side, index);
  }, []);
  const handlePanelSectionDragStart = useCallback((section: PanelSectionKey) => {
    setDraggingPanelSection(section);
  }, []);
  const handlePanelSectionDragEnd = useCallback(() => {
    setDraggingPanelSection(null);
  }, []);

  const handleOpenSettings = useCallback(() => {
    setSettingsInitialTab(undefined);
    setSettingsInitialAnchor(undefined);
    void loadSettingsDialog();
    setSettingsOpen(true);
  }, []);

  useEffect(() => {
    const open = () => {
      setSettingsOpen(false);
      setOnboardingOpen(true);
    };
    window.addEventListener("spark:open-onboarding", open);
    return () => window.removeEventListener("spark:open-onboarding", open);
  }, []);

  // Read through tabsRef so the title bar's opener stays referentially stable
  // across App renders, like the tray's Automations handler above.
  const handleOpenUsage = useCallback(() => {
    tabsRef.current.openUsageTab();
  }, []);

  const handleOpenCapabilities = useCallback((event?: Event) => {
    const detail = (event as CustomEvent<{ tab?: unknown; profileId?: unknown }> | undefined)?.detail;
    const requested = detail?.tab;
    setCapabilitiesInitialTab(
      requested === "skills" ||
        requested === "profiles" ||
        requested === "memory" ||
        requested === "workers" ||
        requested === "policy"
        ? requested
        : "mcp",
    );
    setCapabilitiesProfileId(typeof detail?.profileId === "string" ? detail.profileId : null);
    void loadAgentCapabilitiesDialog();
    setCapabilitiesOpen(true);
  }, []);

  // Dialog onClose handlers hoisted to stable refs so the memoized dialog
  // components don't see a fresh arrow on every App render.
  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);
  const closeCapabilities = useCallback(() => {
    setCapabilitiesOpen(false);
  }, []);
  const closeShortcuts = useCallback(() => {
    setShortcutsOpen(false);
  }, []);
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
  }, []);
  const closeFileSearch = useCallback(() => {
    setFileSearchOpen(false);
  }, []);
  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
  }, []);

  // Dialog onSave / onOpenRun / onOpenFile handlers hoisted so the dialogs
  // and search panel keep stable prop identities across App renders.
  const handleSaveSettings = useCallback(
    async (nextSettings: AppSettings) => {
      const saved = await window.spark.settings.save(nextSettings);
      setSettings(saved);
      // The composer's fast-mode toggle reads the same record; republish so it
      // never keeps a value this save just overwrote.
      publishSettings(saved);
      setDefaultShell(resolveDefaultShell(shells, saved, detectedDefaultShell));
    },
    [shells, detectedDefaultShell],
  );

  // ...and the reverse direction: a composer fast-mode flip persists the whole
  // AppSettings record, so App must adopt it or the next Settings save would
  // write back the stale copy it is still holding.
  useEffect(() => onSettingsChanged(setSettings), []);
  // Same reverse direction, one process further out: a paired phone flips fast
  // mode in main, which pushes the saved record here. Feeding it to
  // publishSettings lands it on App and the composer bolt at once.
  useEffect(() => window.spark.settings.onChanged?.(publishSettings), []);
  const handleSettingsOpenRun = useCallback(
    (runId: string, workspaceId: string) => {
      if (workspaces.some((w) => w.id === workspaceId)) {
        setActiveId(workspaceId);
      }
      handleSelectRun(runId, workspaceId);
      setSettingsOpen(false);
    },
    [workspaces, handleSelectRun],
  );

  useEffect(() => {
    window.addEventListener("spark:open-capabilities", handleOpenCapabilities);
    return () => window.removeEventListener("spark:open-capabilities", handleOpenCapabilities);
  }, [handleOpenCapabilities]);

  const updateWs = useCallback((id: string, patch: Partial<Workspace>) => {
    setWorkspaces((ws) => ws.map((w) => {
      if (w.id !== id) return w;
      if (!w.groupId || patch.color === undefined) return { ...w, ...patch };
      const safePatch = { ...patch };
      delete safePatch.color;
      return { ...w, ...safePatch };
    }));
  }, []);

  const moveWs = useCallback((workspaceId: string, groupId: string | null, beforeWorkspaceId: string | null) => {
    setWorkspaces((list) => {
      // A project moves with its worktrees; a worktree never moves alone.
      const moved = moveWorkspaceWithFamily(
        list,
        workspaceRailOrderRef.current,
        workspaceId,
        groupId,
        beforeWorkspaceId,
        (source, remaining) => (source.groupId ?? null) === groupId || groupId
          ? source.color
          : pickWorkspaceColor(remaining.map((workspace) => workspace.color), source.cwd),
      );
      if (!moved) return list;
      return applyWorkspaceGroupShades(moved.list, workspaceGroupsRef.current, moved.affectedGroups);
    });
  }, []);

  const createWorkspaceGroup = useCallback(() => {
    const id = makeId("workspace-group");
    setWorkspaceGroups((groups) => {
      const names = new Set(groups.map((group) => group.name.trim().toLocaleLowerCase()));
      let name = "New folder";
      for (let suffix = 2; names.has(name.toLocaleLowerCase()); suffix += 1) {
        name = `New folder ${suffix}`;
      }
      const color = pickWorkspaceColor(
        groups.flatMap((group) => group.color ? [group.color] : []),
        id,
      );
      return [...groups, { id, name, collapsed: false, color }];
    });
    return id;
  }, []);

  const updateWorkspaceGroup = useCallback((id: string, patch: Partial<WorkspaceGroup>) => {
    const { color: requestedColor, ...rest } = patch;
    const normalizedColor = requestedColor === undefined
      ? undefined
      : normalizeWorkspaceColor(requestedColor);
    const safePatch: Partial<WorkspaceGroup> = {
      ...rest,
      ...(normalizedColor ? { color: normalizedColor } : {}),
    };
    const nextGroups = workspaceGroupsRef.current.map((group) =>
      group.id === id ? { ...group, ...safePatch } : group);
    setWorkspaceGroups(nextGroups);
    if (normalizedColor) {
      setWorkspaces((items) => applyWorkspaceGroupShades(items, nextGroups, [id]));
    }
  }, []);

  const reorderWorkspaceRailItem = useCallback((id: string, beforeItemId: string | null) => {
    setWorkspaceRailOrder((order) => {
      const next = reorderRailEntry(order, workspacesRef.current, id, beforeItemId);
      return next === order ? order : [...next];
    });
  }, []);

  const deleteWorkspaceGroup = useCallback((id: string) => {
    setWorkspaceGroups((groups) => groups.filter((group) => group.id !== id));
    setWorkspaces((items) => {
      const usedColors = items
        .filter((workspace) => workspace.groupId !== id)
        .map((workspace) => workspace.color);
      return items.map((workspace) => {
        if (workspace.groupId !== id) return workspace;
        const { groupId: _discarded, ...ungrouped } = workspace;
        const color = pickWorkspaceColor(usedColors, workspace.cwd);
        usedColors.push(color);
        return { ...ungrouped, color };
      });
    });
  }, []);

  const previewWsColor = useCallback((id: string, color: string) => {
    if (activeIdRef.current !== id) return;
    applyWorkspaceAccent(color);
  }, []);

  // Everything the renderer holds for a workspace besides its row. Shared by
  // a delete from the rail and a workspace the main process dropped (an
  // agent removed its worktree), which arrives through state:changed. Must
  // run while activeIdRef still names the old active workspace, because
  // that decides whether its panes live in the mounted tabs or on disk.
  const disposeWorkspaceResources = useCallback((id: string) => {
    delete activeRunIdsByWorkspaceRef.current[id];
    pendingSpawnTerminalsRef.current.delete(id);
    runRefreshPendingRef.current.delete(id);
    if (activeIdRef.current === id) {
      disposeTerminalPanesInTabs(tabsRef.current.tabs);
    } else {
      disposePersistedWorkspaceTerminalPanes(id);
    }
    try {
      window.localStorage.removeItem(`spark.tabs:${id}`);
    } catch {
      /* best-effort cleanup only */
    }
  }, []);
  disposeWorkspaceResourcesRef.current = disposeWorkspaceResources;

  const removeWorkspaceFromState = useCallback((id: string) => {
    disposeWorkspaceResources(id);
    setWorkspaces((ws) => {
      const removed = ws.find((w) => w.id === id);
      const filtered = ws.filter((w) => w.id !== id);
      const next = removed?.groupId
        ? applyWorkspaceGroupShades(
            filtered,
            workspaceGroupsRef.current,
            [removed.groupId],
          )
        : filtered;
      if (removed) {
        for (const worker of removed.workers) {
          void window.spark.pty.dispose(worker.id);
        }
      }
      setActiveId((prev) => (prev === id ? next[0]?.id ?? null : prev));
      return next;
    });
    setEditingId(null);
  }, [disposeWorkspaceResources]);

  const deleteWs = useCallback(
    (id: string) => {
      const target = workspaces.find((w) => w.id === id);
      // Copy-branch workspaces own a worktree on disk — confirm + remove it
      // rather than orphaning the directory.
      const current = tabsRef.current;
      const layoutTabs = id === current.tabsWorkspaceId
        ? current.tabs
        : current.inactiveWorkspaceLayouts.find((layout) => layout.workspaceId === id)?.tabs ?? [];
      confirmUserClose(layoutTabs, layoutTabs.map((tab) => ({ tabId: tab.id })), () => {
        if (target?.copyBranch) {
          setCopyDeleteError(null);
          setPendingCopyDelete(target);
          return;
        }
        removeWorkspaceFromState(id);
      });
    },
    [workspaces, removeWorkspaceFromState],
  );

  // `groupId` (from a folder's "Add workspace here…") files the new workspace
  // straight into that folder; its shade is then assigned by the folder
  // family like any other member.
  const addWorkspaceAt = useCallback(async (path: string, options?: { groupId?: string; rename?: boolean }) => {
    const groupId = options?.groupId;
    const targetGroupId =
      typeof groupId === "string" && workspaceGroupsRef.current.some((g) => g.id === groupId)
        ? groupId
        : undefined;
    const color = pickWorkspaceColor(workspaces.map((workspace) => workspace.color), path);
    const ws: Workspace = {
      id: makeId("ws"),
      name: basename(path) || "workspace",
      cwd: path,
      color,
      workers: [],
      ...(targetGroupId ? { groupId: targetGroupId } : {}),
    };
    // Part A — push the new root onto the main read-sandbox allowlist BEFORE we
    // make the workspace active. Otherwise FileTree mounts and fires
    // fs:list / fs:setWatchRoot for the new cwd before the parent effect (~752)
    // gets a chance to re-send the allowed roots — child effects run before
    // parent effects — so those calls throw "Path not allowed" and the watcher
    // is never armed. Awaiting the same setAllowedRoots call the parent effect
    // uses (current workspace cwds + the new one) closes that race. Best-effort:
    // a failure only restricts reads, and the parent effect re-sends anyway.
    const existingCwds = workspaces
      .map((w) => w.cwd)
      .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
    await window.spark.ui?.setAllowedRoots([...existingCwds, ws.cwd]).catch(() => {
      /* sandbox push is best-effort; the parent effect re-sends on state change */
    });
    setWorkspaces((list) =>
      targetGroupId
        ? applyWorkspaceGroupShades([...list, ws], workspaceGroupsRef.current, [targetGroupId])
        : [...list, ws],
    );
    activeRunIdsByWorkspaceRef.current[ws.id] = null;
    setActiveId(ws.id);
    if (options?.rename !== false) setEditingId(ws.id);
  }, [workspaces]);

  const createWs = useCallback(async (groupId?: string) => {
    const path = await window.spark.dialog.openDirectory(activeWorkspace?.cwd || home);
    if (path) await addWorkspaceAt(path, { groupId });
  }, [activeWorkspace, home, addWorkspaceAt]);

  // A folder picked by its path, in Quick Open or from the file manager: the
  // workspace already on it, or a new one, ready to use without a rename.
  const openFolderAsWorkspace = useCallback(
    async (path: string) => {
      const same = (a: string, b: string) => a.replace(/[\\/]+$/, "") === b.replace(/[\\/]+$/, "");
      const existing = workspaces.find((workspace) => same(workspace.cwd, path));
      if (existing) setActiveId(existing.id);
      else await addWorkspaceAt(path, { rename: false });
    },
    [workspaces, addWorkspaceAt],
  );

  // A worktree made outside Codara (plain `git worktree add`), clicked in the
  // rail: it becomes a worktree row of its project, as the user's own (no
  // creator), checked out rather than forked, so removing the row later
  // keeps its branch.
  const openExternalWorktree = useCallback(
    async (entry: WorktreeRailExternal) => {
      const same = (a: string, b: string) => a.replace(/[\\/]+$/, "") === b.replace(/[\\/]+$/, "");
      const existing = workspaces.find((workspace) => same(workspace.cwd, entry.path));
      if (existing) {
        setActiveId(existing.id);
        return;
      }
      const project = workspaces.find((workspace) => workspace.id === entry.projectId);
      if (!project || !entry.branch) return;
      const ws: Workspace = {
        id: makeId("ws"),
        name: entry.branch,
        cwd: entry.path,
        color: project.color,
        workers: [],
        ...(project.groupId ? { groupId: project.groupId } : {}),
        copyBranch: {
          repoCwd: project.cwd,
          branch: entry.branch,
          city: basename(entry.path) || entry.branch,
          mode: "checkout",
          createdAt: new Date().toISOString(),
        },
      };
      const roots = workspaces
        .map((workspace) => workspace.cwd)
        .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
      await window.spark.ui?.setAllowedRoots([...roots, ws.cwd]).catch(() => {
        /* sandbox push is best-effort; the parent effect re-sends on state change */
      });
      setWorkspaces((list) =>
        list.some((workspace) => same(workspace.cwd, ws.cwd)) ? list : [...list, ws],
      );
      activeRunIdsByWorkspaceRef.current[ws.id] = null;
      setActiveId(ws.id);
      refreshWorktreeStates();
    },
    [workspaces, refreshWorktreeStates],
  );

  // Attach a local folder outside the workspace cwd as an extra Explorer root
  // (e.g. a OneDrive clients folder). The picker is always the local OS
  // dialog, so this works for remote workspaces too.
  const addExternalFolder = useCallback(async () => {
    if (!activeWorkspace) return;
    const path = await window.spark.dialog.openDirectory(activeWorkspace.cwd || home);
    if (!path) return;
    const current = activeWorkspace.extraFolders ?? [];
    if (path === activeWorkspace.cwd || current.includes(path)) return;
    // Same race-avoidance as createWs above: the external FileTree mounts as
    // soon as state updates and immediately calls fs:list / fs:addWatchRoot,
    // before the parent setAllowedRoots effect re-fires — push the new root
    // onto the sandbox allowlist first.
    const existingRoots = workspaces
      .flatMap((w) => [w.cwd, ...(w.extraFolders ?? [])])
      .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
    await window.spark.ui?.setAllowedRoots([...existingRoots, path]).catch(() => {
      /* sandbox push is best-effort; the parent effect re-sends on state change */
    });
    updateWs(activeWorkspace.id, { extraFolders: [...current, path] });
  }, [activeWorkspace, workspaces, home, updateWs]);

  // Detach an external folder from a workspace. Reference removal only —
  // nothing on disk is touched, and the sandbox allowlist shrinks on the next
  // natural setAllowedRoots push driven by the state change.
  const removeExternalFolder = useCallback((workspaceId: string, folderPath: string) => {
    setWorkspaces((list) =>
      list.map((w) =>
        w.id === workspaceId
          ? { ...w, extraFolders: (w.extraFolders ?? []).filter((f) => f !== folderPath) }
          : w,
      ),
    );
  }, []);

  // SSH remote workspace: the connect dialog resolves a host + POSIX folder,
  // and we mint a workspace whose cwd is the ssh:// virtual path. The main
  // process routes every fs/git/pty/search call on that prefix.
  // Folder the next SSH workspace should land in, set by the folder menu's
  // "Add SSH workspace here…" before the connect dialog opens.
  const pendingRemoteGroupIdRef = useRef<string | null>(null);
  const createRemoteWs = useCallback(
    async (host: RemoteHostConfig, remotePath: string) => {
      const cwd = makeRemotePath(host.id, remotePath);
      const groupId = pendingRemoteGroupIdRef.current;
      pendingRemoteGroupIdRef.current = null;
      const targetGroupId =
        groupId && workspaceGroupsRef.current.some((g) => g.id === groupId) ? groupId : undefined;
      const color = pickWorkspaceColor(workspaces.map((workspace) => workspace.color), cwd);
      const ws: Workspace = {
        id: makeId("ws"),
        name: basename(remotePath) || host.id,
        cwd,
        color,
        workers: [],
        remote: { hostId: host.id },
        ...(targetGroupId ? { groupId: targetGroupId } : {}),
      };
      const existingCwds = workspaces
        .map((w) => w.cwd)
        .filter((c): c is string => typeof c === "string" && c.length > 0);
      await window.spark.ui?.setAllowedRoots([...existingCwds, ws.cwd]).catch(() => undefined);
      setWorkspaces((list) =>
        targetGroupId
          ? applyWorkspaceGroupShades([...list, ws], workspaceGroupsRef.current, [targetGroupId])
          : [...list, ws],
      );
      activeRunIdsByWorkspaceRef.current[ws.id] = null;
      setActiveId(ws.id);
      setRemoteConnectOpen(false);
    },
    [workspaces],
  );

  const createCopyBranchWs = useCallback(
    async (
      sourceWs: Workspace,
      opts?: {
        newBranch?: string;
        checkoutBranch?: string;
        checkoutIsRemote?: boolean;
        /** Issue provisioning stays on the source workspace until Cora starts. */
        activate?: boolean;
        /** Issue provisioning gives setup to Cora as an awaited first step. */
        launchSetupTerminal?: boolean;
        /** The create dialog's "Run setup commands" box. */
        runSetupCommands?: boolean;
        /** The repository setup command the create dialog showed. */
        approveSetupFingerprint?: string | null;
      },
    ): Promise<Workspace> => {
      setCreateCopyBusy(true);
      setCreateCopyError(null);
      try {
        const activate = opts?.activate !== false;
        const launchSetupTerminal = opts?.launchSetupTerminal !== false;
        const worktreeOptions = opts
          ? {
              ...(opts.newBranch ? { newBranch: opts.newBranch } : {}),
              ...(opts.checkoutBranch ? { checkoutBranch: opts.checkoutBranch } : {}),
              ...(opts.checkoutIsRemote !== undefined
                ? { checkoutIsRemote: opts.checkoutIsRemote }
                : {}),
            }
          : undefined;
        const res = await window.spark.git.createCopyWorktree(
          sourceWs.cwd,
          worktreeOptions,
        );
        if (!res.ok) throw new Error(res.error);

        const list = workspacesRef.current;
        const group = sourceWs.groupId
          ? workspaceGroupsRef.current.find((candidate) => candidate.id === sourceWs.groupId)
          : null;
        const color = group?.color ?? pickWorkspaceColor(
          list.map((workspace) => workspace.color),
          res.path,
        );

        const ws: Workspace = {
          id: makeId("ws"),
          // The branch is always user-meaningful now (picked or typed), so it
          // names the workspace in both modes.
          name: res.branch,
          cwd: res.path,
          // A copy stays in its parent's folder family, but gets its own shade
          // so adjacent branches remain individually recognizable.
          color,
          workers: [],
          ...(sourceWs.groupId ? { groupId: sourceWs.groupId } : {}),
          copyBranch: {
            repoCwd: sourceWs.cwd,
            branch: res.branch,
            ...(res.baseBranch ? { baseBranch: res.baseBranch } : {}),
            city: res.city,
            mode: res.mode,
            createdAt: new Date().toISOString(),
            fileCount: res.fileCount,
          },
        };

        // Same Part A race as createWs: push the worktree path onto the main
        // read-sandbox allowlist BEFORE the workspace exists in state. The rail's
        // missing-folder probe (fs:pathExists) and FileTree's fs:list fire from
        // child effects ahead of the parent setAllowedRoots effect, and a
        // sandbox-denied probe reports exists:false — striking the brand-new
        // copy through as "folder not found" until the next re-check.
        const existingCwds = list
          .map((w) => w.cwd)
          .filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
        await window.spark.ui?.setAllowedRoots([...existingCwds, res.path]).catch(() => {
          /* sandbox push is best-effort; the parent effect re-sends on state change */
        });

        // Insert directly below the source workspace (and any existing copy
        // branches of it) so it reads as an indented child of its parent.
        const nextWorkspaces = list.slice();
        const parentIdx = list.findIndex((w) => w.id === sourceWs.id);
        if (parentIdx === -1) {
          nextWorkspaces.push(ws);
        } else {
          let insertAt = parentIdx + 1;
          while (
            insertAt < list.length &&
            list[insertAt].copyBranch?.repoCwd === sourceWs.cwd
          ) {
            insertAt += 1;
          }
          nextWorkspaces.splice(insertAt, 0, ws);
        }
        const coloredNextWorkspaces = group
          ? applyWorkspaceGroupShades(
              nextWorkspaces,
              workspaceGroupsRef.current,
              [group.id],
            )
          : nextWorkspaces;
        const persistedWorkspace = coloredNextWorkspaces.find((item) => item.id === ws.id) ?? ws;
        const nextRailOrder = normalizedWorkspaceRailOrder(
          workspaceRailOrderRef.current,
          coloredNextWorkspaces,
          workspaceGroupsRef.current,
        );
        const previousActiveId = activeIdRef.current;
        const previousState: AppState = {
          workspaces: list,
          workspaceGroups: workspaceGroupsRef.current,
          workspaceRailOrder: workspaceRailOrderRef.current,
          activeWorkspaceId: previousActiveId,
        };
        const nextState: AppState = {
          workspaces: coloredNextWorkspaces,
          workspaceGroups: workspaceGroupsRef.current,
          workspaceRailOrder: nextRailOrder,
          activeWorkspaceId: activate ? ws.id : previousActiveId,
        };

        // Durability is phase one. Do not publish refs, React state, or active
        // selection until the exact snapshot is on disk; a failed save leaves
        // the source issue row mounted and makes cleanup invisible to no one.
        if (saveTimer.current !== null) {
          window.clearTimeout(saveTimer.current);
          saveTimer.current = null;
        }
        try {
          await window.spark.state.save(nextState);
        } catch (cause) {
          const reason = cause instanceof Error ? cause.message : String(cause);
          let cleanupSucceeded = false;
          let cleanupDetail = "";
          try {
            const cleanup = await window.spark.git.removeCopyWorktree({
              repoCwd: sourceWs.cwd,
              worktreePath: res.path,
              branch: res.branch,
              force: true,
              // Fork mode created this branch in the failed transaction.
              // Checkout mode may point at a user's pre-existing branch.
              deleteBranch: res.mode === "fork",
            });
            if (cleanup.ok && !cleanup.branchKept) {
              cleanupSucceeded = true;
            } else {
              const pathState = await window.spark.fs.pathExists({
                target: res.path,
              });
              if (!pathState.exists && res.mode === "fork") {
                // removeCopyWorktree can remove the directory and then keep
                // the branch because its safe `branch -d` refused.
                // No setup or Cora work has run yet, so this transaction-owned
                // branch is safe to force-delete.
                const branchCleanup = await window.spark.git.deleteBranch(
                  sourceWs.cwd,
                  res.branch,
                  true,
                );
                if (branchCleanup.ok) {
                  cleanupSucceeded = true;
                } else {
                  const branches = await window.spark.git
                    .branches(sourceWs.cwd)
                    .catch(() => null);
                  const branchStillExists =
                    branches?.isRepo === true &&
                    !branches.error
                      ? branches.local.some((branch) => branch.name === res.branch)
                      : null;
                  if (branchStillExists === false) {
                    cleanupSucceeded = true;
                  } else {
                    cleanupDetail =
                      `The worktree directory was removed, but branch '${res.branch}' remains: ` +
                      `${branchCleanup.error} Delete that branch manually before retrying.`;
                  }
                }
              } else if (!pathState.exists) {
                cleanupSucceeded = true;
              } else {
                cleanupDetail =
                  `Automatic cleanup failed: ${cleanup.ok ? cleanup.branchKept : cleanup.error} ` +
                  `Recover or remove the worktree at '${res.path}' ` +
                  `(branch '${res.branch}') before retrying.`;
              }
            }
          } catch (cleanupCause) {
            const cleanupReason =
              cleanupCause instanceof Error ? cleanupCause.message : String(cleanupCause);
            const pathState = await window.spark.fs
              .pathExists({ target: res.path })
              .catch(() => ({ exists: true }));
            cleanupDetail = pathState.exists
              ? `Automatic cleanup failed: ${cleanupReason} Recover or remove the worktree ` +
                `at '${res.path}' (branch '${res.branch}') before retrying.`
              : `The worktree directory was removed, but cleanup could not confirm branch ` +
                `'${res.branch}' was removed: ${cleanupReason}`;
          }

          // The failed next snapshot never published, but an older debounced
          // state save may have been cancelled above. Re-persist that exact
          // previous snapshot and shrink the read allowlist either way.
          await window.spark.state.save(previousState).catch(() => undefined);
          const rootsRestored = await window.spark.ui
            ?.setAllowedRoots(existingCwds)
            .then(() => true)
            .catch(() => false);
          const cleanupSummary = cleanupSucceeded
            ? "The incomplete worktree was removed."
            : cleanupDetail;
          const rootsSummary =
            rootsRestored === false
              ? " Codara could not restore the filesystem allowlist; restart Studio before retrying."
              : "";
          throw new Error(
            `The isolated workspace was created, but Codara could not persist it: ${reason} ` +
              `${cleanupSummary}${rootsSummary}`,
          );
        }

        // Publication is phase two. The issue path publishes the durable
        // workspace in the rail but deliberately keeps the source active until
        // startAutopilot succeeds, so any failure remains visible in its row.
        if (activate && previousActiveId) {
          activeRunIdsByWorkspaceRef.current[previousActiveId] = activeRunIdRef.current;
        }
        workspacesRef.current = coloredNextWorkspaces;
        workspaceRailOrderRef.current = nextRailOrder;
        activeRunIdsByWorkspaceRef.current[ws.id] = null;
        setWorkspaces(coloredNextWorkspaces);
        setWorkspaceRailOrder(nextRailOrder);
        if (activate) {
          activeIdRef.current = ws.id;
          setActiveId(ws.id);
        }

        setCreateCopyDialogWs(null);
        // The repository's worktree setup (.worktreeinclude,
        // .codara/worktree.json) and the user's own command, in main with a
        // log the setup tray opens; the file's terminals open here.
        if (launchSetupTerminal) {
          void startNewWorktreeSetup({
            sourceCwd: sourceWs.cwd,
            workspace: persistedWorkspace,
            runCommands: opts?.runSetupCommands !== false,
            approveFingerprint: opts?.approveSetupFingerprint ?? null,
            openTerminal: (terminal) => {
              newAgentTerminalTabInWorkspace(ws.id, {
                cwd: res.path,
                ...(terminal.command ? { autorun: terminal.command } : {}),
                title: terminal.name,
                requestedFromPane: true,
              });
            },
          }).catch(() => undefined);
        }
        return persistedWorkspace;
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        // Surfaced inline by CreateCopyDialog or the GitHub issue row.
        setCreateCopyError(error.message);
        throw error;
      } finally {
        setCreateCopyBusy(false);
      }
    },
    [newAgentTerminalTabInWorkspace],
  );

  const handleStartGitHubIssue = useCallback(
    async (sourceWs: Workspace, issue: GitHubIssueSummary): Promise<void> => {
      if (sourceWs.remote) {
        throw new Error(
          "GitHub issue workspaces require a local Git checkout; SSH workspaces are not supported yet.",
        );
      }
      // Cancel a pending renderer snapshot before the main-owned atomic
      // transaction changes workspace state. Its state:changed broadcast will
      // repopulate React and schedule a fresh save with the authoritative row.
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      const result = await window.spark.github.startIssue({
        sourceWorkspaceId: sourceWs.id,
        issueNumber: issue.number,
      });
      if (!result.ok) throw new Error(result.message);
      const run = await window.spark.orchestration.getRun(result.runId);
      if (!run) {
        throw new Error(
          `The issue workspace started, but Cora run ${result.runId} could not be loaded.`,
        );
      }
      if (run.workspaceId !== result.workspaceId) {
        throw new Error(
          "The issue workspace started, but its Cora run was linked to a different workspace.",
        );
      }
      handleActivateWorkspace(result.workspaceId);
      handleRunSnapshot(run, { select: true, focusRuns: true });
    },
    [handleActivateWorkspace, handleRunSnapshot],
  );

  const handleStartGitHubPullRequest = useCallback(
    async (
      item: Extract<GitHubWorkQueueItem, { kind: "pull-request" }>,
    ): Promise<void> => {
      const expectedHeadCommitOid =
        item.pullRequest.headCommitOid?.trim().toLowerCase() ?? "";
      if (!EXACT_GIT_OBJECT_ID.test(expectedHeadCommitOid)) {
        throw new Error(
          "GitHub did not provide an exact pull-request revision. Refresh the queue and try again.",
        );
      }
      const source = workspacesRef.current.find(
        (workspace) => workspace.id === item.sourceWorkspaceId,
      );
      if (!source) {
        throw new Error(
          "The source workspace changed. Refresh the GitHub work queue.",
        );
      }
      if (source.remote) {
        throw new Error(
          "Pull-request workspaces require a local Git checkout; SSH workspaces are not supported yet.",
        );
      }
      if (saveTimer.current !== null) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      const result = await window.spark.github.startPullRequest({
        sourceWorkspaceId: item.sourceWorkspaceId,
        repositoryUrl: item.repositoryUrl,
        pullRequestNumber: item.pullRequest.number,
        expectedHeadCommitOid,
      });
      if (!result.ok) throw new Error(result.message);
      const run = await window.spark.orchestration.getRun(result.runId);
      if (!run) {
        throw new Error(
          `The pull-request workspace started, but Cora run ${result.runId} could not be loaded.`,
        );
      }
      if (run.workspaceId !== result.workspaceId) {
        throw new Error(
          "The pull-request workspace started, but its Cora run was linked to a different workspace.",
        );
      }
      handleActivateWorkspace(result.workspaceId);
      handleRunSnapshot(run, { select: true, focusRuns: true });
    },
    [handleActivateWorkspace, handleRunSnapshot],
  );

  const handleOpenGitHubQueueItem = useCallback(
    async (item: GitHubWorkQueueItem): Promise<void> => {
      const link = item.link;
      if (
        link?.run &&
        workspacesRef.current.some(
          (workspace) => workspace.id === link.workspaceId,
        )
      ) {
        const run = await window.spark.orchestration.getRun(link.run.runId);
        if (!run || run.workspaceId !== link.workspaceId) {
          throw new Error(
            "This linked Cora run changed. Refresh the GitHub work queue.",
          );
        }
        handleActivateWorkspace(link.workspaceId);
        handleRunSnapshot(run, { select: true, focusRuns: true });
        return;
      }
      if (
        link?.matchCount === 1 &&
        workspacesRef.current.some(
          (workspace) => workspace.id === link.workspaceId,
        )
      ) {
        handleActivateWorkspace(link.workspaceId);
        return;
      }

      if (item.kind === "issue" && !link) {
        const source = workspacesRef.current.find(
          (workspace) => workspace.id === item.sourceWorkspaceId,
        );
        if (!source) {
          throw new Error(
            "The source workspace changed. Refresh the GitHub work queue.",
          );
        }
        await handleStartGitHubIssue(source, item.issue);
        return;
      }

      if (
        item.kind === "pull-request" &&
        !link &&
        EXACT_GIT_OBJECT_ID.test(
          item.pullRequest.headCommitOid?.trim() ?? "",
        )
      ) {
        await handleStartGitHubPullRequest(item);
        return;
      }

      const url =
        item.kind === "issue" ? item.issue.url : item.pullRequest.url;
      await window.spark.openExternal(url);
    },
    [
      handleActivateWorkspace,
      handleRunSnapshot,
      handleStartGitHubIssue,
      handleStartGitHubPullRequest,
    ],
  );

  const handleCreateCopyBranch = useCallback(
    (id: string) => {
      const ws = workspaces.find((w) => w.id === id);
      if (ws) {
        setCreateCopyError(null);
        setCreateCopyDialogWs(ws);
      }
    },
    [workspaces],
  );

  // ── Jump palette and workspace navigation ───────────────────────────────
  const workspaceJump = useWorkspaceJump({
    activeWorkspaceId: activeId,
    workspaces,
    tabsWorkspaceId: tabs.tabsWorkspaceId,
    layoutTabs: tabs.tabs,
    activeTabId: tabs.activeId,
    activePaneId: tabs.activeTab?.kind === "terminal" ? tabs.activeTab.activePaneId : null,
    activateWorkspace: handleActivateWorkspace,
    setActiveTab: tabs.setActiveTab,
    focusTerminalTarget,
  });

  // What the jump palette lists and Ctrl+Tab steps through, read when used.
  const jumpSources = (): JumpSources => ({
    workspaces: workspaceRailSequence(workspaces, workspaceGroups, workspaceRailOrder, {
      includeCollapsed: true,
    }),
    // The loaded layout last: it is the live one if a stale copy of the same
    // workspace is still among the inactive ones.
    layouts: [
      ...tabs.inactiveWorkspaceLayouts.map((layout) => ({
        workspaceId: layout.workspaceId,
        tabs: layout.tabs,
        activeTabId: layout.activeId,
      })),
      ...(tabs.tabsWorkspaceId
        ? [{ workspaceId: tabs.tabsWorkspaceId, tabs: tabs.tabs, activeTabId: tabs.activeId }]
        : []),
    ],
    activeWorkspaceId: activeId,
    branchByWorkspaceId,
    toneByWorkspaceId,
    attention: terminalAttention,
    detectedAgents: terminalAgents,
    agentNames: agentSessionNamesByPane(),
    recency: workspaceJump.recency(),
  });
  const jumpSourcesRef = useRef(jumpSources);
  jumpSourcesRef.current = jumpSources;
  // Every pane's tabs for the Antigravity restore guard: the loaded layouts,
  // then the saved ones of workspaces not loaded yet.
  publishAntigravityLayouts(() => {
    const loaded = jumpSourcesRef.current().layouts;
    const loadedIds = new Set(loaded.map((layout) => layout.workspaceId));
    const saved = workspacesRef.current
      .filter((workspace) => !loadedIds.has(workspace.id))
      .map((workspace) => ({ tabs: savedLayoutTabs(workspace.id) }));
    return [...loaded, ...saved];
  });
  railWorkspaceHeldRef.current = (workspaceId, folders = []) => {
    if (!booted || workspaceId === activeId) return true;
    const layout =
      tabs.tabsWorkspaceId === workspaceId
        ? { tabs: tabs.tabs }
        : tabs.inactiveWorkspaceLayouts.find((entry) => entry.workspaceId === workspaceId);
    if (layout ? layout.tabs.length > 0 : savedLayoutHoldsWork(workspaceId)) return true;
    return folders.length > 0 && openTabFiles().some((file) => pathIsInside(file, folders));
  };
  // Every file a tab of any workspace shows. Saved layouts count beside the
  // loaded ones: a workspace given a background terminal before it was ever
  // opened keeps its saved tabs aside until then. Main resolves symlinks.
  const openTabFiles = (): string[] => {
    const files = tabFilePaths(tabs.tabs);
    for (const entry of tabs.inactiveWorkspaceLayouts) files.push(...tabFilePaths(entry.tabs));
    for (const workspace of workspaces) files.push(...savedLayoutFilePaths(workspace.id));
    return [...new Set(files)];
  };
  openTabFilesRef.current = () => (booted ? openTabFiles() : null);
  const focusNextTerminal = useCallback(
    (scope: TerminalSwitchScope) => {
      const next = nextTerminalStop(jumpSourcesRef.current(), scope);
      if (next) workspaceJump.jumpTo(next);
    },
    [workspaceJump],
  );

  // Workspace N is the Nth row the rail shows, folders flattened in place.
  const handleSelectWorkspaceByIndex = useCallback(
    (event: KeyboardEvent) => {
      const digit = digitFromEvent(event);
      if (digit === null) return false;
      const target = workspaceRailSequence(
        workspacesRef.current,
        workspaceGroupsRef.current,
        workspaceRailOrderRef.current,
      )[digit - 1];
      if (target && target.id !== activeIdRef.current) handleActivateWorkspace(target.id);
      return Boolean(target);
    },
    [handleActivateWorkspace],
  );

  // "Create worktree <name>" runs the same creation as the rail's dialog; a
  // failure opens that dialog, which shows git's message and lets the user
  // pick another name or branch. One creation at a time, as in the dialog:
  // two in flight would each save the workspace list without the other's.
  const createCopyBusyRef = useRef(createCopyBusy);
  createCopyBusyRef.current = createCopyBusy;
  const jumpWorktreeBusyRef = useRef(false);
  const handleJumpCreateWorktree = useCallback(
    (name: string) => {
      setJumpPaletteOpen(false);
      const source = worktreeSourceWorkspace(workspacesRef.current, activeIdRef.current);
      if (!source) return;
      if (jumpWorktreeBusyRef.current || createCopyBusyRef.current) {
        emitLocalToast("A worktree is already being created", "Try again once it is ready.", "warning");
        return;
      }
      jumpWorktreeBusyRef.current = true;
      emitLocalToast(`Creating worktree ${name}`, "Codara switches to it as soon as it is ready.");
      void createCopyBranchWs(source, { newBranch: name })
        .catch(() => {
          setCreateCopyDialogWs(source);
        })
        .finally(() => {
          jumpWorktreeBusyRef.current = false;
        });
    },
    [createCopyBranchWs],
  );

  // Stable identity: an inline arrow here would defeat WorkspaceRail's
  // React.memo on both rails.
  const handleCreateRemote = useCallback((groupId?: string) => {
    pendingRemoteGroupIdRef.current = typeof groupId === "string" ? groupId : null;
    setRemoteConnectOpen(true);
  }, []);

  const confirmCopyDelete = useCallback(
    async (opts: { deleteBranch: boolean; force: boolean }) => {
      const target = pendingCopyDelete;
      if (!target?.copyBranch) return;
      setCopyDeleteBusy(true);
      setCopyDeleteError(null);
      const result = await window.spark.git.removeCopyWorktree({
        repoCwd: target.copyBranch.repoCwd,
        worktreePath: target.cwd,
        branch: target.copyBranch.branch,
        force: opts.force,
        deleteBranch: opts.deleteBranch,
      });
      setCopyDeleteBusy(false);
      if (!result.ok) {
        setCopyDeleteError(result.error);
        return;
      }
      removeWorkspaceFromState(target.id);
      setPendingCopyDelete(null);
      if (result.branchKept) {
        emitLocalToast(`Branch kept: ${result.branchKept}`, target.copyBranch.branch);
      }
    },
    [pendingCopyDelete, removeWorkspaceFromState],
  );

  // The rail row's one-click Clean up (a merged worktree) and Remove from
  // rail (a folder that is gone). A plain workspace only has its row, so it
  // goes like Delete; a copy-branch one goes through main's guarded cleanup.
  // A removal is confirmed with a toast; anything else comes back to the
  // rail, which shows it next to the button that asked (rail/RailCleanUp).
  const handleCleanUpWorkspace = useCallback(
    async (id: string, answer?: RailCleanUpAnswer): Promise<WorktreeRailCleanupResult | null> => {
      const target = workspacesRef.current.find((w) => w.id === id);
      if (!target) return null;
      if (!target.copyBranch) {
        removeWorkspaceFromState(id);
        return { status: "removed", workspaceName: target.name, branchDeleted: false };
      }
      const result: WorktreeRailCleanupResult = await window.spark.worktreeCleanup
        .railCleanUp({ ...answer, workspaceId: id, mode: "manual" })
        .catch((cause: unknown) => ({
          status: "failed" as const,
          message: cause instanceof Error ? cause.message : String(cause),
          branchDeleted: false,
        }));
      refreshWorktreeStates();
      if (result.status === "removed") {
        const body = result.branchKept
          ? `Branch ${target.copyBranch.branch} kept: ${result.branchKept}.`
          : result.branchDeleted
            ? `The worktree and branch ${target.copyBranch.branch} are gone.`
            : "The worktree is gone.";
        emitLocalToast(`Cleaned up ${target.name}`, result.message ? `${body} ${result.message}` : body);
      }
      return result;
    },
    [refreshWorktreeStates, removeWorkspaceFromState],
  );

  // ── File / editor tab integration ──────────────────────────────────────────

  const openEditorFile = useCallback(
    (entry: FsEntry, options?: { preview?: boolean; toSide?: boolean }) => {
      openEditorTab(entry, options);
    },
    [openEditorTab],
  );

  // File/search panels: open the picked file then dismiss the panel.
  // Hoisted to keep panel prop identities stable across App renders.
  const handleSearchOpenFile = useCallback(
    (entry: FsEntry) => {
      openEditorFile(entry);
      setSearchOpen(false);
      setFileSearchOpen(false);
    },
    [openEditorFile],
  );

  // Explorer prop callbacks. Hoisted to stable references (keyed on the
  // hook-lifetime-stable tab methods) so the memoized side panels can skip
  // re-renders when only unrelated App state changed.
  const handleDeleteFile = useCallback(
    (path: string) => {
      closeEditorByPath(path);
    },
    [closeEditorByPath],
  );

  const handleRenameFile = useCallback(
    (oldPath: string, entry: FsEntry) => {
      setEditorEntry(oldPath, entry);
    },
    [setEditorEntry],
  );

  // Right-click "Run plan" in the explorer: read the file and hand it to the
  // orchestrator as the plan for a brand-new chat, then select that chat so
  // its conversation and node-graph tab come forward.
  const handleRunPlan = useCallback(
    async (entry: FsEntry, backend?: ChatBackendKind) => {
      const ws = activeWorkspace;
      if (!ws) return;
      try {
        const file = await window.spark.fs.readText(entry.path);
        const run = await window.spark.orchestration.startAutopilot({
          workspaceId: ws.id,
          workspaceName: ws.name,
          cwd: ws.cwd,
          planPath: entry.path,
          planTitle: entry.name,
          planText: file.content,
          // Engine picked from the explorer's Run plan flyout. Undefined is
          // normalized to the bundled Cora · Pi route by createRun.
          chatBackend: backend,
        });
        // Bind the selection to the originating workspace: the user may have
        // switched away during the startAutopilot await.
        handleSelectRun(run.id, ws.id);
        void refreshRunsFor(ws.id);
      } catch (err) {
        // A pre-run failure here is rare (the file vanished between the
        // right-click and the read); planning failures instead surface on
        // the run itself as a failed status with events in the chat.
        console.error("Run plan failed:", err);
      }
    },
    [activeWorkspace, refreshRunsFor, handleSelectRun],
  );

  // Open a file by absolute path. Used by the terminal's OSC 8888 handler
  // (`tp <file>` / `spark_open <file>` from a shell) and the Source Control
  // panel's "open file" action. Reads `tabs` via the ref so the callback stays
  // referentially stable — WorkspaceRail's React.memo depends on it.
  const openFileByPath = useCallback((path: string) => {
    if (!path) return;
    tabsRef.current.openEditorTab(entryFromPath(path));
  }, []);

  // Open a changed file's diff as a workbench tab (Source Control row click).
  // Single click = shared preview tab; double click passes pin=true.
  const handleOpenDiffTab = useCallback(
    (file: GitFileChange, options?: { pin?: boolean }) => {
      tabsRef.current.openDiffTab(file.path, file.staged, options);
    },
    [],
  );

  // Open a file's diff within a commit as a workbench tab (history file row).
  // Single click = preview tab (replaced by the next file); double = pinned.
  const handleOpenCommitDiffTab = useCallback(
    (path: string, hash: string, options?: { pin?: boolean }) => {
      tabsRef.current.openCommitDiffTab(path, hash, options);
    },
    [],
  );

  // Explorer "Open Changes": absolute path → repo-relative (forward slashes),
  // always the working-tree (unstaged) diff — matching VS Code's entry point.
  const activeCwdRef = useRef<string | null>(gitCwd);
  activeCwdRef.current = gitCwd;
  const pendingReviewWorkspaceRef = useRef<string | null>(null);
  // Chat file links ('spark:open-diff') share one diff tab (useTabs keeps it).
  const handleOpenDiffForPath = useCallback((absolutePath: string, fromChat = false) => {
    const cwd = activeCwdRef.current;
    if (!cwd || !absolutePath) return;
    const base = cwd.replace(/[\\/]+$/, "");
    let rel = absolutePath;
    const lower = absolutePath.toLowerCase();
    const baseLower = base.toLowerCase();
    if (lower.startsWith(`${baseLower}/`) || lower.startsWith(`${baseLower}\\`)) {
      rel = absolutePath.slice(base.length).replace(/^[\\/]+/, "");
    } else if (/^([\\/]|[A-Za-z]:[\\/])/.test(absolutePath)) {
      // A file outside the repository Source Control shows (a sibling such as
      // beta-gateway next to beta, or the workspace repository while a nested
      // one is shown): no diff of it here.
      return;
    }
    tabsRef.current.openDiffTab(rel.replace(/\\/g, "/"), false, fromChat ? { fromChat: true } : undefined);
  }, []);

  // Result cards use window events so the deeply nested chat renderer stays
  // reusable and does not need the entire tabs API threaded through it.
  useEffect(() => {
    const openFile = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string; line?: unknown; column?: unknown }>).detail;
      const path = detail?.path;
      if (!path) return;
      openFileByPath(path);
      if (typeof detail.line === "number" && detail.line > 0) {
        requestEditorReveal(path, {
          line: detail.line,
          column: typeof detail.column === "number" ? detail.column : undefined,
        });
      }
    };
    const openDiff = (event: Event) => {
      const path = (event as CustomEvent<{ path?: string }>).detail?.path;
      if (path) handleOpenDiffForPath(path, true);
    };
    // The Source Control header and the Markdown preview's notes bar open the review tab.
    const openReview = (event: Event) => {
      const workspaceId = (event as CustomEvent<{ workspaceId?: string } | undefined>).detail?.workspaceId;
      if (workspaceId && workspaceId !== tabsRef.current.tabsWorkspaceId) {
        pendingReviewWorkspaceRef.current = workspaceId;
        if (workspaceId !== activeIdRef.current) handleActivateWorkspace(workspaceId);
        return;
      }
      tabsRef.current.openReviewTab();
    };
    window.addEventListener("spark:open-file", openFile);
    window.addEventListener("spark:open-diff", openDiff);
    window.addEventListener("spark:open-review", openReview);
    return () => {
      window.removeEventListener("spark:open-file", openFile);
      window.removeEventListener("spark:open-diff", openDiff);
      window.removeEventListener("spark:open-review", openReview);
    };
  }, [handleActivateWorkspace, handleOpenDiffForPath, openFileByPath]);

  // A review asked for from another workspace's lane waits until that
  // workspace's tabs are the ones on screen.
  useEffect(() => {
    const pending = pendingReviewWorkspaceRef.current;
    if (!pending) return;
    if (pending !== activeId) {
      pendingReviewWorkspaceRef.current = null;
      return;
    }
    if (pending !== tabs.tabsWorkspaceId) return;
    pendingReviewWorkspaceRef.current = null;
    tabsRef.current.openReviewTab();
  }, [activeId, tabs.tabsWorkspaceId]);

  // An agent offered to share a page it wrote (codara_share_offer): open the
  // file and its Share prompt. Nothing is uploaded until the user clicks Share.
  useEffect(() => {
    return window.spark.share?.onOffer(({ path }) => {
      requestShareOffer(path);
      openFileByPath(path);
    });
  }, [openFileByPath]);

  // Which diff tab is focused — highlights its ChangeRow in the git panel.
  // Commit-scoped diff tabs have no working-tree row to highlight.
  const activeDiffTarget = useMemo(
    () =>
      tabs.activeTab?.kind === "diff" && !tabs.activeTab.commitHash
        ? { path: tabs.activeTab.path, staged: tabs.activeTab.staged }
        : null,
    [tabs.activeTab],
  );

  // ── Detected URL → preview tab ─────────────────────────────────────────────

  // Ports we auto-spawn a preview tab for when a terminal sniffs the URL on
  // its stdout. Anything else just shows the detected-URL chip in the
  // status bar (or the user can open via the Ports preset dropdown).
  const AUTO_PREVIEW_PORTS = useMemo(
    () => new Set([3000, 3001, 4173, 4200, 4321, 5173, 5174, 6006, 8000, 8080, 8888]),
    [],
  );

  const handleDetectedUrl = useCallback(
    (tabId: string, paneId: string, url: string, meta?: { replayed?: boolean }) => {
      setDetectedUrl(tabId, paneId, url);
      // Re-broadcast so other listeners (status bar, agent bridge) can
      // react without coupling directly to the terminal stack.
      window.dispatchEvent(
        new CustomEvent("spark:detected-url", {
          detail: { url, sessionId: paneId },
        }),
      );

      let port: number | null = null;
      try {
        const u = new URL(url);
        if (u.port) port = Number(u.port);
      } catch {
        return;
      }
      if (port === null || !AUTO_PREVIEW_PORTS.has(port)) return;

      // Replayed history is not an event. Main re-sends a pane's buffered
      // output verbatim down the live data channel after a lock/sleep (and as
      // the raw-tail frame on reattach), so a `Local: http://localhost:3000`
      // line a dev server printed before the laptop slept arrives again on
      // wake looking exactly like a server that just came up. The chip above
      // still updates — the URL is real and clickable — but a replay must
      // never spawn a tab on its own. Genuinely-live output is unaffected.
      if (meta?.replayed === true) return;

      // Part C — auto-open is opt-in. When the user hasn't enabled it, stop
      // here: the detected-URL chip above already ran (setDetectedUrl +
      // broadcast), so the user can click to open the preview, but Codara never
      // yanks a preview tab open on its own.
      if (preferencesRef.current.autoOpenPreview !== true) return;

      // Belt-and-suspenders (Part C3): never auto-open from an agent/worker
      // pane, even with the pref on — an agent's own dev server must not spawn a
      // preview. A pane is "agent-owned" if its tab is a Cora workers-scoped
      // terminal tab OR the source leaf currently hosts a worker chip (manual
      // claude/codex panes are exactly this case). Those still get the click-to-
      // open chip; they just never auto-open.
      const sourceWorkspaceId = activeIdRef.current;
      const sourceTab = tabs.tabs.find((t) => t.id === tabId);
      if (!sourceWorkspaceId || !sourceTab) return;
      const isWorkerScopedTab =
        sourceTab?.kind === "terminal" && sourceTab.scope?.kind === "workers";
      const sourceLeaf =
        sourceTab?.kind === "terminal"
          ? findLeafByPaneId(sourceTab.root, paneId)
          : null;
      if (isWorkerScopedTab || sourceLeaf?.worker) return;

      // Suppress repeats for this pane pointing at the same origin — keyed
      // by paneId, not tabId, so two split panes running different dev
      // servers each get their own auto-preview.
      const last = lastOpenedUrlByTerminalRef.current.get(paneId);
      if (last && sameOrigin(last, url)) return;

      // If a preview tab already shows the same origin, do nothing — it's
      // already in the strip. A passive stdout sniff must never reassign the
      // active tab, or a dev server printing its URL would yank the user off
      // their chat onto the browser (and hide the composer).
      const existing = tabs.tabs.find(
        (t) => t.kind === "preview" && sameOrigin(t.url, url),
      );
      if (existing) {
        // Still counts as handled for this pane: closing that preview is a
        // deliberate "I don't want this", and the next line the same dev server
        // prints must not undo it.
        lastOpenedUrlByTerminalRef.current.set(paneId, url);
        return;
      }
      // Inherit the worker's runId so the chat panel can render this preview
      // inside its inner tab strip; URLs detected on a plain (non-worker)
      // terminal stay top-level by leaving runId undefined. (Worker panes are
      // excluded above, so ownerRunId is always null here today — kept for the
      // shape the chat panel expects.)
      const ownerRunId =
        sourceTab?.kind === "terminal" && sourceTab.scope?.kind === "workers"
          ? sourceTab.scope.runId
          : null;

      // Last gate: is anything actually listening there? The replay guard above
      // covers history main re-sent, but not history a process reprints as its
      // own fresh output — a resumed `claude --resume` replaying a transcript
      // that quotes a dev-server URL is indistinguishable from a live banner at
      // the byte level. A blank tab pointed at a dead port is the exact symptom
      // either way, so probe the port (main retries briefly, so a server that
      // printed its banner a moment ago still passes) and only then mint a tab.
      void window.spark.preview
        .probeLocalServer(url)
        .then((reachable) => {
          if (!reachable || activeIdRef.current !== sourceWorkspaceId) return;
          // Re-run both dedupes against post-await state: the probe takes up to
          // a second, in which the user (or another pane) may have opened this
          // origin. Suppression is recorded only where a tab exists — a probe
          // that came back dead leaves the pane free to auto-open later, when
          // the server the user is about to start actually answers.
          const alreadyOpen = tabsRef.current.tabs.some(
            (t) => t.kind === "preview" && sameOrigin(t.url, url),
          );
          const prior = lastOpenedUrlByTerminalRef.current.get(paneId);
          if (alreadyOpen || (prior && sameOrigin(prior, url))) {
            lastOpenedUrlByTerminalRef.current.set(paneId, url);
            return;
          }
          lastOpenedUrlByTerminalRef.current.set(paneId, url);
          // focus:false — an auto-detected preview opens in the background so it
          // doesn't steal the active tab from a chat the user is working in.
          newPreviewTab(url, { runId: ownerRunId, workspaceId: sourceWorkspaceId, focus: false });
        })
        .catch(() => undefined);
    },
    // tabs.tabs is real data read above (worker-pane and existing-preview
    // checks), so it stays a dep; the method references are stable.
    [AUTO_PREVIEW_PORTS, setDetectedUrl, newPreviewTab, tabs.tabs],
  );

  // ── Tab toolbar handlers ───────────────────────────────────────────────────

  const handleNewTerminalTab = useCallback(() => {
    tabs.newTerminalTab(activeWorkspace?.cwd ?? undefined);
  }, [tabs, activeWorkspace?.cwd]);

  const handleNewBalancedTerminalPane = useCallback(() => {
    const active = tabs.tabs.find((t) => t.id === tabs.activeId);
    const target =
      active?.kind === "terminal"
        ? active
        : // Exclude run-scoped worker tabs: they're hidden unless their run is
          // active, so adding a user pane there would strand it and bounce the
          // active tab off the chat.
          tabs.tabs.find((t) => t.kind === "terminal" && t.scope?.kind !== "workers");
    if (!target || target.kind !== "terminal") {
      tabs.newTerminalTab(activeWorkspace?.cwd ?? undefined);
      return;
    }

    const paneId = makeId("pane");
    const activeLeaf = findLeafByPaneId(target.root, target.activePaneId);
    const cwd =
      paneRuntimeRef.current.get(target.activePaneId)?.cwd ??
      activeLeaf?.cwd ??
      activeWorkspace?.cwd ??
      undefined;
    const added = tabs.addBalancedPaneToTab(target.id, paneId, { cwd });
    if (added) {
      tabs.setActiveTab(target.id);
      tabs.setActiveTerminalPane(target.id, paneId);
      return;
    }

    tabs.newTerminalTab(cwd);
  }, [tabs, activeWorkspace?.cwd]);

  // Add a terminal pane that auto-launches the given CLI worker once the
  // shell prompt is ready. Worker keybinds should keep the user's current
  // terminal tab together instead of creating a separate terminal tab.
  //
  // If the active terminal tab's focused pane is "unused" — no worker has
  // ever attached to it AND the user hasn't typed anything in it — we take
  // it over by injecting the launch command into the existing PTY instead
  // of splitting next to it. This matches the natural mental model: a fresh
  // shell prompt is a place to run things, so the keybind runs the worker
  // there. Touched panes (active build output, half-typed command) still
  // get a fresh sibling pane so the user's work isn't disturbed.
  // Interactive worker panes launch exactly the command shown in the UI. The
  // agent-state hook discovers Claude/Codex session ids after startup and then
  // persists the resume pointer; a user-created pane must not silently change
  // `claude --dangerously-skip-permissions` by appending a forced session id.
  const prepareWorkerLaunch = useCallback(
    (autorun: string, session?: TerminalAgentSession | null) => {
      return {
        command: autorun,
        makeSession: (_cwd: string | undefined): TerminalAgentSession | null => session ?? null,
      };
    },
    [],
  );

  const handleNewWorkerPane = useCallback(
    (
      autorun: string,
      options?: { cwd?: string; session?: TerminalAgentSession | null },
    ) => {
      const { command: launchCommand, makeSession } = prepareWorkerLaunch(
        autorun,
        options?.session,
      );
      const launchRuntime =
        options?.session?.runtime ?? runtimeFromAgentSessionLaunchCommand(launchCommand);
      const active = tabs.tabs.find((t) => t.id === tabs.activeId);
      const target =
        active?.kind === "terminal"
          ? active
          : // Skip run-scoped worker tabs (hidden unless their run is active)
            // so the worker pane lands in a visible top-strip terminal.
            tabs.tabs.find((t) => t.kind === "terminal" && t.scope?.kind !== "workers");
      if (!target || target.kind !== "terminal") {
        const seedCwd = options?.cwd ?? activeWorkspace?.cwd ?? undefined;
        tabs.newTerminalTab(seedCwd, launchCommand, {
          agentSession: makeSession(seedCwd),
          manualAgentRuntime: launchRuntime ?? undefined,
          color: workerTabBrandColor(launchRuntime, launchCommand),
        });
        return;
      }

      const activeLeaf = findLeafByPaneId(target.root, target.activePaneId);
      const paneRuntime = paneRuntimeRef.current.get(target.activePaneId);
      const currentCwd = paneRuntime?.cwd ?? activeLeaf?.cwd ?? activeWorkspace?.cwd ?? undefined;
      // Three independent "this pane is in use" signals, any of which is
      // enough to skip the inject and split a fresh pane instead:
      //   - leaf.worker:        banner-based agent detection fired
      //   - leaf.autorun:       the leaf was originally spawned with one
      //   - userInputAt:        the user has typed at least one keystroke
      //   - altScreenActive:    a TUI is in the foreground (Ink / vim / less)
      // The alt-screen signal is the safety net for the case the user
      // hit: a Claude session whose banner regex didn't match, where
      // banner-only checks would mis-classify the pane as fresh and the
      // launch command would land inside the running TUI's input box.
      const isUnusedPane =
        activeLeaf !== null &&
        !activeLeaf.worker &&
        !activeLeaf.autorun &&
        !paneRuntime?.userInputAt &&
        !paneRuntime?.altScreenActive &&
        (!options?.cwd || currentCwd === options.cwd);
      if (isUnusedPane) {
        tabs.setActiveTab(target.id);
        tabs.setActiveTerminalPane(target.id, target.activePaneId);
        // Record the resume pointer on the reused pane before launching, so a
        // reopen can `--resume` this exact session. Runtime discovery fills
        // the pointer after the CLI starts.
        const injectCwd = options?.cwd ?? currentCwd;
        const injectSession = makeSession(injectCwd);
        if (launchRuntime) {
          tabs.setLeafWorker(
            target.id,
            target.activePaneId,
            createManualAgentLaunchWorker(launchRuntime, target.activePaneId),
          );
        }
        if (injectSession) {
          tabs.setLeafAgentSession(target.id, target.activePaneId, injectSession);
        }
        // Inject as a bracketed paste + submit so the existing pwsh/bash/zsh
        // prompt receives the autorun as if the user had typed it. pty.inject
        // is async but fire-and-forget is fine — failures (pane disposed,
        // PTY exited) just mean nothing runs, which is recoverable by
        // pressing the keybind again.
        void window.spark.pty.inject(target.activePaneId, launchCommand, { submit: true });
        return;
      }

      const paneId = makeId("pane");
      const cwd = options?.cwd ?? currentCwd;
      const added = tabs.addPaneInTab(target.id, paneId, {
        cwd,
        autorun: launchCommand,
        agentSession: makeSession(cwd),
        worker: launchRuntime
          ? createManualAgentLaunchWorker(launchRuntime, paneId)
          : undefined,
      });
      if (added) {
        tabs.setActiveTab(target.id);
        tabs.setActiveTerminalPane(target.id, paneId);
        return;
      }

      tabs.newTerminalTab(cwd, launchCommand, {
        agentSession: makeSession(cwd),
        manualAgentRuntime: launchRuntime ?? undefined,
        color: workerTabBrandColor(launchRuntime, launchCommand),
      });
    },
    [tabs, activeWorkspace?.cwd, prepareWorkerLaunch],
  );

  // The top tab-strip "+" has a different scope from the "+" inside a
  // terminal. Its worker rows always mint a separate terminal tab, even when
  // the active terminal has an unused pane. The terminal-local menu splits
  // its own tab instead (TerminalStack's AddPaneMenu).
  const launchWorkerInNewTerminalTab = useCallback(
    (
      autorun: string,
      options?: { cwd?: string; session?: TerminalAgentSession | null },
    ) => {
      const { command: launchCommand, makeSession } = prepareWorkerLaunch(
        autorun,
        options?.session,
      );
      const launchRuntime =
        options?.session?.runtime ?? runtimeFromAgentSessionLaunchCommand(launchCommand);
      const cwd = options?.cwd ?? activeWorkspace?.cwd ?? undefined;
      return tabs.newTerminalTab(cwd, launchCommand, {
        agentSession: makeSession(cwd),
        manualAgentRuntime: launchRuntime ?? undefined,
        color: workerTabBrandColor(launchRuntime, launchCommand),
      });
    },
    [activeWorkspace?.cwd, prepareWorkerLaunch, tabs],
  );

  // "Fix with agent" in Source Control starts a new agent CLI in its own
  // terminal tab of the active workspace and hands it the prompt once its
  // chip says it is ready.
  useEffect(() => {
    setFixAgentHost({
      launch(runtime, cwd) {
        const command =
          runtime === "claude"
            ? CLAUDE_LAUNCH_COMMAND
            : runtime === "codex"
              ? CODEX_LAUNCH_COMMAND
              : runtime === "grok"
                ? GROK_LAUNCH_COMMAND
                : PI_LAUNCH_COMMAND;
        const launchRuntime = runtimeFromAgentSessionLaunchCommand(command);
        return tabsRef.current.newTerminalTab(cwd, command, {
          manualAgentRuntime: launchRuntime ?? undefined,
          color: workerTabBrandColor(launchRuntime, command),
        });
      },
      paneState(tabId) {
        const tab = tabsRef.current.tabs.find((item) => item.id === tabId);
        if (tab?.kind !== "terminal") return null;
        const leaf = findLeafByPaneId(tab.root, tab.activePaneId);
        return leaf ? { paneId: leaf.paneId, state: leaf.worker?.runtimeState ?? null } : null;
      },
    });
    return () => setFixAgentHost(null);
  }, []);

  const resolveWorkerLaunchCwd = useCallback((): string | null => {
    const current = tabsRef.current;
    const active = current.tabs.find((tab) => tab.id === current.activeId);
    const target =
      active?.kind === "terminal"
        ? active
        : current.tabs.find((tab) => tab.kind === "terminal" && tab.scope?.kind !== "workers");
    if (target?.kind === "terminal") {
      const leaf = findLeafByPaneId(target.root, target.activePaneId);
      return (
        paneRuntimeRef.current.get(target.activePaneId)?.cwd ??
        leaf?.cwd ??
        activeWorkspace?.cwd ??
        null
      );
    }
    return activeWorkspace?.cwd ?? null;
  }, [activeWorkspace?.cwd]);

  // A new session of that agent in its own terminal tab, in the folder the
  // active terminal is in.
  const launchNewWorkerTab = useCallback(
    (command: string) => {
      const cwd = resolveWorkerLaunchCwd();
      launchWorkerInNewTerminalTab(command, cwd ? { cwd } : undefined);
    },
    [launchWorkerInNewTerminalTab, resolveWorkerLaunchCwd],
  );
  // The tab-strip "+" worker rows show that agent's past sessions first.
  const offerWorkerTab = useCallback(
    (runtime: WorkerSessionsOffer["runtime"], command: string) => {
      offerWorkerSessions({
        runtime,
        cwd: resolveWorkerLaunchCwd(),
        placement: "tab",
        startNew: () => launchNewWorkerTab(command),
      });
    },
    [launchNewWorkerTab, resolveWorkerLaunchCwd],
  );
  // Bound per runtime so the memoized TabBar gets stable callbacks.
  const openClaudeWorker = useCallback(
    () => offerWorkerTab("claude", CLAUDE_LAUNCH_COMMAND),
    [offerWorkerTab],
  );
  const openCodexWorker = useCallback(
    () => offerWorkerTab("codex", CODEX_LAUNCH_COMMAND),
    [offerWorkerTab],
  );
  const openGrokWorker = useCallback(
    () => offerWorkerTab("grok", GROK_LAUNCH_COMMAND),
    [offerWorkerTab],
  );
  // The "... worker sessions" commands. "New ... worker pane" stays separate
  // so a binding made for an instant session never grows a dialog.
  const offerWorkerPane = useCallback(
    (runtime: WorkerSessionsOffer["runtime"], command: string) => {
      if (visibleModalDialog()) return;
      const cwd = resolveWorkerLaunchCwd();
      offerWorkerSessions({
        runtime,
        cwd,
        placement: "pane",
        startNew: () => handleNewWorkerPane(command, cwd ? { cwd } : undefined),
      });
    },
    [handleNewWorkerPane, resolveWorkerLaunchCwd],
  );
  const openPiWorker = useCallback(
    () => offerWorkerTab("pi", PI_LAUNCH_COMMAND),
    [offerWorkerTab],
  );
  // The user's own `agy`, typed into a new tab's shell like `pi`; the tab is
  // named for it so it reads as Antigravity before the TUI has painted.
  const openAntigravityWorker = useCallback(() => {
    const cwd = resolveWorkerLaunchCwd();
    offerWorkerSessions({
      runtime: "antigravity",
      cwd,
      placement: "tab",
      startNew: () =>
        tabsRef.current.newTerminalTab(cwd ?? undefined, ANTIGRAVITY_LAUNCH_COMMAND, {
          title: "Antigravity",
          color: agentBrandColor("antigravity"),
        }),
    });
  }, [resolveWorkerLaunchCwd]);

  // Resuming a past session: Settings' session list and the session picker.
  // The session opens in a new terminal tab of the workspace that holds
  // its folder (added first when none does), through the same resume command
  // a restored pane uses.
  const pendingSessionResumeRef = useRef<(AgentSessionResumeRequest & { workspaceId: string }) | null>(null);

  const launchSessionResume = useCallback((request: AgentSessionResumeRequest) => {
    const capturedAt = new Date().toISOString();
    const launch = request.handoff
      ? sessionContinueLaunch({ runtime: request.runtime, cwd: request.cwd, ...request.handoff }, capturedAt)
      : (request.fork ? sessionForkLaunch : sessionResumeLaunch)(request, capturedAt);
    if (!launch) return;
    const title = request.title ?? (request.runtime === "antigravity" ? "Antigravity" : undefined);
    tabsRef.current.newTerminalTab(request.cwd, launch.command, {
      agentSession: launch.pointer,
      manualAgentRuntime: request.runtime,
      color: workerTabBrandColor(request.runtime),
      ...(title ? { title } : {}),
    });
  }, []);

  const resumeAgentSession = useCallback(
    async (request: AgentSessionResumeRequest) => {
      // The id is typed into a shell; only the shapes the CLIs mint pass.
      if (!isSafeSessionId(request.sessionId)) return;
      const { cwd } = request;
      const currentWorkspaces = workspacesRef.current;
      let workspace = workspaceForSessionFolder(currentWorkspaces, cwd, platform);

      if (!workspace) {
        const color = pickWorkspaceColor(
          currentWorkspaces.map((item) => item.color),
          cwd,
        );
        workspace = {
          id: makeId("ws"),
          name: basename(cwd) || "workspace",
          cwd,
          color,
          workers: [],
        };
        await window.spark.ui
          ?.setAllowedRoots([...currentWorkspaces.map((item) => item.cwd), cwd])
          .catch(() => undefined);
        const created = workspace;
        setWorkspaces((items) => (hasWorkspaceFolder(items, cwd, platform) ? items : [...items, created]));
        activeRunIdsByWorkspaceRef.current[workspace.id] = null;
      }

      if (tabsRef.current.tabsWorkspaceId === workspace.id) {
        window.setTimeout(() => launchSessionResume(request), 0);
        return;
      }
      pendingSessionResumeRef.current = { workspaceId: workspace.id, ...request };
      setActiveId(workspace.id);
    },
    [launchSessionResume, platform],
  );

  useEffect(() => {
    const pending = pendingSessionResumeRef.current;
    if (!pending || pending.workspaceId !== tabs.tabsWorkspaceId) return;
    pendingSessionResumeRef.current = null;
    window.setTimeout(() => launchSessionResume(pending), 0);
  }, [launchSessionResume, tabs.tabsWorkspaceId]);

  const handleSettingsOpenWorkerSession = useCallback(
    (runtime: WorkerSessionRuntime, cwd: string, session: WorkerSessionSummary) => {
      setSettingsOpen(false);
      void resumeAgentSession({
        runtime,
        cwd,
        sessionId: session.sessionId,
        transcriptPath: session.transcriptPath,
        nativeCodexProfileId: session.nativeCodexProfileId,
        nativeGrokProfileId: session.nativeGrokProfileId,
      });
    },
    [resumeAgentSession],
  );

  const workspaceJumpRef = useRef(workspaceJump);
  workspaceJumpRef.current = workspaceJump;
  const refreshGlobalRunsRef = useRef(globalRuns.refresh);
  refreshGlobalRunsRef.current = globalRuns.refresh;
  // The session picker opens what it found through here. A session already running in a pane is gone to, not resumed
  // a second time: two agents on one transcript would corrupt it.
  const openSearchedSession = useCallback(
    (hit: SessionSearchHit) => {
      // A kept copy has no transcript left to resume; the picker opens it to read.
      if (hit.kept) return;
      if (hit.agent === "cora") {
        const select = () => handleSelectRunAnywhere(hit.sessionId, hit.workspaceId ?? undefined);
        // Where a run opens depends on what it is, so a run this list has not
        // seen yet would land in an empty chat.
        if (globalRuns.runsRef.current.some((run) => run.id === hit.sessionId)) select();
        else void refreshGlobalRunsRef.current().then(select);
        return;
      }
      if (!hit.cwd) return;
      const pane = findOpenSessionPane(jumpSourcesRef.current().layouts, hit.agent, hit.sessionId);
      if (pane) {
        workspaceJumpRef.current.jumpTo(pane);
        return;
      }
      void resumeAgentSession({
        runtime: hit.agent,
        cwd: hit.cwd,
        sessionId: hit.sessionId,
        ...(hit.originalTitle ? { title: hit.title } : {}),
      });
    },
    [handleSelectRunAnywhere, resumeAgentSession, globalRuns.runsRef],
  );
  const forkSearchedSession = useCallback(
    (hit: SessionSearchHit) => {
      if (hit.agent === "cora" || hit.kept || !hit.cwd) return;
      void resumeAgentSession({ runtime: hit.agent, cwd: hit.cwd, sessionId: hit.sessionId, fork: true });
    },
    [resumeAgentSession],
  );
  const terminalShellRef = useRef<ShellInfo | null>(null);
  // Continue in another agent: main writes the handoff note, and the new
  // agent starts on it in a new tab of the session's workspace.
  const continueSearchedSession = useCallback(
    async (hit: SessionSearchHit, target: SessionHandoffTarget): Promise<string | null> => {
      if (hit.agent === "cora" || hit.agent === "antigravity" || hit.agent === target || !isSafeSessionId(hit.sessionId)) {
        return "Codara cannot continue this session there.";
      }
      const refusal = continueShellRefusal(target, terminalShellRef.current?.family);
      if (refusal) return refusal;
      const answer = await window.spark.sessionSearch.handoff(hit.key, target).catch((err: unknown) => ({
        error: err instanceof Error ? err.message : String(err),
      }));
      if ("error" in answer) return answer.error;
      if (!sessionContinueLaunch({ runtime: target, cwd: answer.cwd, notePath: answer.notePath, from: hit.agent }, "")) {
        return "The handoff note's path cannot be passed to the agent as one argument.";
      }
      void resumeAgentSession({
        runtime: target,
        cwd: answer.cwd,
        sessionId: hit.sessionId,
        handoff: { notePath: answer.notePath, from: hit.agent },
      });
      return null;
    },
    [resumeAgentSession],
  );
  const handleNewWorkerPaneRef = useRef(handleNewWorkerPane);
  handleNewWorkerPaneRef.current = handleNewWorkerPane;
  const canSplitSearchedSession = useCallback(
    (hit: SessionSearchHit) => {
      if (hit.agent === "cora" || hit.kept || !hit.cwd || !hit.cwdExists) return false;
      const current = tabsRef.current;
      if (current.tabs.find((tab) => tab.id === current.activeId)?.kind !== "terminal") return false;
      const workspace = workspaceForSessionFolder(workspacesRef.current, hit.cwd, platform);
      return !!workspace && workspace.id === current.tabsWorkspaceId;
    },
    [platform],
  );
  const splitSearchedSession = useCallback(
    (hit: SessionSearchHit) => {
      if (hit.agent === "cora" || !hit.cwd || !canSplitSearchedSession(hit)) return;
      const launch = sessionResumeLaunch(
        { runtime: hit.agent, cwd: hit.cwd, sessionId: hit.sessionId },
        new Date().toISOString(),
      );
      if (launch) handleNewWorkerPaneRef.current(launch.command, { cwd: hit.cwd, session: launch.pointer });
    },
    [canSplitSearchedSession],
  );
  const isSearchedSessionOpen = useCallback(
    (hit: SessionSearchHit) =>
      hit.agent === "cora"
        ? runShownInTab(jumpSourcesRef.current().layouts, hit.sessionId)
        : !!findOpenSessionPane(jumpSourcesRef.current().layouts, hit.agent, hit.sessionId),
    [],
  );
  const sessionSearchCwd = activeWorkspace && !activeWorkspace.remote ? activeWorkspace.cwd : null;
  // The index holds this computer's sessions, of the agents Settings picked.
  // Anywhere else there is no history to show, so the worker just starts.
  const offerSessionsForWorker = useCallback(
    (offer: WorkerSessionsOffer) => {
      const prefs = normalizeSessionSearchPreferences(preferencesRef.current.sessionSearch);
      if (!offer.cwd || !sessionSearchCwd || !prefs.enabled || !prefs.agents.includes(offer.runtime)) {
        offer.startNew();
        return;
      }
      setSessionPicker({ offer });
    },
    [sessionSearchCwd],
  );
  useEffect(() => {
    publishSessionSearchHost({
      offerWorkerSessions: offerSessionsForWorker,
      workspaceCwd: sessionSearchCwd,
      openSession: openSearchedSession,
      forkSession: forkSearchedSession,
      continueSession: continueSearchedSession,
      splitSession: splitSearchedSession,
      canSplitSession: canSplitSearchedSession,
      isSessionOpen: isSearchedSessionOpen,
    });
  }, [
    sessionSearchCwd,
    openSearchedSession,
    forkSearchedSession,
    continueSearchedSession,
    splitSearchedSession,
    canSplitSearchedSession,
    isSearchedSessionOpen,
    offerSessionsForWorker,
  ]);
  useEffect(() => () => publishSessionSearchHost(null), []);

  const handleNewEditorTab = useCallback(() => {
    setSearchOpen(false);
    setFileSearchOpen(true);
  }, []);

  const handleNewPreviewTab = useCallback(() => {
    // window.prompt is disabled in Electron renderers (returns null silently
    // since Electron 4), which is why the previous prompt-based flow looked
    // like "click does nothing." Open the tab empty instead — BrowserPane's
    // EmptyState plus the address bar at the top of AddressBar (which
    // auto-focuses on mount when the URL is empty) gives the user a place
    // to type without any modal.
    newPreviewTab("");
  }, [newPreviewTab]);

  // Top tab strip "+" — append a fresh draft chat tab and focus it. The
  // composer renders in "new chat" mode; the first message will promote the
  // draft to a real run-backed chat tab via handleRunSnapshot.
  const handleNewChat = useCallback(() => {
    addDraftChatTab();
  }, [addDraftChatTab]);

  // "Open chat" on a board card whose run has started: exempt the run from
  // board-run suppression (see openedBoardRunIdsRef), pull it into the lifted
  // list, then route through the same run-selection path the run switcher /
  // toasts use.
  const handleOpenBoardCardRun = useCallback(
    (runId: string) => {
      openedBoardRunIdsRef.current.add(runId);
      void refreshRunsForRef.current?.(activeIdRef.current);
      handleSelectRunAnywhere(runId);
    },
    [handleSelectRunAnywhere],
  );

  // Kept for the tab.newWhiteboard chord — the "+" picker row was folded into
  // Cora chats (whiteboards are created from the chat's inner strip now).
  const handleNewWhiteboard = useCallback(() => {
    newWhiteboardTab();
  }, [newWhiteboardTab]);

  // Chat-tab "×" — close-only, and it STICKS (no auto-respawn). Drafts dissolve
  // locally; run-backed chats only have their top-strip tab removed and a
  // closedChatRunIds marker recorded so the runs-sync effect won't resurrect
  // them. The run stays on disk and shows up in the chat-history popover so the
  // user can reopen it later (which clears the marker). Permanent deletion is
  // reserved for the history popover's per-row delete button.
  const handleCloseChatTab = useCallback(
    (id: TabId) => {
      // If the closed chat is the active run, also clear the run selection and
      // collapse its inner-strip artifacts (Runs canvas, worker/preview pills).
      // Their PTYs keep running — isTabVisibleForRun just hides worker tabs once
      // they no longer match activeRunId — so this is still close-only: nothing
      // is disposed, and reopening the run from history brings the artifacts
      // back. Without this, closing the chat would strand a Runs/worker inner
      // strip under no chat panel.
      if (!isDraftChatTabId(id) && activeRunIdRef.current === id) {
        const workspaceId = activeIdRef.current;
        if (workspaceId) activeRunIdsByWorkspaceRef.current[workspaceId] = null;
        activeRunIdRef.current = null;
        setActiveRunId(null);
        hideRunsTabs();
      }
      closeChatTabForRun(id);
    },
    [hideRunsTabs, closeChatTabForRun],
  );

  // Chat-tab "✎" — rename via IPC; update the tab title locally as well so
  // the strip reflects the change before the run snapshot round-trips.
  const handleRenameChatTab = useCallback(
    (id: TabId, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      renameChatTab(id, trimmed);
      if (isDraftChatTabId(id)) return; // drafts have no backing run yet
      void window.spark.orchestration
        .renameRun({ runId: id, title: trimmed })
        .catch(() => {
          /* IPC failure — the local title may diverge until the next snapshot */
        });
    },
    [renameChatTab],
  );

  const openInSparkBrowser = useCallback(
    (
      url: string,
      options?: { forceNew?: boolean; background?: boolean; sourceWebContentsId?: number },
    ) => {
      if (!isBrowserUrl(url)) return;
      // A page in a Codara browser tab opened a link in a new tab. The new tab
      // belongs where that page lives, which need not be the workspace on
      // screen: an agent or a run can drive a page in a background workspace.
      const source =
        typeof options?.sourceWebContentsId === "number"
          ? findPreviewTabByWebContentsId(options.sourceWebContentsId)
          : null;
      if (source?.workspaceId) {
        const onScreen = source.workspaceId === tabs.tabsWorkspaceId;
        const id = newPreviewTab(url, {
          workspaceId: source.workspaceId,
          runId: source.runId,
          focus: onScreen && !options?.background,
          // A logged-out tab's links stay logged out.
          ...(source.partition ? { partition: source.partition } : {}),
        });
        inheritPreviewTabOwner(id, source.id);
        return;
      }
      if (options?.forceNew || source?.partition) {
        newPreviewTab(url, {
          ...(options?.background ? { focus: false } : {}),
          ...(source?.partition ? { partition: source.partition } : {}),
        });
        return;
      }
      // A run's browser tab is the run's to drive, and one a terminal agent
      // opened is that agent's; a link click never takes either over.
      const existing = tabs.tabs.find(
        (t) =>
          t.kind === "preview" &&
          !t.runId &&
          !isAgentOwnedPreviewTab(t.id) &&
          (t.url === url || sameOrigin(t.url, url)),
      );
      if (existing) {
        setPreviewUrl(existing.id, url);
        setActiveTabStable(existing.id);
        return;
      }
      newPreviewTab(url);
    },
    // tabs.tabs is data (existing-preview dedupe); the methods are stable.
    [newPreviewTab, setPreviewUrl, setActiveTabStable, tabs.tabs, tabs.tabsWorkspaceId],
  );

  const exploreOnboardingFeature = useCallback((feature: StudioTourFeature) => {
    const current = tabsRef.current;
    if (feature === "cora") current.addDraftChatTab();
    else if (feature === "terminal") current.newTerminalTab();
    else if (feature === "browser") current.newPreviewTab("https://studio.codarasolutions.com/");
    else if (feature === "automations") current.openAutomationsTab();
    else if (feature === "whiteboard") current.newWhiteboardTab();
    else {
      const side: PanelSide = panelsRef.current.sections.left.includes("explorer") ? "left" : "right";
      if (compactWorkbenchRef.current) setCompactPanel(side);
      else if (side === "left") setShowLeft(true);
      else setShowRight(true);
      panelsRef.current.revealSection("explorer");
    }
  }, []);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          url?: unknown;
          forceNew?: unknown;
          background?: unknown;
          sourceWebContentsId?: unknown;
        }>
      ).detail;
      if (typeof detail?.url === "string") {
        openInSparkBrowser(detail.url, {
          forceNew: detail.forceNew === true,
          background: detail.background === true,
          ...(typeof detail.sourceWebContentsId === "number"
            ? { sourceWebContentsId: detail.sourceWebContentsId }
            : {}),
        });
      }
    };
    window.addEventListener("spark:open-browser-url", handler);
    return () => window.removeEventListener("spark:open-browser-url", handler);
  }, [openInSparkBrowser]);

  // The status view's Open on a browser tab or an agent's terminal: only a
  // tab of the workspace on screen, which is the one the view lists.
  useEffect(() => {
    const handler = (event: Event) => {
      const tabId = (event as CustomEvent<{ tabId?: unknown }>).detail?.tabId;
      if (typeof tabId === "string" && tabs.tabs.some((tab) => tab.id === tabId)) setActiveTabStable(tabId);
    };
    window.addEventListener("spark:focus-tab", handler);
    return () => window.removeEventListener("spark:focus-tab", handler);
  }, [setActiveTabStable, tabs.tabs]);

  // Tab and group links (shared/tab-links.ts). Every loaded layout, plus the
  // saved layout of a workspace not opened this session, so a link to it
  // still resolves.
  const tabLinkLayouts = useCallback((): WorkspaceTabsSnapshot[] => {
    const current = tabsRef.current;
    const layouts: WorkspaceTabsSnapshot[] = [];
    if (current.tabsWorkspaceId) {
      layouts.push({ workspaceId: current.tabsWorkspaceId, tabs: current.tabs, loaded: true });
    }
    for (const layout of current.inactiveWorkspaceLayouts) {
      layouts.push({ workspaceId: layout.workspaceId, tabs: layout.tabs, loaded: true });
    }
    for (const workspace of workspacesRef.current) {
      if (layouts.some((layout) => layout.workspaceId === workspace.id)) continue;
      layouts.push({ workspaceId: workspace.id, tabs: persistedLayoutTabs(workspace.id), loaded: false });
    }
    return layouts;
  }, []);

  // The unfold and highlight wait until the link's workspace is the one on
  // screen, which is a render or two after a switch.
  const pendingTabLinkRef = useRef<{ workspaceId: string; groupId: string | null; flash: string[] } | null>(null);
  const finishTabLinkFocus = useCallback(() => {
    const pending = pendingTabLinkRef.current;
    const current = tabsRef.current;
    if (!pending || current.tabsWorkspaceId !== pending.workspaceId || activeIdRef.current !== pending.workspaceId) return;
    pendingTabLinkRef.current = null;
    const group = pending.groupId ? current.tabs.find((tab) => tab.group?.id === pending.groupId)?.group : undefined;
    if (group?.collapsed) current.toggleTabGroupCollapsed(group.id);
    flashTabStripItems(pending.flash);
  }, []);
  useEffect(() => {
    finishTabLinkFocus();
  }, [finishTabLinkFocus, tabs.tabsWorkspaceId, activeId, tabs.activeId]);

  const focusTabLink = useCallback((ref: TabLinkRef): boolean => {
    const target = resolveTabLink(tabLinkLayouts(), ref, mergedTabsSnapshot());
    if (!target) return false;
    const current = tabsRef.current;
    const onScreen = current.tabsWorkspaceId === target.workspaceId ? current.activeId : null;
    const shown = (entry: TabLinkMember) => entry.mergedInto ?? entry.dockedIn ?? entry.tabId;
    const pick =
      target.tabs.find((entry) => shown(entry) === onScreen) ??
      target.tabs.find((entry) => !entry.dockedIn && !entry.mergedInto) ??
      target.tabs[0];
    const selectId = shown(pick);
    const groupId =
      target.group?.id ??
      (target.loaded ? current.tabs.find((tab) => tab.id === pick.tabId)?.group?.id ?? null : null);
    const flash =
      ref.kind === "group"
        ? [`[data-tab-group-chip="${CSS.escape(ref.id)}"]`, ...target.tabs.map((entry) => `[data-tab-id="${CSS.escape(shown(entry))}"]`)]
        : [`[data-tab-id="${CSS.escape(selectId)}"]`];
    pendingTabLinkRef.current = { workspaceId: target.workspaceId, groupId, flash };
    workspaceJump.jumpTo({ workspaceId: target.workspaceId, tabId: selectId });
    finishTabLinkFocus();
    return true;
  }, [finishTabLinkFocus, tabLinkLayouts, workspaceJump]);

  useEffect(() => {
    const handler = (event: Event) => {
      const url = (event as CustomEvent<{ url?: unknown }>).detail?.url;
      const ref = parseTabLink(url);
      if (!ref) return;
      if (focusTabLink(ref)) return;
      const workspaceKnown = workspacesRef.current.some((workspace) => workspace.id === ref.workspaceId);
      emitLocalToast(
        !workspaceKnown
          ? "That tab's workspace is not open in Codara"
          : ref.kind === "group"
            ? "That tab group has no tabs left"
            : "That tab is closed",
        "The link points to something that is no longer there.",
        "warning",
      );
    };
    window.addEventListener(OPEN_TAB_LINK_EVENT, handler);
    return () => window.removeEventListener(OPEN_TAB_LINK_EVENT, handler);
  }, [focusTabLink]);

  useEffect(() => {
    setTabLinkBridge({
      resolve: (ref) => resolveTabLink(tabLinkLayouts(), ref, mergedTabsSnapshot()),
      activeWorkspaceId: () => {
        const current = tabsRef.current;
        return current.tabsWorkspaceId === activeIdRef.current ? current.tabsWorkspaceId : null;
      },
      focus: focusTabLink,
      close: (workspaceId, tabIds) => {
        const current = tabsRef.current;
        const closed: string[] = [];
        const onScreen = current.tabsWorkspaceId === workspaceId;
        const layoutTabs = onScreen
          ? current.tabs
          : current.inactiveWorkspaceLayouts.find((layout) => layout.workspaceId === workspaceId)?.tabs ?? [];
        for (const tabId of tabIds) {
          const tab = layoutTabs.find((item) => item.id === tabId);
          if (!tab) {
            const merged = mergedTabsSnapshot().get(tabId);
            const host = merged && merged.workspaceId === workspaceId
              ? layoutTabs.find((item): item is TerminalTab => item.id === merged.hostTabId && item.kind === "terminal")
              : undefined;
            if (!merged || !host) continue;
            for (const leaf of collectLeaves(merged.root)) {
              if (findLeafByPaneId(host.root, leaf.paneId)) current.closeTerminalPaneInWorkspace(workspaceId, host.id, leaf.paneId);
            }
            closed.push(tabId);
          } else if (tab.kind === "preview") {
            current.closePreviewTab(tab.id);
            closed.push(tabId);
          } else if (!onScreen) {
            // A background layout only knows how to drop terminal panes; main
            // offers nothing else there.
            if (tab.kind !== "terminal") continue;
            for (const leaf of collectLeaves(tab.root)) {
              current.closeTerminalPaneInWorkspace(workspaceId, tab.id, leaf.paneId);
            }
            closed.push(tabId);
          } else if (tab.kind === "chat") {
            current.closeChatTabForRun(tab.id);
            closed.push(tabId);
          } else {
            current.closeTab(tab.id);
            closed.push(tabId);
          }
        }
        return closed;
      },
      split: (tabId, direction) => tabsRef.current.splitTabBeside(tabId, direction),
      unsplit: (tabId) => tabsRef.current.unsplitTab(tabId),
    });
    return () => setTabLinkBridge(null);
  }, [focusTabLink, tabLinkLayouts]);

  // codara_open_file: an agent's file opens as a kept (not preview) editor tab
  // of the agent's workspace. When that workspace is not on screen the user
  // is not pulled away from what they are doing: the tab opens when they go
  // there next.
  const pendingFileOpensRef = useRef(new Map<string, EditorOpenRequest[]>());
  const openEditorRequest = useCallback((request: EditorOpenRequest) => {
    tabsRef.current.openEditorTab(entryFromPath(request.path), { preview: false });
    if (request.line !== undefined) requestEditorReveal(request.path, { line: request.line });
  }, []);
  useEffect(() => {
    const workspaceId = tabs.tabsWorkspaceId;
    if (!workspaceId || workspaceId !== activeId) return;
    const queued = pendingFileOpensRef.current.get(workspaceId);
    if (!queued) return;
    pendingFileOpensRef.current.delete(workspaceId);
    for (const request of queued) openEditorRequest(request);
  }, [activeId, openEditorRequest, tabs.tabsWorkspaceId]);
  // A path from the file manager (src/main/desktop-command-socket.ts). Main
  // checked it and let the editor read the file. Optional for the same reason
  // as onDesktopNewTerminal.
  useEffect(
    () =>
      window.spark.windowControls.onDesktopOpenPath?.(async (request) => {
        if (visibleModalDialog()) return "ignored";
        if (request.kind === "folder") {
          await openFolderAsWorkspace(request.path);
          return "opened";
        }
        const workspaceId = activeIdRef.current;
        if (!workspaceId) return "no-workspace";
        if (tabsRef.current.tabsWorkspaceId === workspaceId) {
          openEditorRequest({ workspaceId, path: request.path });
        } else {
          const queued = pendingFileOpensRef.current.get(workspaceId) ?? [];
          pendingFileOpensRef.current.set(workspaceId, [...queued, { workspaceId, path: request.path }].slice(-10));
        }
        return "opened";
      }),
    [openEditorRequest, openFolderAsWorkspace],
  );

  useEffect(() => {
    setEditorOpenBridge({
      open: (request) => {
        if (!workspacesRef.current.some((workspace) => workspace.id === request.workspaceId)) {
          return { ok: false, reason: "workspace_closed" };
        }
        const current = tabsRef.current;
        if (current.tabsWorkspaceId === request.workspaceId && activeIdRef.current === request.workspaceId) {
          openEditorRequest(request);
          return { ok: true, shown: true };
        }
        const queued = (pendingFileOpensRef.current.get(request.workspaceId) ?? []).filter((item) => item.path !== request.path);
        pendingFileOpensRef.current.set(request.workspaceId, [...queued, request].slice(-10));
        return { ok: true, shown: false };
      },
    });
    return () => setEditorOpenBridge(null);
  }, [openEditorRequest]);

  // Expose a tab-creation entry point to the preview registry so the
  // spark-preview MCP bridge can auto-open a preview tab when a sub-agent
  // calls navigate without one already being open. The registered fn returns
  // the new tab id; the bridge then waits for PreviewStack to mount its
  // BrowserPaneHandle and drives the navigation.
  useEffect(() => {
    // Background opens preserve the user's current selection. The caller's
    // workspace and run identity must not follow whichever chat is selected.
    setOpenPreviewTabFn((url, runId, workspaceId, options) =>
      newPreviewTab(url, {
        runId,
        workspaceId,
        focus: false,
        partition: options?.partition,
        group: options?.group,
      }),
    );
    setClosePreviewTabFn(closePreviewTab);
    // An agent's `group` argument, for tabs it already has. Every loaded
    // layout is searched, so a tab stays in its own workspace's group.
    const loadedLayouts = (): WorkspaceTabs[] => {
      const current = tabsRef.current;
      const layouts: WorkspaceTabs[] = [];
      if (current.tabsWorkspaceId) {
        layouts.push({ workspaceId: current.tabsWorkspaceId, tabs: current.tabs });
      }
      for (const layout of current.inactiveWorkspaceLayouts) {
        layouts.push({ workspaceId: layout.workspaceId, tabs: layout.tabs });
      }
      return layouts;
    };
    setTabGroupBridge({
      groupOf: (tabId) => {
        for (const layout of loadedLayouts()) {
          const tab = layout.tabs.find((item) => item.id === tabId);
          if (tab) return tab.group?.name ?? null;
        }
        return null;
      },
      assignTab: (tabId, workspaceId, name) => {
        const layout = loadedLayouts().find((item) =>
          item.tabs.some((tab) => tab.id === tabId),
        );
        if (!layout || (workspaceId && layout.workspaceId !== workspaceId)) return null;
        return tabsRef.current.assignTabToNamedGroup(layout.workspaceId, tabId, name)?.name ?? null;
      },
      assignPane: (paneId, name) => {
        const located = locateTerminalPane(loadedLayouts(), paneId);
        if (!located) return null;
        return tabsRef.current.assignTabToNamedGroup(located.workspaceId, located.tabId, name)?.name ?? null;
      },
    });
    // An agent with no run works in the workspace of the pane it runs in.
    setLocatePaneWorkspaceFn((paneId) => {
      const current = tabsRef.current;
      const layouts: WorkspaceTabs[] = [];
      if (current.tabsWorkspaceId) {
        layouts.push({ workspaceId: current.tabsWorkspaceId, tabs: current.tabs });
      }
      for (const layout of current.inactiveWorkspaceLayouts) {
        layouts.push({ workspaceId: layout.workspaceId, tabs: layout.tabs });
      }
      return locateCallerPane(
        layouts,
        paneId,
        workspacesRef.current.map((workspace) => workspace.id),
        persistedTerminalPaneIds,
      )?.workspaceId ?? null;
    });
    // `codara-pane overlay` covers a terminal leaf of any workspace's layout;
    // a docked cell is not a terminal and has nothing to cover.
    setPaneOverlayHostLocator((paneId) => {
      const current = tabsRef.current;
      const layouts = [current.tabs, ...current.inactiveWorkspaceLayouts.map((layout) => layout.tabs)];
      for (const tabsOfLayout of layouts) {
        for (const tab of tabsOfLayout) {
          if (tab.kind !== "terminal") continue;
          const leaf = findLeafByPaneId(tab.root, paneId);
          if (leaf) return !isDockLeaf(leaf);
        }
      }
      return false;
    });
    return () => {
      setOpenPreviewTabFn(null);
      setClosePreviewTabFn(null);
      setTabGroupBridge(null);
      setLocatePaneWorkspaceFn(null);
      setPaneOverlayHostLocator(null);
    };
  }, [newPreviewTab, closePreviewTab]);

  // Shared terminal bridge: an MCP client or the Remote Access service asks
  // for a new terminal tab; we mint an origin-marked, UNFOCUSED tab
  // (newAgentTerminalTab never steals focus) and hand the paneId back so the
  // caller can write/read the PTY. The tab opens in the calling run's
  // workspace, else the workspace of the pane the calling agent runs in, else
  // the one on screen, and right beside that pane's tab when it is there. cwd
  // defaults to that workspace's cwd.
  //
  // Remembers where each bridge-owned pane was minted (survives the effect
  // re-running on tab-state changes) so destroy can reach a pane in a
  // background workspace's layout — plain closeTab only mutates the active
  // store.
  const agentTerminalPlacementsRef = useRef(
    new Map<
      string,
      { workspaceId: string | null; tabId: string; paneId: string; callerPaneId?: string }
    >(),
  );
  // Fingerprint of the last shareable-terminal inventory reported to main, so
  // the effect below (which re-runs on every tab-state change) only pings the
  // terminal bridge when a pane a phone could see actually appeared,
  // disappeared, or was retitled.
  const sharedTerminalFingerprintRef = useRef<string | null>(null);
  useEffect(() => {
    const workspaceLayouts = (): Array<{ workspaceId: string; tabs: Tab[] }> => {
      const layouts: Array<{ workspaceId: string; tabs: Tab[] }> = [];
      if (tabs.tabsWorkspaceId && validWorkspaceIds.has(tabs.tabsWorkspaceId)) {
        layouts.push({ workspaceId: tabs.tabsWorkspaceId, tabs: tabs.tabs });
      }
      for (const layout of tabs.inactiveWorkspaceLayouts) {
        if (validWorkspaceIds.has(layout.workspaceId)) layouts.push(layout);
      }
      return layouts;
    };
    const listShareableTerminals = (): ShareableStudioTerminal[] => {
      const layouts = workspaceLayouts();
      const shared: ShareableStudioTerminal[] = [];
      for (const layout of layouts) {
        for (const tab of layout.tabs) {
          if (tab.kind !== "terminal") continue;
          forEachTerminalLeaf(tab.root, (leaf) => {
            if (!isListedStudioTerminal(leaf)) return;
            shared.push({
              paneId: leaf.paneId,
              tabId: tab.id,
              workspaceId: layout.workspaceId,
              title: tab.title,
              ...(leaf.cwd ? { cwd: leaf.cwd } : {}),
              ...(tab.group ? { group: tab.group.name, groupId: tab.group.id } : {}),
              ...(leaf.agentOwner ? { agentOwner: leaf.agentOwner } : {}),
              ...(leaf.worker ? { agentPane: true as const } : {}),
              // Preserve all five agent runtimes (including pi and antigravity)
              // so paired phones render the matching engine identity.
              profile: leaf.agentSession?.runtime ?? "shell",
            });
          });
        }
      }
      return shared;
    };
    setListShareableStudioTerminalsFn(listShareableTerminals);
    setListDeliverablePanesFn(() => deliverablePanes(workspaceLayouts()));
    // Send main the inventory whenever any of it changes: main answers
    // terminal.list and its ownership checks from this copy, so they need no
    // round trip into a renderer that may be busy, and tells paired phones
    // when what they show changed. A burst of tab operations costs a string
    // compare per commit and one message per change.
    const inventory = listShareableTerminals();
    const fingerprint = JSON.stringify(inventory);
    if (fingerprint !== sharedTerminalFingerprintRef.current) {
      sharedTerminalFingerprintRef.current = fingerprint;
      // Optional-called: in dev the renderer can be hot-updated ahead of its
      // preload, and throwing here unmounts App — which unregisters every
      // bridge adapter and kills phone/MCP terminal creation with it.
      window.spark?.terminalBridge?.notifyInventoryChanged?.(inventory);
    }
    setCreateAgentTerminalFn((input) => {
      if (input.workspaceId && !validWorkspaceIds.has(input.workspaceId)) {
        throw new Error(
          `Cannot create a terminal for unknown workspace '${input.workspaceId}'.`,
        );
      }
      const callerPaneId = input.callerPaneId;
      const layouts: WorkspaceTabs[] = [];
      if (tabs.tabsWorkspaceId) {
        layouts.push({ workspaceId: tabs.tabsWorkspaceId, tabs: tabs.tabs });
      }
      for (const layout of tabs.inactiveWorkspaceLayouts) {
        layouts.push({ workspaceId: layout.workspaceId, tabs: layout.tabs });
      }
      const located = callerPaneId
        ? locateCallerPane(layouts, callerPaneId, validWorkspaceIds, persistedTerminalPaneIds)
        : null;
      const caller = located && validWorkspaceIds.has(located.workspaceId) ? located : null;
      const targetWorkspaceId = input.workspaceId ?? caller?.workspaceId;
      const targetWorkspaceCwd =
        input.workspaceCwd ??
        (targetWorkspaceId
          ? workspacesRef.current.find((w) => w.id === targetWorkspaceId)?.cwd
          : undefined);
      const cwd = input.cwd || targetWorkspaceCwd || activeWorkspace?.cwd || home;
      const callerTabId = caller?.tabId;
      const placeAfter =
        caller && callerTabId && caller.workspaceId === (targetWorkspaceId ?? tabs.tabsWorkspaceId)
          ? (current: readonly Tab[]) =>
              agentTerminalAnchor(current, callerTabId, (tabId) =>
                [...agentTerminalPlacementsRef.current.values()].some(
                  (placement) =>
                    placement.tabId === tabId && placement.callerPaneId === callerPaneId,
                ),
              )
          : undefined;
      const options = {
        cwd,
        autorun: input.command,
        title: input.title,
        origin: input.origin,
        nativeClaudeProfileId: input.nativeClaudeProfileId,
        placeAfter,
        requestedFromPane: input.requestedFromPane,
        group: input.group,
        openedBy: input.openedBy,
        agentOwner: input.agentOwner,
      };
      // A background run's terminal must not land in the ACTIVE workspace's
      // strip (same invariant as the spawn_terminals queue path). The hidden
      // mounted stack picks the tab up from its frozen layout and spawns the
      // PTY, so the returned paneId still comes online for write/read.
      if (targetWorkspaceId && targetWorkspaceId !== tabs.tabsWorkspaceId) {
        const minted = tabs.newAgentTerminalTabInWorkspace(targetWorkspaceId, options);
        agentTerminalPlacementsRef.current.set(minted.tabId, {
          workspaceId: targetWorkspaceId,
          tabId: minted.tabId,
          paneId: minted.paneId,
          ...(callerPaneId ? { callerPaneId } : {}),
        });
        return { ...minted, cwd };
      }
      const { tabId, paneId, group } = tabs.newAgentTerminalTab(options);
      const placementWorkspaceId =
        targetWorkspaceId ?? tabs.tabsWorkspaceId ?? activeWorkspace?.id ?? null;
      agentTerminalPlacementsRef.current.set(tabId, {
        workspaceId: placementWorkspaceId,
        tabId,
        paneId,
        ...(callerPaneId ? { callerPaneId } : {}),
      });
      return { tabId, paneId, cwd, ...(group ? { group } : {}) };
    });
    // Cleanup path for terminal.create: if the PTY never spawns (bad cwd), main
    // asks us to close the orphan tab so a failed create leaves nothing behind.
    setCloseAgentTerminalFn((tabId) => {
      const placed = agentTerminalPlacementsRef.current.get(tabId);
      agentTerminalPlacementsRef.current.delete(tabId);
      if (placed) {
        // Close the exact bridge-owned pane wherever the user has since moved
        // it; do not destroy unrelated panes that now share its tab.
        if (placed.workspaceId) {
          tabs.closeTerminalPaneInWorkspace(
            placed.workspaceId,
            placed.tabId,
            placed.paneId,
          );
        } else {
          tabs.closeTerminalPane(placed.tabId, placed.paneId);
        }
      }
      // A missing placement means the user already removed the pane and the
      // prune effect below retired its entry. Do not close the old tab id:
      // after a move/split it may now contain unrelated desktop panes.
    });
    return () => {
      setListShareableStudioTerminalsFn(null);
      setListDeliverablePanesFn(null);
      setCreateAgentTerminalFn(null);
      setCloseAgentTerminalFn(null);
    };
  }, [tabs, activeWorkspace?.cwd, activeWorkspace?.id, home, validWorkspaceIds]);

  // Boot handshake for main's renderer watchdog: React is mounted, the boot
  // splash is gone. If a loaded page never sends this, main escalates recovery
  // instead of leaving the user staring at the breathing-square splash.
  // Declared after the effect above, so on the first commit the pane list
  // reaches main before this does: once main counts the window ready, its copy
  // of the panes exists and terminal.list needs no round trip into the
  // renderer at its busiest moment.
  useEffect(() => {
    if (rendererReadySignaled) return;
    rendererReadySignaled = true;
    window.spark.app.signalReady?.();
  }, []);

  // The chunks a first chat open, composer shortcut or search would wait on,
  // fetched after the first frame while the window is idle.
  useEffect(() => {
    let cancelPreload: () => void = () => undefined;
    const frame = window.requestAnimationFrame(() => {
      cancelPreload = preloadWhenIdle([ChatStackPart.preload, SearchPanelPart.preload, FileSearchPanelPart.preload]);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      cancelPreload();
    };
  }, []);

  // A user may close or move a bridge-created pane before main later sends its
  // destroy notification. Keep the process-lifetime placement registry aligned
  // with the live layouts: update a moved pane's current tab, and forget an
  // entry once the pane no longer exists anywhere.
  useEffect(() => {
    const layouts: Array<{ workspaceId: string; tabs: Tab[] }> = [];
    if (tabs.tabsWorkspaceId && validWorkspaceIds.has(tabs.tabsWorkspaceId)) {
      layouts.push({ workspaceId: tabs.tabsWorkspaceId, tabs: tabs.tabs });
    }
    for (const layout of tabs.inactiveWorkspaceLayouts) {
      if (!validWorkspaceIds.has(layout.workspaceId)) continue;
      layouts.push({ workspaceId: layout.workspaceId, tabs: layout.tabs });
    }

    for (const [bridgeTabId, placement] of agentTerminalPlacementsRef.current) {
      let located: { workspaceId: string; tabId: string } | null = null;
      for (const layout of layouts) {
        const tab = layout.tabs.find(
          (item) =>
            item.kind === "terminal" &&
            findLeafByPaneId(item.root, placement.paneId) !== null,
        );
        if (tab) {
          located = { workspaceId: layout.workspaceId, tabId: tab.id };
          break;
        }
      }
      if (!located) {
        agentTerminalPlacementsRef.current.delete(bridgeTabId);
        continue;
      }
      if (
        located.workspaceId !== placement.workspaceId ||
        located.tabId !== placement.tabId
      ) {
        agentTerminalPlacementsRef.current.set(bridgeTabId, {
          ...placement,
          ...located,
        });
      }
    }
  }, [
    tabs.tabsWorkspaceId,
    tabs.tabs,
    tabs.inactiveWorkspaceLayouts,
    validWorkspaceIds,
  ]);
  const alternateScreenRevision = useSyncExternalStore(
    subscribeAlternateScreenPanes,
    alternateScreenPanesRevision,
  );
  const liveTerminalWorkspaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const placement of agentTerminalPlacementsRef.current.values()) {
      if (placement.workspaceId) ids.add(placement.workspaceId);
    }
    for (const layout of tabs.inactiveWorkspaceLayouts) {
      // Full-screen TUIs live in xterm's alternate buffer, which cannot be
      // flattened into a lossless text snapshot. Keep those renderers alive
      // while the screen is up, read from xterm itself so a stale or missing
      // agent badge cannot unload one; idle shells remain eligible for the
      // bounded warm-workspace policy below.
      if (hasLiveAgentTerminal(layout.tabs) || hasAlternateScreenTerminal(layout.tabs)) {
        ids.add(layout.workspaceId);
      }
    }
    // Placement and foreground-state mutations accompany a layout mutation;
    // those are the render-driving values for this ref-backed registry.
    return ids;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs.tabs, tabs.inactiveWorkspaceLayouts, alternateScreenRevision]);

  const handleTerminalPaneDropToTab = useCallback(
    (payload: TerminalPaneDragPayload, targetTabId?: string) => {
      if (targetTabId) {
        const target = tabs.tabs.find((tab) => tab.id === targetTabId);
        if (target && target.kind !== "terminal") {
          tabs.splitDrop(payload, targetTabId, { direction: "horizontal", position: "after" });
          return;
        }
        moveTerminalPane(payload.tabId, payload.paneId, targetTabId);
        return;
      }
      detachTerminalPaneToNewTab(payload.tabId, payload.paneId);
    },
    [moveTerminalPane, detachTerminalPaneToNewTab, tabs],
  );

  const handlePreviewUrlChange = useCallback(
    (id: string, url: string) => {
      // Reflect navigation back into the persisted tab state so a reload
      // restores the user where they were.
      setPreviewUrl(id, url);
    },
    [setPreviewUrl],
  );

  // ── Global keyboard shortcuts ──────────────────────────────────────────────

  // Capture-phase + stopImmediatePropagation in useGlobalShortcuts ensures
  // these chords win over xterm/CodeMirror panes that would otherwise eat
  // the keystroke. Cross-module side-effects (focus the chat composer, ask
  // other panels to toggle) are broadcast as `spark:*` CustomEvents so
  // listeners can wire up without prop drilling.
  // The browser tab on screen (or docked in the focused cell) starts pointing
  // or commenting; BrowserPane listens for its own tab id.
  const targetBrowserTabId = useCallback((): string | null => {
    let active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
    if (active?.kind === "terminal") {
      const pane = findLeafByPaneId(active.root, active.activePaneId);
      const contentId = pane && isDockLeaf(pane) ? pane.content.tabId : null;
      active = visibleWorkbenchTabs.find((tab) => tab.id === contentId);
    }
    return active?.kind === "preview" ? active.id : null;
  }, [activeVisibleTabId, visibleWorkbenchTabs]);
  const dispatchBrowserPoint = useCallback(
    (mode: "pick" | "comment") => {
      const tabId = targetBrowserTabId();
      if (!tabId) return;
      window.dispatchEvent(new CustomEvent("spark:browser-point", { detail: { tabId, mode } }));
    },
    [targetBrowserTabId],
  );
  // F11 acts on the tab already full screen, so it steps on to the display.
  const dispatchBrowserAction = useCallback(
    (action: "fullScreen" | "devTools") => {
      const tabId = (action === "fullScreen" ? browserFullScreen().tabId : null) ?? targetBrowserTabId();
      if (!tabId) return;
      window.dispatchEvent(new CustomEvent("spark:browser-action", { detail: { tabId, action } }));
    },
    [targetBrowserTabId],
  );

  const shortcutHandlers = useMemo<ShortcutHandlers>(
    () => ({
      "shortcuts.open": () => setShortcutsOpen((open) => !open),
      "runSwitcher.open": () => setRunSwitcherOpen((open) => !open),
      "sessions.openPicker": () => {
        // As with the jump palette: not under another dialog holding the keyboard.
        const modal = visibleModalDialog();
        if (modal && !modal.matches('[data-testid="session-picker"]')) return;
        setSessionPicker((open) => (open ? null : {}));
      },
      "jump.open": () => {
        // Not over another dialog (Settings, Fix with agent, quick commands):
        // the palette would open under it while the dialog keeps the keyboard.
        // The palette itself is a modal, so the chord still closes it.
        const modal = visibleModalDialog();
        if (modal && !modal.matches('[data-testid="jump-palette"]')) return;
        setJumpPaletteOpen((open) => !open);
      },
      "workspace.selectByIndex": (event) => {
        handleSelectWorkspaceByIndex(event);
      },
      "agents.openPinned": (event) => {
        const digit = digitFromEvent(event);
        if (digit === null) return;
        // A number nobody holds keeps what these keys did before pins had
        // numbers: the workspace at that place in the rail. Only a number
        // with neither a holder nor a workspace says how to give one.
        if (!isAgentPinHeld(digit) && handleSelectWorkspaceByIndex(event)) return;
        openPinnedAgent(digit);
      },
      "workspace.back": () => {
        workspaceJump.back();
      },
      "workspace.forward": () => {
        workspaceJump.forward();
      },
      "settings.open": () => {
        setSettingsOpen(true);
        window.dispatchEvent(new CustomEvent("spark:open-settings"));
      },
      "capabilities.open": () => window.dispatchEvent(new CustomEvent("spark:open-capabilities")),
      "feedback.open": () => window.dispatchEvent(new CustomEvent("spark:open-feedback")),
      "session.openInspector": () => setInspectorOpen((open) => !open),
      "automations.open": () => tabs.openAutomationsTab(),
      "usage.open": () => tabs.openUsageTab(),
      "review.open": () => tabs.openReviewTab(),
      "worktrees.cleanup": () => openWorktreeCleanup(activeIdRef.current),
      // The Cora Board is a chat sub-view now (no top-level tab). The chord
      // focuses the active chat's Board view; the chatView state lives inside
      // the Workspace component, so this is broadcast like the other
      // cross-module chords and handled there.
      "board.open": () =>
        window.dispatchEvent(new CustomEvent("spark:open-cora-board")),
      "composer.focus": () => {
        // Composer shortcut focuses the active chat if any, otherwise opens
        // (or creates) a draft so the user has somewhere to type.
        tabs.openChatTab({ runId: activeRunIdRef.current, focus: true });
        void sendToComposer("spark:focus-composer", ChatStackPart.preload);
      },
      "sidebar.toggleLeft": () => {
        handleToggleLeft();
        window.dispatchEvent(new CustomEvent("spark:toggle-left-sidebar"));
      },
      "sidebar.toggleRight": () => {
        handleToggleRight();
        window.dispatchEvent(new CustomEvent("spark:toggle-sidebar"));
      },
      "chat.new": () => handleNewChat(),
      "search.open": () => {
        setFileSearchOpen(false);
        setSearchOpen(true);
        window.dispatchEvent(new CustomEvent("spark:open-search"));
      },
      "terminal.toggle": () => {
        // Without the bottom strip the chord now spawns or focuses a
        // terminal tab. If a terminal tab already exists and is active,
        // fall back to cycling to the next one for parity with the
        // "toggle visible terminal" mental model.
        const existing = visibleWorkbenchTabs.find((t) => t.kind === "terminal");
        if (!existing) {
          handleNewTerminalTab();
          return;
        }
        if (activeVisibleTabId === existing.id) {
          // Find any other terminal to cycle to; otherwise leave the
          // current one selected.
          const others = visibleWorkbenchTabs.filter((t) => t.kind === "terminal" && t.id !== existing.id);
          if (others.length > 0) tabs.setActiveTab(others[0].id);
        } else {
          tabs.setActiveTab(existing.id);
        }
      },
      // A focused viewer (an image, a PDF, a document) zooms its content;
      // anywhere else the keys zoom the whole window.
      "view.zoomIn": () => routeZoom("in") || window.spark.view.zoomBy(1),
      "view.zoomOut": () => routeZoom("out") || window.spark.view.zoomBy(-1),
      "view.zoomReset": () => routeZoom("reset") || window.spark.view.setZoomLevel(0),
      "view.selectByIndex": (event) => {
        const index = Number.parseInt(event.key, 10);
        if (Number.isFinite(index) && index >= 1) {
          const target = visibleWorkbenchTabs[index - 1];
          if (target) tabs.setActiveTab(target.id);
        }
        // Keep the legacy event so any listener (e.g. right panel run
        // selector) can also respond.
        window.dispatchEvent(
          new CustomEvent("spark:select-view", { detail: { index } }),
        );
      },
      "tab.newTerminal": handleNewTerminalTab,
      "terminal.newBalancedPane": handleNewBalancedTerminalPane,
      "tab.newEditor": handleNewEditorTab,
      "tab.newPreview": handleNewPreviewTab,
      "tab.newWhiteboard": handleNewWhiteboard,
      "worker.newClaude": () => handleNewWorkerPane(CLAUDE_LAUNCH_COMMAND),
      "worker.newCodex": () => handleNewWorkerPane(CODEX_LAUNCH_COMMAND),
      "worker.newGrok": () => handleNewWorkerPane(GROK_LAUNCH_COMMAND),
      "worker.newPi": () => handleNewWorkerPane(PI_LAUNCH_COMMAND),
      "worker.claudeSessions": () => offerWorkerPane("claude", CLAUDE_LAUNCH_COMMAND),
      "worker.codexSessions": () => offerWorkerPane("codex", CODEX_LAUNCH_COMMAND),
      "worker.grokSessions": () => offerWorkerPane("grok", GROK_LAUNCH_COMMAND),
      "worker.piSessions": () => offerWorkerPane("pi", PI_LAUNCH_COMMAND),
      "tab.close": () => {
        if (!activeVisibleTabId) return;
        const active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
        // Chat tabs close-and-stick through handleCloseChatTab — the SAME path
        // as the tab's × button — so the dismissed-run marker is recorded AND
        // the active run / inner-strip artifacts are cleared. Routing straight
        // to closeChatTabForRun here would skip that activeRunId cleanup and
        // strand the run's Runs/worker inner strip under no chat panel.
        // closeTab no-ops on chat tabs by design. Everything else closes
        // through the generic path.
        if (active?.kind === "terminal" && countTerminalPanes(active.root) > 1) {
          const paneId = active.activePaneId;
          confirmUserClose(tabs.tabs, [{ tabId: active.id, paneId }], () => tabs.closeTerminalPane(active.id, paneId));
        } else if (active?.kind === "chat") {
          handleCloseChatTab(active.id);
        } else {
          const tabId = activeVisibleTabId;
          confirmUserClose(tabs.tabs, [{ tabId }], () => tabs.closeTab(tabId));
        }
      },
      "tab.closeOthers": () => {
        const keepId = activeVisibleTabId;
        if (!keepId) return;
        // A confirmed close stops only the tabs the question listed, never one
        // that opened while it was asked.
        const targets = closeOthersTargets(tabs.tabs, keepId);
        confirmUserClose(tabs.tabs, targets, (confirmed) => {
          if (!confirmed) {
            tabs.closeOthers(keepId);
            return;
          }
          for (const target of targets) tabs.closeTab(target.tabId);
          if (tabsRef.current.tabs.some((tab) => tab.id === keepId)) tabs.setActiveTab(keepId);
        });
      },
      "tab.cycleNext": () => {
        // Tabs folded into a collapsed group are skipped, as in Chrome.
        const cycle = visibleWorkbenchTabs.filter(
          (tab) => !tab.group?.collapsed || tab.id === activeVisibleTabId,
        );
        if (!activeVisibleTabId || cycle.length === 0) return;
        const idx = cycle.findIndex((tab) => tab.id === activeVisibleTabId);
        const next = cycle[(Math.max(0, idx) + 1) % cycle.length];
        if (next) tabs.setActiveTab(next.id);
      },
      "tab.cyclePrev": () => {
        const cycle = visibleWorkbenchTabs.filter(
          (tab) => !tab.group?.collapsed || tab.id === activeVisibleTabId,
        );
        if (!activeVisibleTabId || cycle.length === 0) return;
        const idx = cycle.findIndex((tab) => tab.id === activeVisibleTabId);
        const prev = cycle[(Math.max(0, idx) - 1 + cycle.length) % cycle.length];
        if (prev) tabs.setActiveTab(prev.id);
      },
      "terminal.focusNext": () => focusNextTerminal("workspace"),
      "terminal.focusNextAll": () => focusNextTerminal("all"),
      "tab.group": () => {
        const active = visibleWorkbenchTabs.find((tab) => tab.id === activeVisibleTabId);
        if (!active || isRunOwnedTab(active)) return;
        const groupId = active.group?.id ?? tabs.createTabGroup(active.id);
        window.dispatchEvent(new CustomEvent(TAB_GROUP_MENU_EVENT, { detail: { groupId } }));
      },
      "tab.ungroup": () => {
        const active = visibleWorkbenchTabs.find((tab) => tab.id === activeVisibleTabId);
        if (active?.group) tabs.removeTabFromGroup(active.id);
      },
      "terminal.splitRight": () => {
        // The active workbench tab dictates which split happens — we only
        // act on terminal tabs so this chord is a no-op anywhere else.
        const active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
        if (!active || active.kind !== "terminal") return;
        tabs.splitTerminalPane(active.id, active.activePaneId, "horizontal");
      },
      "terminal.splitDown": () => {
        const active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
        if (!active || active.kind !== "terminal") return;
        tabs.splitTerminalPane(active.id, active.activePaneId, "vertical");
      },
      "terminal.closePane": () => {
        const active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
        if (!active || active.kind !== "terminal") return;
        const paneId = active.activePaneId;
        confirmUserClose(tabs.tabs, [{ tabId: active.id, paneId }], () => tabs.closeTerminalPane(active.id, paneId));
      },
      "terminal.toggleZoom": () => {
        const active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
        if (!active || active.kind !== "terminal") return;
        tabs.toggleTerminalPaneZoom(active.id, active.activePaneId);
      },
      "terminal.copyContext": () => {
        const active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
        if (!active || active.kind !== "terminal") {
          emitLocalToast("Nothing to copy", "Select a terminal tab first.", "warning");
          return;
        }
        void copyTerminalContext(active.activePaneId);
      },
      "quickCommands.open": () => requestQuickCommands({ action: "palette" }),
      // Model / effort chords. A chat routes to the composer's own pill
      // handlers (identical to clicking them); a live CLI pane gets `/model`
      // typed at its REPL, which opens Claude Code's / Codex's own picker.
      "agent.cycleModel": () => {
        const target = resolveAgentChordTarget(visibleWorkbenchTabs, activeVisibleTabId);
        if (target.kind === "chat") {
          window.dispatchEvent(new CustomEvent("spark:cycle-model"));
          return;
        }
        if (target.kind === "terminal") {
          // Bracketed paste + submit, the same path autorun uses, so the CLI
          // receives it exactly as if the user had typed it. For Claude Code
          // the draft is stashed first (its own Ctrl+S) so a half-written
          // message is not submitted with "/model" glued onto its end; it
          // restores the draft itself once the picker closes.
          void window.spark.pty.inject(target.paneId, "/model", {
            submit: true,
            stashDraft: target.runtime === "claude",
          });
          return;
        }
        emitLocalToast(
          "Nothing to switch models on",
          "Open a Cora chat, or focus a terminal pane running Claude or Codex.",
          "warning",
        );
      },
      "agent.cycleEffort": () => {
        const target = resolveAgentChordTarget(visibleWorkbenchTabs, activeVisibleTabId);
        if (target.kind === "chat") {
          window.dispatchEvent(new CustomEvent("spark:cycle-effort"));
          return;
        }
        if (target.kind === "terminal") {
          // Claude Code has a real mid-session command for this: `/effort`
          // ("Set effort level for model usage"), which with no argument opens
          // its own picker. `--effort` is ALSO a spawn-time flag — that is what
          // the chat backend respawns for — but a live pane needs no respawn,
          // it just needs the command typed at it, exactly like `/model`.
          //
          // Codex has no effort command of its own; its TUI changes reasoning
          // depth inside the model picker, so send that and say why, rather
          // than silently opening a menu the user didn't ask for.
          if (target.runtime === "codex") {
            void window.spark.pty.inject(target.paneId, "/model", { submit: true });
            emitLocalToast(
              "Opened Codex's model picker",
              "Codex sets reasoning effort there rather than in a command of its own.",
            );
            return;
          }
          // Pi calls reasoning depth its thinking level; `/thinking` with no
          // argument opens its picker.
          if (target.runtime === "pi") {
            void window.spark.pty.inject(target.paneId, "/thinking", { submit: true });
            return;
          }
          // Grok has no Ctrl+S stash either, so only Claude Code gets the
          // draft parked before the command.
          void window.spark.pty.inject(target.paneId, "/effort", {
            submit: true,
            stashDraft: target.runtime === "claude",
          });
          return;
        }
        emitLocalToast(
          "Nothing to set the effort on",
          "Open a Cora chat, or focus a terminal pane running Claude or Codex.",
          "warning",
        );
      },
      // Both pickers are chat-only: a terminal's equivalent is the CLI's own
      // `/model` TUI, which agent.cycleModel already opens.
      "agent.openModelPicker": () => {
        tabs.openChatTab({ runId: activeRunIdRef.current, focus: true });
        void sendToComposer("spark:open-model-picker", ChatStackPart.preload);
      },
      "agent.openEffortPicker": () => {
        tabs.openChatTab({ runId: activeRunIdRef.current, focus: true });
        void sendToComposer("spark:open-thinking-picker", ChatStackPart.preload);
      },
      // Only the visible chat's composer listens (suspendGlobalEvents), and it
      // acts only while its run has something to stop.
      "chat.stop": () => {
        window.dispatchEvent(new CustomEvent("spark:stop-chat"));
      },
      "markdown.togglePreview": () => {
        let active = visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId);
        if (active?.kind === "terminal") {
          const pane = findLeafByPaneId(active.root, active.activePaneId);
          const contentId = pane && isDockLeaf(pane) ? pane.content.tabId : null;
          active = visibleWorkbenchTabs.find((tab) => tab.id === contentId);
        }
        if (!active || active.kind !== "editor") return;
        if (!/\.(md|markdown|mdown|mkd|mkdn)$/i.test(active.path)) return;
        window.dispatchEvent(new CustomEvent("spark:markdown.togglePreview"));
      },
      // Only a focused file editor listens; it saves the opposite of what the
      // file does now as the user's own choice.
      "editor.toggleWordWrap": () => {
        window.dispatchEvent(new CustomEvent("spark:editor.toggleWordWrap"));
      },
      "browser.pickElement": () => dispatchBrowserPoint("pick"),
      "browser.comment": () => dispatchBrowserPoint("comment"),
      "browser.fullScreen": () => dispatchBrowserAction("fullScreen"),
      "browser.devTools": () => dispatchBrowserAction("devTools"),
    }),
    [
      handleNewBalancedTerminalPane,
      handleNewChat,
      handleNewEditorTab,
      handleNewPreviewTab,
      handleNewTerminalTab,
      handleNewWhiteboard,
      handleNewWorkerPane,
      offerWorkerPane,
      handleCloseChatTab,
      handleToggleLeft,
      handleToggleRight,
      activeVisibleTabId,
      dispatchBrowserPoint,
      dispatchBrowserAction,
      handleSelectWorkspaceByIndex,
      tabs,
      visibleWorkbenchTabs,
      workspaceJump,
      focusNextTerminal,
    ],
  );

  const shortcutPreferences = preferences;
  const bindingTable = useMemo(
    () => buildBindingTable(shortcutPreferences.keybindings),
    [shortcutPreferences.keybindings],
  );
  const runShortcutCommand = useGlobalShortcuts(bindingTable, shortcutHandlers, {
    // While the Keybindings settings recorder is active, suppress all
    // shortcuts so chords like Ctrl+Tab can be captured for rebinding
    // instead of triggering their currently bound command.
    isDisabled: (id, event) => {
      if (isRecording()) return true;
      // Bare F11 and F12 belong to terminals and editors unless a browser tab
      // is the one they would act on.
      if ((id === "browser.fullScreen" || id === "browser.devTools") && !browserFullScreen().tabId && !targetBrowserTabId()) return true;
      if (onboardingOpen && document.querySelector(".onboarding-dialog")) return true;
      // The open jump palette answers Mod+1..6 itself.
      if (jumpPaletteOpen && id === "view.selectByIndex") return true;
      // A switch behind a dialog would land out of sight.
      if ((id === "terminal.focusNext" || id === "terminal.focusNextAll") && visibleModalDialog()) {
        return true;
      }
      // A terminal tab opened behind Settings or another modal dialog appears
      // out of sight, so the chord stays with the dialog.
      if (id === "tab.newTerminal" && visibleModalDialog()) return true;
      if (
        id === "workspace.selectByIndex" ||
        id === "agents.openPinned" ||
        id === "workspace.back" ||
        id === "workspace.forward"
      ) {
        // Switching workspaces behind a dialog (the jump palette, Settings,
        // Fix with agent) happens out of sight and leaves the dialog
        // describing the old workspace.
        if (visibleModalDialog()) return true;
        // Windows and Linux bind these to Alt+1..9, Alt+Shift+1..9 and
        // Alt+[ ]. Full-screen terminal programs (irssi, weechat, nano, mc)
        // use those keys, so they keep them while one has the keyboard. A
        // shell prompt or an agent CLI still gives them to Codara.
        if (!IS_MAC && event.target instanceof Element) {
          const session = event.target.closest(".codara-terminal-session");
          const paneId = session?.getAttribute("data-pane-id");
          if (
            paneId &&
            isTerminalPaneInAlternateScreen(paneId) &&
            !focusedPaneRunsAgent(visibleWorkbenchTabs, activeVisibleTabId)
          ) {
            return true;
          }
        }
      }
      // Mod+Shift+V is also the terminal's paste chord. The preview toggle only
      // acts on a focused markdown editor, so swallowing it at capture phase
      // over a terminal left the paste undelivered (an agent CLI read the
      // leftover ^V as a bare "v").
      if (
        id === "markdown.togglePreview" &&
        event.target instanceof Element &&
        event.target.closest(".codara-terminal-session")
      ) {
        return true;
      }
      // Alt+Z is also a shell's meta-z (readline, zsh), and the toggle only
      // acts on a file editor, so a terminal keeps the key.
      if (terminalKeepsChord(id, event.target)) return true;
      // The terminal split chords only act on terminal tabs; swallowing them
      // at capture phase elsewhere would kill surface-local bindings that
      // share the chord (the whiteboard's Ctrl+D duplicate).
      if (
        (id === "terminal.splitRight" || id === "terminal.splitDown") &&
        visibleWorkbenchTabs.find((t) => t.id === activeVisibleTabId)?.kind !== "terminal"
      ) {
        return true;
      }
      // Ctrl+M is ASCII CR and Ctrl+N is readline's next-history, so these
      // chords must not be swallowed over a PLAIN shell. Inside a pane whose
      // CLI agent is live they are captured on purpose — that is the whole
      // point of the binding — and they act on chat tabs everywhere else.
      if (
        (id === "agent.cycleModel" || id === "agent.cycleEffort") &&
        resolveAgentChordTarget(visibleWorkbenchTabs, activeVisibleTabId).kind === "none" &&
        event.target instanceof Element &&
        event.target.closest(".xterm") !== null
      ) {
        return true;
      }
      // Ctrl+L is the native readline/terminal clear chord on Windows and
      // Linux. The app-level "focus Cora" binding also resolves to Ctrl+L on
      // those platforms, so let xterm own it while a terminal has focus. On
      // macOS the Cora binding is Cmd+L and does not conflict with Ctrl+L.
      return (
        id === "composer.focus" &&
        !IS_MAC &&
        event.target instanceof Element &&
        event.target.closest(".xterm") !== null
      );
    },
  });

  // A desktop-wide Ctrl+T reaches Studio through the desktop command socket
  // instead of the keyboard (src/main/desktop-command-socket.ts). Optional
  // because `npm run dev` never rebuilds the preload, so after a fast-forward
  // this can run against one that predates it, and a throw here takes the
  // whole window down.
  useEffect(
    () => window.spark.windowControls.onDesktopNewTerminal?.(() => runShortcutCommand("tab.newTerminal")),
    [runShortcutCommand],
  );

  // Resolved keybind hints for the tab-strip "+" picker. Derived from the
  // effective binding table so the menu always shows the user's actual chord
  // (rebinds included) with the right platform glyphs, and shows nothing when
  // a command is unbound. Memoized on bindingTable so TabBar's React.memo
  // identity holds across unrelated App renders. Each picker row maps to the
  // command that performs the SAME action as its onNew* handler.
  const pickerHints = useMemo<PickerHints>(
    () => ({
      chat: hintForCommand(bindingTable, "chat.new"),
      terminal: hintForCommand(bindingTable, "tab.newTerminal"),
      preview: hintForCommand(bindingTable, "tab.newPreview"),
      sessions: hintForCommand(bindingTable, "sessions.openPicker"),
    }),
    [bindingTable],
  );

  const onTerminalPaneExit = useCallback(
    (tabId: string, paneId: string, info?: PtyExitInfo) => {
      paneRuntimeRef.current.delete(paneId);
      if (!isAppTearingDown() && capturingPanesRef.current.has(paneId)) {
        confirmedAgentExitAtRef.current.set(paneId, Date.now());
      }
      const t = tabsRef.current;
      const tab = t.tabs.find((item) => item.id === tabId);
      if (!tab || tab.kind !== "terminal") return;
      const leaf = findLeafByPaneId(tab.root, paneId);
      if (!leaf) return;
      // Agent hibernation stopped this agent on the user's behalf: its session
      // stays the pane's running one and its chip stays as it was. The pane
      // resumes it when the user asks (useTerminalSession wakeFromSleep).
      if (info?.hibernated) return;
      if (isCleanShellExit(leaf, info)) {
        // No reseed: a fresh shell would hand back the terminal that just
        // ended. The option covers split panes too, because two that exit
        // before a render each still see a split here.
        if (tab.root.kind === "leaf") t.closeTab(tabId);
        else t.closeTerminalPane(tabId, paneId, { allowEmptyWorkspace: true });
        return;
      }
      // The shell died, taking any foreground agent with it — a pointer left
      // `active` here would wrongly restore on the next boot. The poller's
      // running:false usually lands first; this covers a pty that dies without
      // the TUI ever leaving alt-screen (kill, crash, window-manager teardown).
      //
      // EXCEPT during app teardown: at quit, disposeAllGraceful kills every
      // pane's shell, firing pty:exit into the still-alive renderer. Deactivating
      // here would persist active:false and DROP the boot-once resume — the pane
      // comes back a plain shell and the user has to `--resume` by hand. When the
      // app is tearing down, the agent WAS running (we're the ones killing it),
      // so keep active:true so the next launch resumes it. Which quit path won
      // the race with the final persist was the "resume only works sometimes" bug.
      if (leaf.agentSession?.active && !isAppTearingDown()) {
        t.setLeafAgentSession(tabId, paneId, { ...leaf.agentSession, active: false });
      }
      if (!leaf.worker) return;
      // Only Cora ends a worker, so a teardown Codara itself performed is never
      // a crash: main flags those with PtyExitInfo.sanctioned (orchestration
      // disposing a finished worker's host shell, the app-quit sweep), and app
      // teardown is double-covered by the renderer's own flag. pty.kill() is a
      // SIGHUP, reported as exitCode 0 + signal 1, so exit status cannot make
      // this distinction: reading it as one is what repainted every accepted
      // worker "crashed" the moment Cora disposed its pane.
      const sanctioned = info?.sanctioned === true || isAppTearingDown();
      // D5 (error). An unsanctioned non-zero pty exit is a crash, not a clean
      // finish. Keep the chip visible so the user sees the failure in red rather
      // than the pane silently dropping its badge. Manual chips keep the exit
      // status heuristic: a user typing `exit` in their own agent pane is a
      // normal quit, and only an abnormal status makes it a crash.
      const abnormal =
        !!info && (info.exitCode !== 0 || (typeof info.signal === "number" && info.signal !== 0));
      const crashed = abnormal && !sanctioned;
      // Manual chips (user-typed claude/codex, or AddPane menu launches) and
      // legacy chips without an explicit source have no lifecycle outside the
      // pane. Clear them outright when the PTY dies so an idle shell never keeps
      // displaying a stale "DONE" badge after the agent quits — UNLESS it
      // crashed, in which case we surface the error state instead of hiding it.
      if (leaf.worker.source !== "spark") {
        if (crashed) {
          t.setLeafWorker(tabId, paneId, {
            ...leaf.worker,
            agentRunning: false,
            runtimeState: "error",
          });
          return;
        }
        t.setLeafWorker(tabId, paneId, null);
        return;
      }
      // A PTY exit is not the worker completion signal. Codara-owned panes move
      // to "done" only when orchestration emits worker_attempt.finished.
      //
      // A worker that already reached "done" is settled: its outcome is the run
      // record's, and no later pty exit may repaint it, whatever the exit status
      // says. (Cora disposes the idle host shell right after acceptance, and
      // sweepDeadSessions synthesizes exitCode -1 for every dead shell after a
      // wake-from-sleep: both used to land on a finished pane as "crashed".)
      // The inverse holds too: a worker pane whose pty dies with no "done"
      // behind it died on its own, so the chip says crashed no matter how clean
      // the exit status looked. Only Cora ends a worker.
      const settled =
        leaf.worker.state === "done" ||
        leaf.worker.runtimeState === "done" ||
        finishedWorkerAttemptsRef.current.has(paneId);
      const workerCrashed = !sanctioned && !settled;
      t.setLeafWorker(tabId, paneId, {
        ...leaf.worker,
        agentRunning: false,
        ...(workerCrashed ? { runtimeState: "error" as const } : {}),
      });
    },
    [],
  );

  // A kept-alive hidden stack shows its workspace's frozen layout, so only the
  // close follows the exit there; its other pane state stays as it was.
  const onHiddenTerminalPaneExit = useCallback(
    (_tabId: string, paneId: string, info?: PtyExitInfo) => {
      const t = tabsRef.current;
      const owner = t.findTerminalPaneInInactiveWorkspaces(paneId);
      if (owner && isCleanShellExit(owner.leaf, info)) {
        t.closeTerminalPaneInWorkspace(owner.workspaceId, owner.tabId, paneId);
      }
    },
    [],
  );

  // useTerminalSession sniffs the PTY byte stream for the alt-screen toggle
  // every Ink TUI (claude / codex) emits and tells us when one enters or
  // leaves. We use it to add a "manual" worker chip the moment the user
  // types `codex`/`claude` in any shell pane, and to clear it again the
  // moment they Ctrl+C out — the chip means "an agent is live in this
  // pane" and nothing more, so once the agent quits the pane shows no chip
  // at all (rather than a lingering "DONE" badge).
  // Cora-orchestrated workers (source="spark") keep their completion
  // lifecycle in the run store, but the terminal chip still follows the
  // foreground process: when Claude/Codex returns to the shell prompt, the
  // pane stops advertising an active agent.
  const onTerminalPaneAgentState = useCallback(
    (
      tabId: string,
      paneId: string,
      state: TerminalAgentForegroundState,
    ) => {
      if (state.running) {
        confirmedAgentExitAtRef.current.delete(paneId);
      } else if (
        state.exitConfirmed === true &&
        capturingPanesRef.current.has(paneId)
      ) {
        confirmedAgentExitAtRef.current.set(paneId, Date.now());
      }
      // Mirror alt-screen / TUI activity into the pane runtime tracker so
      // the worker keybind has a foolproof "do not take over" signal even
      // when banner detection didn't recognise the runtime. Updated for
      // both known (claude/codex) and unknown (runtime=null)
      // TUIs — the moment the PTY enters alt-screen mode it's no longer
      // safe to inject the launch command.
      const runtimeEntry =
        paneRuntimeRef.current.get(paneId) ?? { lastActivityAt: 0 };
      // Previous TUI state, read BEFORE the overwrite below: capture re-arms
      // only on a genuine not-running → running transition, not on the
      // poller's repeated running:true emissions for one live TUI.
      const wasRunning = runtimeEntry.altScreenActive === true;
      runtimeEntry.altScreenActive = state.running;
      paneRuntimeRef.current.set(paneId, runtimeEntry);
      const t = tabsRef.current;
      const tab = t.tabs.find((item) => item.id === tabId);
      if (!tab || tab.kind !== "terminal") return;
      const leaf = findLeafByPaneId(tab.root, paneId);
      if (!leaf) return;
      // Capture this pane's CLI session id when a claude/codex agent is
      // detected running, so a future reopen can `--resume` it. Discovery is
      // by newest transcript CREATED in the last minute for this cwd, so it
      // works for every launch path (keybind, picker, drag, inject, or a plain
      // `claude` the user typed).
      //
      // Two arms:
      // - Initial capture: the pane has no pointer yet.
      // - Re-capture: a NEW agent run just started (wasRunning=false) in a pane
      //   whose pointer is old. Without this the pointer is write-once — start
      //   a fresh conversation in the same pane and reopen would resume the
      //   previous one. The age guard keeps a just-minted `--session-id`
      //   pointer (keybind launch, seconds old when the TUI is first detected)
      //   from being clobbered by a discovery race. Discovery only matches
      //   transcripts CREATED within the last minute, so a `--resume` of an
      //   existing session (old file, appended in place) finds nothing and the
      //   pointer correctly stays put — while a genuinely new session (new
      //   file) takes over the pointer. For Codex this also keeps the chain
      //   alive if `codex resume` writes a fresh rollout file per run.
      const pointerAgeMs = leaf.agentSession?.capturedAt
        ? Date.now() - Date.parse(leaf.agentSession.capturedAt)
        : Number.POSITIVE_INFINITY;
      const shouldCapture =
        !leaf.agentSession?.sessionId ||
        (!wasRunning && !(pointerAgeMs < 90_000));
      if (
        state.running &&
        (state.runtime === "claude" || state.runtime === "codex" || state.runtime === "grok") &&
        shouldCapture &&
        !capturingPanesRef.current.has(paneId)
      ) {
        const capRuntime = state.runtime;
        const capCwd = leaf.cwd ?? paneRuntimeRef.current.get(paneId)?.cwd;
        if (capCwd) {
          capturingPanesRef.current.add(paneId);
          // Session ids already bound to OTHER panes (any tab, any runtime).
          // Discovery must never rebind one of these to this pane: two agents
          // launched in the same cwd inside the discovery window would both
          // bind the newest transcript, and the earlier pane's conversation
          // would silently drop out of restore.
          const excludeSessionIds: string[] = [];
          const collectBoundSessions = (node: PaneNode): void => {
            if (node.kind === "leaf") {
              if (node.paneId !== paneId && node.agentSession?.sessionId) {
                excludeSessionIds.push(node.agentSession.sessionId);
              }
              return;
            }
            collectBoundSessions(node.a);
            collectBoundSessions(node.b);
          };
          for (const otherTab of t.tabs) {
            if (otherTab.kind === "terminal") collectBoundSessions(otherTab.root);
          }
          const captureStartedAt = Date.now();
          void window.spark.agentSession
            .capture({
              runtime: capRuntime,
              paneId,
              nativeCodexProfileId:
                leaf.agentSession?.nativeCodexProfileId ??
                leaf.worker?.nativeCodexProfileId,
              nativeClaudeProfileId:
                leaf.agentSession?.nativeClaudeProfileId ??
                leaf.worker?.nativeClaudeProfileId,
              nativeGrokProfileId:
                leaf.agentSession?.nativeGrokProfileId ??
                leaf.worker?.nativeGrokProfileId,
              cwd: capCwd,
              sinceMs: Date.now() - 60_000,
              excludeSessionIds,
            })
            .then((res) => {
              if (res) {
                // Capture polls up to 15s; a SessionStart hook event (exact
                // identity, agentSession.onStarted above) may have rebound the
                // pane meanwhile. Never let this heuristic overwrite it.
                const tNow = tabsRef.current;
                const tabNow = tNow.tabs.find((item) => item.id === tabId);
                const leafNow =
                  tabNow?.kind === "terminal" ? findLeafByPaneId(tabNow.root, paneId) : null;
                const pointerCapturedAt = leafNow?.agentSession?.capturedAt
                  ? Date.parse(leafNow.agentSession.capturedAt)
                  : 0;
                if (pointerCapturedAt > captureStartedAt) return;
                tNow.setLeafAgentSession(tabId, paneId, {
                  runtime: capRuntime,
                  sessionId: res.sessionId,
                  cwd: capCwd,
                  transcriptPath: res.transcriptPath,
                  nativeCodexProfileId: res.nativeCodexProfileId,
                  nativeClaudeProfileId: res.nativeClaudeProfileId,
                  nativeGrokProfileId: res.nativeGrokProfileId,
                  capturedAt: new Date().toISOString(),
                  // Capture polls up to 15s; the agent may have exited in the
                  // meantime. Only a positively confirmed exit after capture
                  // began can make this new pointer inactive: the visible-tail
                  // poller may briefly report UI absence for a live TUI, which
                  // must not reproduce the reopen-as-a-shell failure.
                  active:
                    (confirmedAgentExitAtRef.current.get(paneId) ?? 0) <=
                    captureStartedAt,
                });
              }
            })
            .catch(() => undefined)
            .finally(() => {
              capturingPanesRef.current.delete(paneId);
              confirmedAgentExitAtRef.current.delete(paneId);
            });
        }
      }
      // Restore eligibility (`active`) tracks "is this pointer's agent running
      // RIGHT NOW", independent of capture: a `--resume`d session appends to
      // its existing transcript, so discovery finds no new file and the
      // capture arm above never rewrites the pointer — the flag must still
      // flip here. Only written on a real change to avoid render churn.
      //
      // Two ACCEPTED limitations:
      // - An agent that exits while its workspace layer is HIDDEN is not
      //   recorded (hidden layers get noop write-backs), so the persisted blob
      //   keeps active:true and the next boot resumes a session that died
      //   while hidden. This only occurs on crash/kill — a clean exit is
      //   reported once the layer is active again — and resuming a crashed
      //   session reads as recovery, not annoyance.
      // - The 90s re-capture age guard above means a DIFFERENT claude started
      //   in the same pane within 90s of the previous pointer's capture can
      //   leave the old sessionId blessed as active. Narrow window; the mild
      //   failure is that restore opens that pane's previous conversation.
      if (state.running && state.runtime === "antigravity" && leaf.agentSession?.runtime !== "antigravity") {
        // agy has no session id Codara can read; the pane only needs its
        // folder to come back with `agy --continue` after a restart. The
        // agent running now replaces an earlier one's pointer, once main has
        // seen a real agy process (printed text alone saves nothing).
        const cwd = leaf.cwd ?? paneRuntimeRef.current.get(paneId)?.cwd;
        if (cwd) {
          void (async () => {
            for (let attempt = 0; attempt < 10; attempt += 1) {
              if (attempt > 0) await new Promise((done) => window.setTimeout(done, 1_000));
              if (!(await window.spark.antigravity?.runsInPane(paneId).catch(() => false))) continue;
              const tNow = tabsRef.current;
              const tabNow = tNow.tabs.find((item) => item.id === tabId);
              const leafNow = tabNow?.kind === "terminal" ? findLeafByPaneId(tabNow.root, paneId) : null;
              if (!leafNow || leafNow.agentSession?.runtime === "antigravity") return;
              tNow.setLeafAgentSession(tabId, paneId, {
                runtime: "antigravity",
                sessionId: ANTIGRAVITY_CONTINUE_SESSION_ID,
                cwd,
                capturedAt: new Date().toISOString(),
                active: true,
              });
              return;
            }
          })();
        }
      } else if (
        state.running &&
        (state.runtime === "claude" || state.runtime === "codex" || state.runtime === "pi" || state.runtime === "antigravity") &&
        leaf.agentSession?.sessionId &&
        leaf.agentSession.runtime === state.runtime &&
        leaf.agentSession.active !== true
      ) {
        t.setLeafAgentSession(tabId, paneId, { ...leaf.agentSession, active: true });
      } else if (
        !state.running &&
        state.exitConfirmed === true &&
        leaf.agentSession?.active
      ) {
        t.setLeafAgentSession(tabId, paneId, { ...leaf.agentSession, active: false });
      }
      const existing = leaf.worker;
      if (state.running) {
        // An unrecognised TUI with no chip leaves the pane alone: the
        // alt-screen tracker above is enough to block the keybind.
        const next = workerForRunningAgent(existing, state.runtime, paneId);
        if (next) t.setLeafWorker(tabId, paneId, next);
        return;
      }
      // running=false: the agent's TUI closed — the user Ctrl+C'd out (or
      // the agent exited) and the shell prompt is back. Clear manual chips
      // outright; for Codara-owned panes, keep the run metadata but mark the
      // foreground agent inactive so the terminal no longer shows CLAUDE DONE.
      if (!existing) return;
      if (existing.source === "spark") {
        t.setLeafWorker(tabId, paneId, { ...existing, agentRunning: false });
        return;
      }
      if (existing.source !== "manual") return;
      t.setLeafWorker(tabId, paneId, null);
    },
    [],
  );

  // Finer live agent state (working / blocked / idle) from the per-pane
  // terminal poller. The binary onTerminalPaneAgentState above owns chip
  // CREATE/TEARDOWN (it sprouts the manual chip on alt-screen enter and clears
  // it on exit); this handler only refreshes the runtimeState field on an
  // ALREADY-existing leaf worker so the chip can show "working" / "waiting for
  // you" / "idle" without us minting a chip on a bare pane the poller happens
  // to classify. Skipped when no worker is attached.
  //
  // "done" is deliberately ignored here: the poller emits it from the same
  // resetAgentPhase that fires onAgentState(running:false) — which removes the
  // manual chip / clears agentRunning on a Codara chip — and that callback runs
  // FIRST in the same synchronous stack. Writing runtimeState:"done" afterward
  // would resurrect the just-removed manual worker (a stale DONE chip), since
  // both setLeafWorker updaters are queued against the same pre-removal tab
  // tree. The chip's "done" look is already driven by the worker lifecycle.
  const onTerminalPaneRuntimeState = useCallback(
    (tabId: string, paneId: string, state: RuntimeState) => {
      const t = tabsRef.current;
      // The chip and workspace ring must never disagree for the visible pane.
      // Main's raw-PTY monitor remains responsible while this workspace is
      // hidden, but the local poller is already the source that painted the
      // chip the user sees here, so mirror its confirmed state into the rail.
      if (t.tabsWorkspaceId) {
        setTerminalPaneWorking(t.tabsWorkspaceId, paneId, runtimeStateIsBusy(state));
      }
      if (state === "done") return;
      const tab = t.tabs.find((item) => item.id === tabId);
      if (!tab || tab.kind !== "terminal") return;
      const leaf = findLeafByPaneId(tab.root, paneId);
      const existing = leaf?.worker;
      if (!existing) return;
      if (existing.runtimeState === state) return;
      // A dead pane's frozen screen must not repaint its crash either.
      if (existing.runtimeState === "error" && existing.agentRunning === false) return;
      t.setLeafWorker(tabId, paneId, { ...existing, runtimeState: state });
    },
    [setTerminalPaneWorking],
  );

  // Total live worker count for the status bar. `countRunningTerminalWorkers`
  // is a recursive walk of every terminal tab's pane tree — memoize it so a
  // status-bar repaint isn't triggered (and the walk isn't re-run) on every
  // unrelated App re-render. `tabs.tabs` is referentially stable across
  // renders, so it changes only when the tab layout actually does.
  // Declared before the early returns below because hooks must run on every
  // render in the same order.
  const workerCount = useMemo(
    () => (activeWorkspace?.workers.length ?? 0) + countRunningTerminalWorkers(tabs.tabs),
    [tabs.tabs, activeWorkspace?.workers.length],
  );

  // ── Selection routing (preview overlays) ──────────────────────────────
  //
  // Picked elements, comments drawn on a page and tab references go to the
  // agent in any terminal pane, a Cora chat or the workspace inbox. The menu
  // and the send live in routing/useSelectionRoutingApi.ts.
  const routingApi = useSelectionRoutingApi({
    activeWorkspace,
    runs,
    activeRunId,
    tabs: visibleWorkbenchTabs,
    activeTab: activeViewTab,
    activePaneId: activeViewPaneId,
    detectedAgents: terminalAgents[tabs.tabsWorkspaceId ?? ""] ?? NO_DETECTED_AGENTS,
    paneRuntime: paneRuntimeRef,
    selectRun: handleSelectRun,
    refreshRuns: refreshRunsFor,
  });

  // Saved shell commands and agent prompts (quick-commands/). A new agent
  // starts the way the tab strip's worker rows start one.
  const quickCommandsApi = useQuickCommandsApi({
    activeWorkspace,
    workspaces,
    runs,
    activeRunId,
    tabsRef,
    activeTab: activeViewTab,
    activePaneId: activeViewPaneId,
    detectedAgents: terminalAgents[tabs.tabsWorkspaceId ?? ""] ?? NO_DETECTED_AGENTS,
    shell: defaultShell,
    paneRuntime: paneRuntimeRef,
    routing: routingApi,
    launchAgent: (command, cwd) => launchWorkerInNewTerminalTab(command, cwd ? { cwd } : undefined),
  });

  if (bootError) {
    return (
      <div
        style={{
          height: "100%",
          width: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          padding: 32,
          background: "var(--bg)",
          textAlign: "center",
        }}
      >
        <div className="spark-eyebrow" style={{ color: "var(--danger)" }}>
          Startup failed
        </div>
        <div
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.5,
            color: "var(--ink-dim)",
            maxWidth: 480,
            wordBreak: "break-word",
          }}
        >
          {bootError}
        </div>
      </div>
    );
  }
  if (!booted) {
    return (
      <div
        style={{
          height: "100%",
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "var(--bg)",
        }}
      >
        <div className="spark-eyebrow" style={{ color: "var(--muted)" }}>
          Loading
        </div>
      </div>
    );
  }

  // Restore consumes a one-shot startup command. Mounting with a temporary
  // shell would spend that command before the terminal launch profile arrives.
  const terminalShell = terminalShellResolved ? integratedShell ?? defaultShell : null;
  terminalShellRef.current = terminalShell;

  return (
    <SelectionRoutingProvider value={routingApi}>
    <QuickCommandsProvider value={quickCommandsApi}>
    <BindingTableProvider value={bindingTable}>
    <div
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg)",
      }}
    >
      {/* Auto-updater banner — position:fixed so the banner sits above
          WindowChrome without disturbing the existing flex layout. Renders
          nothing in the resting state, so it's a no-op outside of the
          packaged-app update lifecycle. */}
      <WindowChrome
        platform={platform}
        leftOn={leftPanelVisible}
        rightOn={rightPanelVisible}
        onToggleLeft={handleToggleLeft}
        onToggleRight={handleToggleRight}
        onOpenSettings={handleOpenSettings}
        onOpenUsage={handleOpenUsage}
        notifyNavigateTo={navigateToNotifyTarget}
        notifyResolveQuestion={resolveRunQuestion}
        notifyDescribeTarget={describeNotifyTarget}
        notifyWorkspaces={notifyWorkspaceMeta}
      />

      <div style={{ flex: 1, display: "flex", minHeight: 0, position: "relative" }}>
        {leftPanelVisible && (
          <div
            data-responsive-panel="left"
            style={{
              display: "flex",
              minHeight: 0,
              flex: "0 0 auto",
              ...(compactWorkbench ? {
                position: "absolute" as const,
                inset: "0 auto 0 0",
                zIndex: 30,
                boxShadow: "var(--shadow-float)",
              } : {}),
            }}
          >
          <WorkspaceRail
            side="left"
            catchUpEnabled={preferences.catchUpPanel !== false}
            catchUpHeight={panels.catchUpHeight}
            onCatchUpHeightChange={panels.setCatchUpHeight}
            toneByWorkspaceId={toneByWorkspaceId}
            workingByWorkspaceId={workingByWorkspaceId}
            agentsByWorkspaceId={agentsByWorkspaceId}
            tabCountsByWorkspaceId={tabCountsByWorkspaceId}
            branchByWorkspaceId={branchByWorkspaceId}
            worktreeByWorkspaceId={worktreeByWorkspaceId}
            worktreeStatesLoaded={worktreeStatesLoaded}
            externalWorktrees={externalWorktrees}
            onOpenExternalWorktree={openExternalWorktree}
            onCleanUpWorkspace={handleCleanUpWorkspace}
            sections={panels.sections.left}
            draggingSection={draggingPanelSection}
            workspaces={workspaces}
            workspaceGroups={workspaceGroups}
            workspaceRailOrder={workspaceRailOrder}
            activeId={activeId}
            activeWorkspace={activeWorkspace}
            editingId={editingId}
            width={panels.leftWidth}
            split={panels.leftSplit}
            collapsed={panels.collapsed}
            activePath={
              tabs.activeTab && tabs.activeTab.kind === "editor"
                ? tabs.activeTab.path
                : null
            }
            onActivate={handleActivateWorkspace}
            onEdit={handleEditWorkspace}
            onChange={updateWs}
            onPreviewColor={previewWsColor}
            onDelete={deleteWs}
            onMoveWorkspace={moveWs}
            onCreateWorkspaceGroup={createWorkspaceGroup}
            onChangeWorkspaceGroup={updateWorkspaceGroup}
            onReorderWorkspaceRailItem={reorderWorkspaceRailItem}
            onDeleteWorkspaceGroup={deleteWorkspaceGroup}
            onCloseEditor={handleCloseWorkspaceEditor}
            onCreate={createWs}
            onCreateRemote={handleCreateRemote}
            onCreateCopyBranch={handleCreateCopyBranch}
            onSplitChange={panels.setLeftSplit}
            onToggleSection={togglePanelSection}
            onMoveSection={movePanelSection}
            onSectionDragStart={handlePanelSectionDragStart}
            onSectionDragEnd={handlePanelSectionDragEnd}
            onOpenGitHubQueueItem={handleOpenGitHubQueueItem}
            onOpenFile={openFileByPath}
            onOpenFileEntry={openEditorFile}
            onDeleteFile={handleDeleteFile}
            onRenameFile={handleRenameFile}
            onRunPlan={handleRunPlan}
            git={sharedGit}
            sourceRepo={sourceRepo}
            onOpenDiffTab={handleOpenDiffTab}
            onOpenCommitDiffTab={handleOpenCommitDiffTab}
            activeDiffTarget={activeDiffTarget}
            onOpenDiffForPath={handleOpenDiffForPath}
            onAddExternalFolder={addExternalFolder}
            onRemoveExternalFolder={removeExternalFolder}
          />
          <ResizeHandle
            orientation="col"
            accent={activeWorkspace?.color}
            ariaLabel="Resize the workspaces panel"
            onResizeStart={handleLeftWidthStart}
            onResize={handleLeftWidthResize}
          />
          </div>
        )}

        <main
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            minWidth: 0,
            position: "relative",
          }}
        >
          {workspaces.length === 0 ? (
            <NoWorkspace onCreate={createWs} />
          ) : (
            <Workspace
              tabs={tabs}
              workspace={activeWorkspace}
              validWorkspaceIds={validWorkspaceIds}
              liveTerminalWorkspaceIds={liveTerminalWorkspaceIds}
              shell={terminalShell}
              terminalScrollbackLineLimit={settings.terminalScrollbackLineLimit}
              runs={runs}
              runsWorkspaceId={runsWorkspaceId}
              activeRunId={activeRunId}
              onSelectRun={handleSelectRun}
              onRunSnapshot={handleRunSnapshot}
              onDetectedUrl={handleDetectedUrl}
              onSparkOpenFile={openFileByPath}
              gitStatus={sharedGit.status}
              gitCwd={gitCwd}
              gitVersion={sharedGit.gitVersion}
              onGitChanged={sharedGit.notifyChanged}
              onFileSaved={sharedGit.notifyChanged}
              onTerminalPaneExit={onTerminalPaneExit}
              onHiddenTerminalPaneExit={onHiddenTerminalPaneExit}
              onPreviewUrlChange={handlePreviewUrlChange}
              onPreviewViewChange={setPreviewView}
              onPaneCwd={handlePaneCwd}
              onPaneActivity={handlePaneActivity}
              onPaneUserInput={handlePaneUserInput}
              onPaneScrollback={handlePaneScrollback}
              onTerminalPaneAgentState={onTerminalPaneAgentState}
              onTerminalPaneRuntimeState={onTerminalPaneRuntimeState}
              onNewTerminalTab={handleNewTerminalTab}
              onNewPreviewTab={handleNewPreviewTab}
              onNewClaudeWorker={openClaudeWorker}
              onNewCodexWorker={openCodexWorker}
              onNewGrokWorker={openGrokWorker}
              onNewPiWorker={openPiWorker}
              onNewAntigravityWorker={openAntigravityWorker}
              onOpenSessionPicker={openSessionPicker}
              onNewChat={handleNewChat}
              onOpenBoardCardRun={handleOpenBoardCardRun}
              onRenameChat={handleRenameChatTab}
              onCloseChat={handleCloseChatTab}
              onTerminalPaneDrop={handleTerminalPaneDropToTab}
              onPinEditorTab={tabs.pinEditorTab}
              onPinDiffTab={tabs.pinDiffTab}
              pickerHints={pickerHints}
              closeTabsOnMiddleClick={shortcutPreferences.closeTabsOnMiddleClick}
              markupOpenMode={preferences.markupOpenMode}
            />
          )}
        </main>

        {rightPanelVisible && (
          <div
            data-responsive-panel="right"
            style={{
              display: "flex",
              minHeight: 0,
              flex: "0 0 auto",
              ...(compactWorkbench ? {
                position: "absolute" as const,
                inset: "0 0 0 auto",
                zIndex: 30,
                boxShadow: "var(--shadow-float)",
              } : {}),
            }}
          >
            <ResizeHandle
              orientation="col"
              accent={activeWorkspace?.color}
              ariaLabel="Resize the right panel"
              onResizeStart={handleRightWidthStart}
              onResize={handleRightWidthResize}
            />
          <WorkspaceRail
            side="right"
            catchUpEnabled={preferences.catchUpPanel !== false}
            catchUpHeight={panels.catchUpHeight}
            onCatchUpHeightChange={panels.setCatchUpHeight}
            toneByWorkspaceId={toneByWorkspaceId}
            workingByWorkspaceId={workingByWorkspaceId}
            agentsByWorkspaceId={agentsByWorkspaceId}
            tabCountsByWorkspaceId={tabCountsByWorkspaceId}
            branchByWorkspaceId={branchByWorkspaceId}
            worktreeByWorkspaceId={worktreeByWorkspaceId}
            worktreeStatesLoaded={worktreeStatesLoaded}
            externalWorktrees={externalWorktrees}
            onOpenExternalWorktree={openExternalWorktree}
            onCleanUpWorkspace={handleCleanUpWorkspace}
            sections={panels.sections.right}
            draggingSection={draggingPanelSection}
            workspaces={workspaces}
            workspaceGroups={workspaceGroups}
            workspaceRailOrder={workspaceRailOrder}
            activeId={activeId}
            activeWorkspace={activeWorkspace}
            editingId={editingId}
            width={panels.rightWidth}
            split={panels.rightSplit}
            collapsed={panels.collapsed}
            activePath={
              tabs.activeTab && tabs.activeTab.kind === "editor"
                ? tabs.activeTab.path
                : null
            }
            onActivate={handleActivateWorkspace}
            onEdit={handleEditWorkspace}
            onChange={updateWs}
            onPreviewColor={previewWsColor}
            onDelete={deleteWs}
            onMoveWorkspace={moveWs}
            onCreateWorkspaceGroup={createWorkspaceGroup}
            onChangeWorkspaceGroup={updateWorkspaceGroup}
            onReorderWorkspaceRailItem={reorderWorkspaceRailItem}
            onDeleteWorkspaceGroup={deleteWorkspaceGroup}
            onCloseEditor={handleCloseWorkspaceEditor}
            onCreate={createWs}
            onCreateRemote={handleCreateRemote}
            onCreateCopyBranch={handleCreateCopyBranch}
            onSplitChange={panels.setRightSplit}
            onToggleSection={togglePanelSection}
            onMoveSection={movePanelSection}
            onSectionDragStart={handlePanelSectionDragStart}
            onSectionDragEnd={handlePanelSectionDragEnd}
            onOpenGitHubQueueItem={handleOpenGitHubQueueItem}
            onOpenFile={openFileByPath}
            onOpenFileEntry={openEditorFile}
            onDeleteFile={handleDeleteFile}
            onRenameFile={handleRenameFile}
            onRunPlan={handleRunPlan}
            git={sharedGit}
            sourceRepo={sourceRepo}
            onOpenDiffTab={handleOpenDiffTab}
            onOpenCommitDiffTab={handleOpenCommitDiffTab}
            activeDiffTarget={activeDiffTarget}
            onOpenDiffForPath={handleOpenDiffForPath}
            onAddExternalFolder={addExternalFolder}
            onRemoveExternalFolder={removeExternalFolder}
          />
          </div>
        )}

        {remoteConnectOpen && (
          <LazyPartBoundary>
            <Suspense fallback={null}>
              <SshManagerDialog
                onClose={() => {
                  pendingRemoteGroupIdRef.current = null;
                  setRemoteConnectOpen(false);
                }}
                onPick={(host, remotePath) => void createRemoteWs(host, remotePath)}
              />
            </Suspense>
          </LazyPartBoundary>
        )}
        <RemoteAuthPrompt />
        <HostKeyPrompt />
        <ChromePairingPrompt />
        <FirefoxReloadNotice />
        <CrossWorkspacePrompt />
        <TabActionPrompt />

        {booted && (
          <Suspense fallback={null}>
            <FeedbackHost />
          </Suspense>
        )}
        {booted && (
          <Suspense fallback={null}>
            <FeatureTipsHost onboardingOpen={onboardingOpen} hasWorkspaces={workspaces.length > 0} />
          </Suspense>
        )}
        {booted && (
          <Suspense fallback={null}>
            <SessionSearchIntroHost onboardingOpen={onboardingOpen} hasWorkspaces={workspaces.length > 0} />
          </Suspense>
        )}

        {onboardingOpen && (
          <Suspense fallback={null}>
            <OnboardingDialog
              progress={onboardingProgress}
              workspaceName={activeWorkspace?.name}
              onProgress={setOnboardingProgress}
              onClose={() => setOnboardingOpen(false)}
              onCreateWorkspace={createWs}
              onExplore={exploreOnboardingFeature}
            />
          </Suspense>
        )}

        {settingsOpen && (
          <Suspense fallback={null}>
            <SettingsDialog
              // A section request while the dialog is open (a chat's "Open
              // accounts") must land on that tab, so the tab keys the mount.
              key={`${settingsInitialTab ?? "general"}:${settingsInitialAnchor ?? ""}`}
              initialTab={settingsInitialTab}
              initialAnchor={settingsInitialAnchor}
              settings={settings}
              shells={shells}
              defaultShell={defaultShell}
              workspaceCwd={activeWorkspace?.copyBranch?.repoCwd ?? activeWorkspace?.cwd ?? null}
              onClose={closeSettings}
              onSave={handleSaveSettings}
              onOpenRun={handleSettingsOpenRun}
              onOpenWorkerSession={handleSettingsOpenWorkerSession}
            />
          </Suspense>
        )}

        {inspectorOpen && (
          <Suspense fallback={null}>
            <SessionInspector
              run={runs.find((r) => r.id === activeRunId) ?? null}
              onClose={closeInspector}
            />
          </Suspense>
        )}

        {capabilitiesOpen && (
          <Suspense fallback={null}>
            <AgentCapabilitiesDialog
              settings={settings}
              workspaceCwd={activeWorkspace?.cwd ?? null}
              workspaceId={activeWorkspace?.id ?? null}
              initialTab={capabilitiesInitialTab}
              initialProfileId={capabilitiesProfileId}
              onClose={closeCapabilities}
              onSave={handleSaveSettings}
            />
          </Suspense>
        )}

        {shortcutsOpen ? (
          <Suspense fallback={null}>
            <ShortcutsDialog onClose={closeShortcuts} />
          </Suspense>
        ) : null}

        {jumpPaletteOpen ? (
          <Suspense fallback={null}>
            <JumpPalette
              sources={jumpSources()}
              worktreeSource={worktreeSourceWorkspace(workspaces, activeId, branchByWorkspaceId)}
              chordHint={hintForCommand(bindingTable, "jump.open")}
              onClose={() => setJumpPaletteOpen(false)}
              onJump={(target) => {
                setJumpPaletteOpen(false);
                workspaceJump.jumpTo(target);
              }}
              onCreateWorktree={handleJumpCreateWorktree}
              onSearchSessions={(query) => {
                setJumpPaletteOpen(false);
                setSessionPicker({ query, scope: "all" });
              }}
            />
          </Suspense>
        ) : null}

        {sessionPicker ? (
          <Suspense fallback={null}>
            <SessionPicker
              initialQuery={sessionPicker.query}
              initialScope={sessionPicker.scope}
              offer={sessionPicker.offer}
              onClose={() => setSessionPicker(null)}
            />
          </Suspense>
        ) : null}

        {runSwitcherOpen ? (
          <Suspense fallback={null}>
            <RunSwitcher
              runs={globalRuns.runs.filter(
                (r) => !isHubOwnedRun(r) && !isBoardCardRun(r),
              )}
              workspaces={workspaces}
              onClose={() => setRunSwitcherOpen(false)}
              onSelectRun={handleSelectRunAnywhere}
            />
          </Suspense>
        ) : null}

        {/* Once opened, each panel stays mounted like it did before it was
            split out: Find in files keeps its query, toggles and globs, and
            quick open its file-list cache. */}
        {searchPanelMounted && (
          <LazyPartBoundary>
            <Suspense fallback={null}>
              <SearchPanel
                open={searchOpen}
                cwd={activeWorkspace?.cwd ?? null}
                onClose={closeSearch}
                onOpenFile={handleSearchOpenFile}
              />
            </Suspense>
          </LazyPartBoundary>
        )}

        {fileSearchPanelMounted && (
          <LazyPartBoundary>
            <Suspense fallback={null}>
              <FileSearchPanel
                open={fileSearchOpen}
                cwd={activeWorkspace?.cwd ?? null}
                onClose={closeFileSearch}
                onOpenFile={handleSearchOpenFile}
                onOpenFolder={openFolderAsWorkspace}
              />
            </Suspense>
          </LazyPartBoundary>
        )}

        <WorkspaceSwitchHud
          workspace={activeWorkspace}
          branch={activeWorkspace ? branchByWorkspaceId[activeWorkspace.id] ?? null : null}
          signal={switchSignal}
          holdMs={preferences.workspaceSwitchHudMs ?? DEFAULT_WORKSPACE_SWITCH_HUD_MS}
        />
        <CloseAgentConfirmHost />
        <ToastHost
          navigateTo={navigateToNotifyTarget}
          resolveQuestion={resolveRunQuestion}
          activeView={activeNotificationView}
          dismissMs={preferences.toastDurationMs ?? DEFAULT_TOAST_DURATION_MS}
        />
        <Suspense fallback={null}>
          <WorktreeSetupTray />
        </Suspense>
        {awayDigest && (
          <AwayDigestCard
            digest={awayDigest}
            workspaces={workspaces}
            onSelectRun={(runId, workspaceId) => {
              handleSelectRunAnywhere(runId, workspaceId);
            }}
            onDismiss={() => setAwayDigest(null)}
          />
        )}
        <WorktreeCleanupHost />
        {createCopyDialogWs && (
          <Suspense fallback={null}>
            <CreateCopyDialog
              workspace={createCopyDialogWs}
              busy={createCopyBusy}
              error={createCopyError}
              onDismissError={() => setCreateCopyError(null)}
              onClose={() => {
                if (!createCopyBusy) {
                  setCreateCopyDialogWs(null);
                  setCreateCopyError(null);
                }
              }}
              onCreateNew={(name, setup) =>
                void createCopyBranchWs(createCopyDialogWs, {
                  newBranch: name,
                  runSetupCommands: setup.runSetupCommands,
                  approveSetupFingerprint: setup.approveFingerprint,
                }).catch(() => undefined)
              }
              onOpenBranch={(b, setup) =>
                void createCopyBranchWs(createCopyDialogWs, {
                  checkoutBranch: b.name,
                  checkoutIsRemote: b.isRemote,
                  runSetupCommands: setup.runSetupCommands,
                  approveSetupFingerprint: setup.approveFingerprint,
                }).catch(() => undefined)
              }
            />
          </Suspense>
        )}
        {pendingCopyDelete?.copyBranch && (
          <Suspense fallback={null}>
            <CopyBranchDeleteDialog
              workspaceName={pendingCopyDelete.name}
              branch={pendingCopyDelete.copyBranch.branch}
              busy={copyDeleteBusy}
              error={copyDeleteError}
              defaultDeleteBranch={
                pendingCopyDelete.copyBranch.createdBy?.kind === "agent" &&
                pendingCopyDelete.copyBranch.mode !== "checkout"
              }
              onCancel={() => {
                if (!copyDeleteBusy) {
                  setPendingCopyDelete(null);
                  setCopyDeleteError(null);
                }
              }}
              onConfirm={confirmCopyDelete}
            />
          </Suspense>
        )}
      </div>

      <StatusBar
        workspace={activeWorkspace}
        gitStatus={sharedGit.status}
        defaultShell={defaultShell}
        platform={platform}
        workerCount={workerCount}
      />
      <QuickCommandsHost api={quickCommandsApi} />
      <TooltipHost />
    </div>
    </BindingTableProvider>
    </QuickCommandsProvider>
    </SelectionRoutingProvider>
  );
}

// ── While-you-were-away digest ───────────────────────────────────────────────
//
// One dismissible card surfaced on focus-after-away (see the focus/blur effect
// in App). Lists every run that needs a reply (click → jump to it, switching
// workspace if needed) and rolls finished-unseen / still-working runs into a
// summary line. The done-unseen runs were already acknowledged via markRunSeen
// when this card was built, so the card is purely informational for them.
function AwayDigestCard({
  digest,
  workspaces,
  onSelectRun,
  onDismiss,
}: {
  digest: AwayDigest;
  workspaces: Workspace[];
  onSelectRun: (runId: string, workspaceId?: string) => void;
  onDismiss: () => void;
}) {
  const workspaceName = (workspaceId: string): string =>
    workspaces.find((w) => w.id === workspaceId)?.name ?? "workspace";

  const summaryBits: string[] = [];
  if (digest.doneUnseen.length > 0) {
    summaryBits.push(
      `${digest.doneUnseen.length} finished`,
    );
  }
  if (digest.working.length > 0) {
    summaryBits.push(`${digest.working.length} still working`);
  }

  return (
    <div
      className="spark-fade-in"
      style={{
        position: "fixed",
        top: 48,
        // Sit to the left of the toast column (which pins to right:16) so a
        // needs-you toast and this digest don't overlap when both are up.
        right: 16,
        zIndex: 1001,
        width: "min(360px, calc(100vw - 32px))",
      }}
    >
      <div
        className="spark-toast edge-mark"
        role="status"
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
          gap: 10,
          padding: "12px 14px",
          borderRadius: "var(--radius-surface, 7px)",
          fontFamily: "var(--font-sans)",
        }}
      >
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: "var(--ink)",
              letterSpacing: "0.02em",
            }}
          >
            While you were away
          </div>
          {summaryBits.length > 0 && (
            <div
              style={{
                fontSize: 12,
                color: "var(--ink-dim, var(--muted))",
                lineHeight: 1.4,
                marginTop: 2,
              }}
            >
              {summaryBits.join(" · ")}
            </div>
          )}
        </div>
        <button
          type="button"
          aria-label="Dismiss digest"
          onClick={onDismiss}
          style={{
            appearance: "none",
            background: "transparent",
            border: "none",
            color: "var(--muted)",
            cursor: "default",
            fontSize: 16,
            lineHeight: 1,
            padding: 4,
            marginTop: -2,
            marginRight: -4,
            borderRadius: 5,
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = "var(--hover)";
            e.currentTarget.style.color = "var(--ink)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = "transparent";
            e.currentTarget.style.color = "var(--muted)";
          }}
        >
          ×
        </button>
      </div>

      {digest.needsYou.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div
            style={{
              fontSize: 10,
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: "0.06em",
              color: "var(--muted)",
            }}
          >
            Needs you
          </div>
          {digest.needsYou.map((run) => (
            <button
              key={run.id}
              type="button"
              onClick={() => onSelectRun(run.id, run.workspaceId)}
              style={{
                appearance: "none",
                textAlign: "left",
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "6px 8px",
                borderRadius: 6,
                border: "1px solid transparent",
                background: "transparent",
                cursor: "pointer",
                color: "var(--ink)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "var(--hover)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "transparent";
              }}
            >
              <span
                aria-hidden
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 999,
                  flex: "0 0 8px",
                  background: statusToneColor(describeRunStatus(run).tone),
                }}
              />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span
                  style={{
                    display: "block",
                    fontSize: 12,
                    fontWeight: 600,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {run.title || "Untitled run"}
                </span>
                <span
                  style={{
                    display: "block",
                    fontSize: 11,
                    color: "var(--muted)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {workspaceName(run.workspaceId)}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
      </div>
    </div>
  );
}

// ── Workspace pane (tab strip + stacks) ──────────────────────────────────────

function visibleRunIdForTab(tab: Tab | null | undefined): string | null {
  if (!tab) return null;
  if (tab.kind === "chat") return isDraftChatTabId(tab.id) ? null : tab.id;
  return runOwnedTabRunId(tab);
}

function isTabVisibleForRun(tab: Tab, activeRunId: string | null): boolean {
  return !(
    tab.kind === "terminal" &&
    tab.scope?.kind === "workers" &&
    tab.scope.runId !== activeRunId
  );
}

// Filter for what the top tab strip displays. Top strip = chat + workspace
// tabs (editors, plain user terminals, browsers). Anything
// run-owned moves inside the chat panel.
function isTopStripTab(tab: Tab): boolean {
  return !isRunOwnedTab(tab);
}

interface WorkspaceProps {
  tabs: ReturnType<typeof useTabs>;
  workspace: Workspace | null;
  // Ids of all existing workspaces — used to prune deleted workspaces from the
  // bounded terminal workspace layers (see terminalWorkspaceLayers).
  validWorkspaceIds: ReadonlySet<string>;
  // Workspaces with a bridge-created terminal or a live full-screen agent TUI.
  // They stay mounted even when outside the normal one-workspace warm budget.
  liveTerminalWorkspaceIds: ReadonlySet<string>;
  shell: ShellInfo | null;
  terminalScrollbackLineLimit: number;
  runs: RunState[];
  runsWorkspaceId: string | null;
  activeRunId: string | null;
  onSelectRun: (id: string | null) => void;
  onRunSnapshot: (
    run: RunState,
    options?: { select?: boolean; focusRuns?: boolean },
  ) => void;
  onDetectedUrl: (
    tabId: string,
    paneId: string,
    url: string,
    meta?: { replayed?: boolean },
  ) => void;
  onSparkOpenFile: (path: string) => void;
  // Shared git state for the diff tabs (see useSharedGitStatus in App).
  gitStatus: GitStatus | null;
  /** The folder that status was read in: the repository Source Control shows. */
  gitCwd: string | null;
  gitVersion: number;
  onGitChanged: () => void;
  // Editor save (manual or autosave) → immediate git refresh; content-only
  // writes never fire the fs watcher, so without this the diff tabs and
  // explorer decorations lag behind saves by up to the 10s poll.
  onFileSaved: (path: string) => void;
  onTerminalPaneExit: (
    tabId: string,
    paneId: string,
    info?: PtyExitInfo,
  ) => void;
  onHiddenTerminalPaneExit: (
    tabId: string,
    paneId: string,
    info?: PtyExitInfo,
  ) => void;
  onPreviewUrlChange: (id: string, url: string) => void;
  onPreviewViewChange: (id: string, view: PreviewTabView) => void;
  onPaneCwd: (tabId: string, paneId: string, cwd: string) => void;
  onPaneActivity: (tabId: string, paneId: string) => void;
  onPaneUserInput: (tabId: string, paneId: string) => void;
  onPaneScrollback: (tabId: string, paneId: string, scrollback: string) => void;
  onTerminalPaneAgentState: (
    tabId: string,
    paneId: string,
    state: TerminalAgentForegroundState,
  ) => void;
  onTerminalPaneRuntimeState: (tabId: string, paneId: string, state: RuntimeState) => void;
  onNewTerminalTab: () => void;
  onNewPreviewTab: () => void;
  // Tab-strip "+" worker rows: each starts a new session of that agent.
  onNewClaudeWorker: () => void;
  onNewCodexWorker: () => void;
  onNewGrokWorker: () => void;
  onNewPiWorker: () => void;
  onNewAntigravityWorker: () => void;
  onOpenSessionPicker: () => void;
  onNewChat: () => void;
  // "Open chat" on a Cora Board card with a live run — App's run-selection
  // path, threaded down to the chat panel's embedded board sub-view.
  onOpenBoardCardRun: (runId: string) => void;
  onRenameChat: (id: TabId, title: string) => void;
  onCloseChat: (id: TabId) => void;
  onTerminalPaneDrop: (payload: TerminalPaneDragPayload, targetTabId?: string) => void;
  onPinEditorTab: (id: TabId) => void;
  onPinDiffTab: (id: TabId) => void;
  // Resolved "+" picker keybind hints, memoized in App so this stays
  // referentially stable across unrelated renders (keeps the memo intact).
  pickerHints: PickerHints;
  // Mirrors the closeTabsOnMiddleClick preference; threaded down to TabBar so a
  // middle-click on a tab closes it. Kept as a plain boolean prop (rather than
  // reading usePreferences inside Workspace) so the memo only re-renders when
  // this value actually flips.
  closeTabsOnMiddleClick: boolean;
  // Settings, "Markdown and HTML open in", for the editor panes (EditorPane).
  markupOpenMode: MarkupOpenMode;
}

// Memoized: every prop is either referentially stable (the `tabs` object,
// all the hoisted useCallback handlers) or a value that genuinely changes
// (runs, the active run id). So the memo skips re-renders driven
// by unrelated App state — e.g. a live workspace-color drag.
const Workspace = React.memo(function Workspace({
  tabs,
  workspace,
  validWorkspaceIds,
  liveTerminalWorkspaceIds,
  shell,
  terminalScrollbackLineLimit,
  runs,
  runsWorkspaceId,
  activeRunId,
  onSelectRun,
  onRunSnapshot,
  onDetectedUrl,
  onSparkOpenFile,
  gitStatus,
  gitCwd,
  gitVersion,
  onGitChanged,
  onFileSaved,
  onTerminalPaneExit,
  onHiddenTerminalPaneExit,
  onPreviewUrlChange,
  onPreviewViewChange,
  onPaneCwd,
  onPaneActivity,
  onPaneUserInput,
  onPaneScrollback,
  onTerminalPaneAgentState,
  onTerminalPaneRuntimeState,
  onNewTerminalTab,
  onNewPreviewTab,
  onNewClaudeWorker,
  onNewCodexWorker,
  onNewGrokWorker,
  onNewPiWorker,
  onNewAntigravityWorker,
  onOpenSessionPicker,
  onNewChat,
  onOpenBoardCardRun,
  onRenameChat,
  onCloseChat,
  onTerminalPaneDrop,
  onPinEditorTab,
  onPinDiffTab,
  pickerHints,
  closeTabsOnMiddleClick,
  markupOpenMode,
}: WorkspaceProps) {
  // Destructure the tabs methods we need. useTabs returns a memoized API whose
  // methods are stable for the hook's lifetime, so destructuring here gives us
  // truly stable references — meaning the useCallback wrappers below also stay
  // stable and the memoized children (TabBar/EditorStack/TerminalStack) keep
  // their React.memo intact across App renders.
  const {
    setActiveTab,
    closeTab,
    setDirty,
    addDraftChatTab,
    setActiveTerminalPane,
    setTerminalSplitRatio,
    splitTerminalPane,
    moveTerminalPane,
    closeTerminalPane,
    openTabInSplit,
    dockTabInTerminal,
    undockTab,
    toggleTerminalPaneZoom,
    registerDispose,
    setLeafAgentSession,
    setLeafBootResumeConsumed,
    setPaneHibernation,
    patchPaneHibernation,
    updatePaneHibernation: updateLeafHibernation,
    setLeafKeepAwake,
    flushWorkspaceScrollbackNow,
    moveTabInStrip,
    createTabGroup,
    addTabToGroup,
    removeTabFromGroup,
    renameTabGroup,
    recolorTabGroup,
    toggleTabGroupCollapsed,
    ungroupTabGroup,
    setChatTabView,
    setEditorView,
    setTabView,
  } = tabs;
  // During a workspace switch, the tab snapshot and the run selection arrive
  // in separate commits. Do not "repair" the entering workspace's active tab
  // against the workspace we just left; that race was what occasionally moved
  // users to a different tab on return.
  const runScopeReady =
    Boolean(workspace?.id) &&
    tabs.tabsWorkspaceId === workspace?.id &&
    runsWorkspaceId === workspace?.id;
  const visibleTabs = useMemo(
    () => runScopeReady
      ? tabs.tabs.filter((tab) => isTabVisibleForRun(tab, activeRunId))
      : tabs.tabs,
    [tabs.tabs, activeRunId, runScopeReady],
  );
  const effectiveActiveId = useMemo(
    () => resolveEffectiveActiveId(tabs.activeId, visibleTabs),
    [tabs.activeId, visibleTabs],
  );
  useEffect(() => {
    if (!runScopeReady) return;
    if (!effectiveActiveId || tabs.activeId === effectiveActiveId) return;
    setActiveTab(effectiveActiveId);
  }, [effectiveActiveId, tabs.activeId, runScopeReady, setActiveTab]);

  // Stable no-op for the mounted-but-hidden workspace stacks. Their pane
  // write-backs (exit / cwd / agent-state / scrollback / …) must NOT reach the
  // live tab store, which belongs to the ACTIVE workspace — routing a hidden
  // workspace's pane event there would corrupt the wrong workspace. None of
  // that metadata is visible while hidden, and most re-syncs on return: cwd
  // from the buffered OSCs flushed on the visible transition, and a still-
  // running agent's worker chip via the level-triggered re-detection on the
  // next footer repaint. The one gap (pre-existing — an unmounted workspace had
  // it too): an agent that EXITS while its workspace is hidden can leave a
  // stale "running" chip until the next launch, since re-detection only
  // re-detects a PRESENT agent. Routing exit-while-hidden correctly would mean
  // per-workspace write-backs — deliberately out of scope here.
  const noopTerminalCb = useCallback(() => {}, []);

  // The review tab opens a file's own diff (to stage single hunks there) and
  // starts a new agent CLI on its notes in a terminal tab of its own.
  const openDiffTabFromReview = tabs.openDiffTab;
  const newTerminalTabFromReview = tabs.newTerminalTab;
  const openReviewFileDiff = useCallback(
    (path: string, staged: boolean) => {
      openDiffTabFromReview(path, staged, { pin: true });
    },
    [openDiffTabFromReview],
  );
  const launchReviewAgent = useCallback(
    (command: string, cwd: string) => {
      const runtime = runtimeFromAgentSessionLaunchCommand(command);
      newTerminalTabFromReview(cwd, command, {
        agentSession: null,
        manualAgentRuntime: runtime ?? undefined,
        color: workerTabBrandColor(runtime, command),
      });
    },
    [newTerminalTabFromReview],
  );

  // Keep the current workspace and one recently-used workspace mounted. Each
  // TerminalStack owns xterm buffers plus a DOM/WebGL renderer, so keeping every
  // visited workspace hidden made renderer RAM grow for the whole app session.
  // Older layouts stay in useTabs and their PTYs pause into bounded backlogs;
  // useTerminalSession snapshots the visible buffer before disposal and
  // restores it on return. Bridge-owned background terminals are exempt because
  // their first mount is what creates the PTY the bridge is waiting for.
  const terminalWorkspaceLayers = useMemo(() => {
    const activeWorkspaceId = tabs.tabsWorkspaceId;
    const activeLayout = activeWorkspaceId
      ? { workspaceId: activeWorkspaceId, tabs: tabs.tabs }
      : null;
    return selectTerminalWorkspaceLayers(
      activeLayout,
      tabs.inactiveWorkspaceLayouts,
      validWorkspaceIds,
      liveTerminalWorkspaceIds,
    ).map((layer) => ({
      workspaceId: layer.workspaceId,
      active: layer.active,
      tabs: layer.value.tabs,
    }));
  }, [
    tabs.tabsWorkspaceId,
    tabs.tabs,
    tabs.inactiveWorkspaceLayouts,
    validWorkspaceIds,
    liveTerminalWorkspaceIds,
  ]);

  const browserWorkspaceLayers = [
    ...(tabs.tabsWorkspaceId ? [{ workspaceId: tabs.tabsWorkspaceId, tabs: visibleTabs, active: true }] : []),
    ...tabs.inactiveWorkspaceLayouts
      .filter((layout) => validWorkspaceIds.has(layout.workspaceId) && layout.workspaceId !== tabs.tabsWorkspaceId)
      .map((layout) => ({ ...layout, active: false })),
  ];

  // Tabs the top strip renders: chat + workspace-level tabs only. Run-owned
  // tabs (workers and Runs) are surfaced inside the chat
  // panel's inner tab strip instead.
  // tabId -> the terminal cell lending it geometry. Derived from the pane
  // trees (the only source of truth), so a docked tab can never drift out of
  // sync with the grid it lives in.
  const dockIndex = useMemo(() => buildDockIndex(visibleTabs), [visibleTabs]);

  // A docked tab has no pill: it is visible inside its host's grid, and a
  // second entry point would let the user "select" it into a full-window view
  // that hides the very grid it is sitting in.
  // The one chat (if any) currently docked into a terminal grid. Its backend
  // terminal layer follows the cell instead of the workbench.
  const dockedChatTabId = useMemo(() => {
    for (const tab of visibleTabs) {
      if (tab.kind === "chat" && dockIndex.has(tab.id)) return tab.id;
    }
    return null;
  }, [visibleTabs, dockIndex]);

  const topStripTabs = useMemo(
    () => visibleTabs.filter((tab) => isTopStripTab(tab) && !dockIndex.has(tab.id)),
    [visibleTabs, dockIndex],
  );
  const topStripTabsRef = useRef(topStripTabs);
  topStripTabsRef.current = topStripTabs;
  // The user's close gestures read the layout at the moment they happen and
  // stay stable for the memoized strip and stacks.
  const layoutTabsRef = useRef(tabs.tabs);
  layoutTabsRef.current = tabs.tabs;
  // Stable for the strip's React.memo: every action is a stable useTabs
  // callback, and closing reads the strip through a ref. Closing a group
  // closes the tabs the user sees in it, each the way its own × would.
  const tabGroupActions = useMemo<TabGroupActions>(
    () => ({
      moveTab: moveTabInStrip,
      create: createTabGroup,
      add: addTabToGroup,
      remove: removeTabFromGroup,
      rename: renameTabGroup,
      recolor: recolorTabGroup,
      toggleCollapsed: toggleTabGroupCollapsed,
      ungroup: ungroupTabGroup,
      close: (groupId) => {
        const members = topStripTabsRef.current.filter((tab) => tab.group?.id === groupId);
        confirmUserClose(layoutTabsRef.current, members.map((tab) => ({ tabId: tab.id })), () => {
          for (const tab of members) {
            if (tab.kind === "chat") onCloseChat(tab.id);
            else closeTab(tab.id);
          }
        });
      },
    }),
    [
      moveTabInStrip,
      createTabGroup,
      addTabToGroup,
      removeTabFromGroup,
      renameTabGroup,
      recolorTabGroup,
      toggleTabGroupCollapsed,
      ungroupTabGroup,
      onCloseChat,
      closeTab,
    ],
  );

  // Lifted from ChatPanel so the hoisted inner tab strip can drive the chat /
  // backend-PTY view toggle without ChatPanel keeping a separate state.
  // When the owning chat changes, useChatSurfaces below restores that chat's
  // remembered sub-view (a chat never visited before starts on "chat").
  const [chatView, setChatView] = useState<CoraView>("chat");
  // One-shot override for that restore: board.open may have to focus a
  // DIFFERENT chat tab (or a fresh draft) first, and that tab switch changes
  // activeRunId / the owning chat a commit later — without the marker, the
  // restore would stomp the just-requested "board" view. The marker is set
  // ONLY when the handler knows such a change is coming, so it is always
  // consumed by exactly that restore pass (inside useChatSurfaces).
  const pendingBoardViewRef = useRef(false);

  const runOwnedTabs = useMemo(() => ({
    runs: tabs.tabs.find((tab): tab is RunsTab => tab.kind === "runs" && tab.runId === activeRunId) ?? null,
  }), [tabs.tabs, activeRunId]);

  // The inner strip belongs to the selected chat or one of its run surfaces.
  // Workspace browsers keep their own tab and never inherit chat navigation.
  const activeChatTabId = useMemo(() => {
    if (activeRunId) {
      const matching = topStripTabs.find(
        (tab) => tab.kind === "chat" && tab.id === activeRunId,
      );
      if (matching) return matching.id;
    }
    const activeTab = tabs.activeTab;
    if (activeTab?.kind === "chat") return activeTab.id;
    return null;
  }, [activeRunId, topStripTabs, tabs.activeTab]);
  const activeRunForStrip = useMemo(
    () => (activeRunId ? runs.find((run) => run.id === activeRunId) ?? null : null),
    [runs, activeRunId],
  );
  // Same escape for the Whiteboard view: it is run-scoped, so on a draft chat
  // (no run) it would render the welcome state with the composer hidden. The
  // strip hides the whiteboard affordances on drafts (whiteboardCreatable),
  // so this is a safety net for stale state, e.g. a run deleted from history
  // while its whiteboard was open. Bounce to chat.
  useEffect(() => {
    if (chatView === "whiteboard" && !activeRunForStrip) {
      setChatView("chat");
    }
  }, [chatView, activeRunForStrip]);
  const activeTabForStrip = useMemo(
    () => visibleTabs.find((tab) => tab.id === effectiveActiveId) ?? null,
    [visibleTabs, effectiveActiveId],
  );
  // Per-chat memory of the last explicitly chosen sub-surface (CoraView pill
  // or run-owned tab like the worker terminal grid), plus the routing that
  // restores it when the user returns to the chat tab. All user-driven view
  // changes below go through changeChatView so the memory stays current; the
  // two escape effects above keep the raw setter on purpose — they are
  // corrective bounces, not user choices, and must not overwrite what the
  // user actually picked.
  const { changeChatView, rememberChatView, selectTopStripTab } = useChatSurfaces({
    activeChatTabId,
    activeRunId,
    activeTabForStrip,
    visibleTabs,
    setActiveTab,
    setChatView,
    pendingBoardViewRef,
  });
  const activeViewBelongsToRun =
    Boolean(activeRunId) &&
    activeTabForStrip != null &&
    (runOwnedTabRunId(activeTabForStrip) === activeRunId ||
      (activeTabForStrip.kind === "chat" &&
        activeTabForStrip.id === activeRunId));
  // A DRAFT chat (no run yet) shows the strip too: the Board sub-view is
  // workspace-scoped, so the Board pill must be reachable before the first
  // message ever sends — the user can start a chat purely to work the kanban.
  // Run-scoped pills (Runs / Terminal / Whiteboard) hide themselves on drafts
  // through their own availability gates, so the strip stays honest. The
  // chatView === "board" clause covers the one non-draft gap: board.open
  // landing on a run-backed chat tab whose activeRunId hasn't committed yet.
  const innerStripVisible =
    activeViewBelongsToRun ||
    (activeTabForStrip?.kind === "chat" &&
      (chatView === "board" || isDraftChatTabId(activeTabForStrip.id)));
  const handleInnerChatClick = useCallback(() => {
    changeChatView("chat");
    if (activeChatTabId) setActiveTab(activeChatTabId);
  }, [activeChatTabId, setActiveTab, changeChatView]);
  const handleBackToRuns = useCallback(() => {
    if (runOwnedTabs.runs) {
      setActiveTab(runOwnedTabs.runs.id);
      return;
    }
    changeChatView("chat");
    if (activeChatTabId) setActiveTab(activeChatTabId);
  }, [activeChatTabId, runOwnedTabs.runs, setActiveTab, changeChatView]);
  const handleInnerWhiteboardClick = useCallback(() => {
    changeChatView("whiteboard");
    if (activeChatTabId) setActiveTab(activeChatTabId);
  }, [activeChatTabId, setActiveTab, changeChatView]);
  const handleInnerBoardClick = useCallback(() => {
    changeChatView("board");
    if (activeChatTabId) setActiveTab(activeChatTabId);
  }, [activeChatTabId, setActiveTab, changeChatView]);
  // board.open chord (broadcast from App's shortcut handler): focus the active
  // chat's Board sub-view. When the active tab isn't a chat, surface one first
  // — the selected run's own chat tab if it exists, else the most recent chat
  // tab in the strip, else a fresh draft — then land it on Board. When that
  // focus will change activeRunId (a later commit), arm pendingBoardViewRef so
  // the run-change reset lands on "board" instead of stomping it.
  useEffect(() => {
    const handler = () => {
      if (activeTabForStrip?.kind === "chat") {
        changeChatView("board");
        return;
      }
      const chatTabs = topStripTabs.filter((tab) => tab.kind === "chat");
      const target =
        (activeRunId && chatTabs.find((tab) => tab.id === activeRunId)) ||
        chatTabs[chatTabs.length - 1] ||
        null;
      const nextRunId =
        target && !isDraftChatTabId(target.id) ? target.id : null;
      // Arm the one-shot marker whenever the surface restore in
      // useChatSurfaces WILL fire for this focus change (activeRunId changes,
      // or the owning chat tab changes — including a fresh draft). When
      // neither changes the restore never runs, so record the choice directly
      // instead; a lingering marker would hijack a later, unrelated restore.
      const restoreWillFire =
        nextRunId !== activeRunId || (target ? target.id !== activeChatTabId : true);
      if (restoreWillFire) {
        pendingBoardViewRef.current = true;
        setChatView("board");
      } else {
        changeChatView("board");
      }
      if (target) setActiveTab(target.id);
      else addDraftChatTab();
    };
    window.addEventListener("spark:open-cora-board", handler);
    return () => window.removeEventListener("spark:open-cora-board", handler);
  }, [
    activeTabForStrip,
    topStripTabs,
    activeRunId,
    activeChatTabId,
    setActiveTab,
    addDraftChatTab,
    changeChatView,
  ]);
  // "Open chat" from a card of the embedded board: leave the Board sub-view
  // for the run's conversation ourselves — when the card's run is ALREADY the
  // active one, activeRunId doesn't change and the run-change restore would
  // never fire, leaving the user staring at the board they just left. The
  // TARGET run's memory is pinned to "chat" too (its tab id === run id):
  // "Open chat" must land on the conversation even when that chat's last
  // surface was its board or worker grid.
  const handleOpenBoardCardRunInChat = useCallback(
    (runId: string) => {
      rememberChatView(runId, "chat");
      setChatView("chat");
      onOpenBoardCardRun(runId);
    },
    [onOpenBoardCardRun, rememberChatView],
  );
  // A surface outside the chat stack hands Cora a message to review and send.
  // The draft may last have shown its board, where the composer is hidden.
  const handleAskCora = useCallback(
    (prompt: string) => {
      if (!workspace) return;
      const chatTabId = tabs.openChatTab({ runId: null, focus: true });
      rememberChatView(chatTabId, "chat");
      setChatView("chat");
      requestDraftPrefill(workspace.id, prompt);
    },
    [tabs, workspace, rememberChatView],
  );
  // First card mutation on a DRAFT chat's board: mint the run WITHOUT starting
  // autopilot, persist the cards on its board, then promote the draft tab via
  // the same snapshot path a first message uses. The user is looking at the
  // board, so the activeRunId-change chatView reset must land back on "board"
  // (pendingBoardViewRef) instead of bouncing them to the welcome chat.
  const handleCreateBoardRun = useCallback(
    async (cards: BoardCard[]) => {
      if (!workspace) throw new Error("No workspace is active.");
      const api = boardBackend();
      if (!api) throw new Error("The board backend isn't available in this build.");
      // Carry the draft composer's live chip selections onto the minted run,
      // exactly like a first send would — without this the promoted chat
      // silently flips back to the backend defaults. The draft key mirrors
      // ChatStack's composerDraftKey ("workspaceId:tabId").
      const activeTab = tabs.tabs.find((tab) => tab.id === tabs.activeId);
      const chip =
        activeTab && activeTab.kind === "chat"
          ? peekChatComposerChipConfig(`${workspace.id}:${activeTab.id}`)
          : undefined;
      const run = await window.spark.orchestration.createRun({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        cwd: workspace.cwd,
        title: cards[0]?.title ? cards[0].title.slice(0, 52) : undefined,
        chatBackend: chip?.backend,
        chatModel: chip?.model,
        chatEffort: chip?.effort,
        coraProfileId: chip?.profileId,
      });
      await api.update({
        runId: run.id,
        baseRevision: 0,
        cards,
        workspaceCwd: workspace.cwd,
      });
      const fresh = await window.spark.orchestration.getRun(run.id).catch(() => null);
      pendingBoardViewRef.current = true;
      onRunSnapshot(fresh ?? run, { select: true, focusRuns: false });
    },
    [workspace, onRunSnapshot, tabs.tabs, tabs.activeId],
  );
  // The Whiteboard pill exists only while this chat actually has a board —
  // an unused surface must not clutter the workbench strip.
  const whiteboardAvailable = Boolean(activeRunForStrip?.whiteboard);
  // Attention dot: Cora updated the board while the user was looking at
  // another surface. Baselined per run on first sight so history never
  // badges; visiting the whiteboard (or any non-Cora edit) marks it seen.
  const whiteboardRevision = activeRunForStrip?.whiteboard?.revision ?? null;
  const whiteboardEditor = activeRunForStrip?.whiteboard?.lastEditedBy ?? null;
  const [whiteboardAttention, setWhiteboardAttention] = useState(false);
  const seenWhiteboardRevisionRef = useRef<Map<string, number>>(new Map());
  const attentionRunRef = useRef<string | null>(null);
  useEffect(() => {
    // On the commit where the active run just changed, chatView still belongs
    // to the previous run (its reset lands one commit later) — a stale
    // "whiteboard" view must not mark the new run's board as seen.
    const runJustChanged = attentionRunRef.current !== activeRunId;
    attentionRunRef.current = activeRunId;
    if (!activeRunId || !activeRunForStrip) {
      setWhiteboardAttention(false);
      return;
    }
    const seenMap = seenWhiteboardRevisionRef.current;
    if (!seenMap.has(activeRunId)) {
      seenMap.set(activeRunId, whiteboardRevision ?? -1);
      setWhiteboardAttention(false);
      return;
    }
    if (whiteboardRevision === null) {
      seenMap.set(activeRunId, -1);
      setWhiteboardAttention(false);
      return;
    }
    // A revision below the seen baseline means the board was cleared and
    // rebuilt from scratch (revisions restart at 1) — an entirely new board
    // deserves attention like any other unseen update.
    if (whiteboardRevision < (seenMap.get(activeRunId) ?? -1)) {
      seenMap.set(activeRunId, -1);
    }
    const viewingWhiteboard =
      chatView === "whiteboard" && effectiveActiveId === activeChatTabId && !runJustChanged;
    if (viewingWhiteboard || whiteboardEditor !== "cora") {
      seenMap.set(activeRunId, whiteboardRevision);
      setWhiteboardAttention(false);
      return;
    }
    setWhiteboardAttention(whiteboardRevision > (seenMap.get(activeRunId) ?? -1));
  }, [
    activeRunId,
    activeRunForStrip,
    whiteboardRevision,
    whiteboardEditor,
    chatView,
    effectiveActiveId,
    activeChatTabId,
  ]);
  const handleInnerSelectTab = useCallback(
    (id: TabId) => setActiveTab(id),
    [setActiveTab],
  );
  // A docked chat's own sub-navigation, rendered INSIDE its cell by ChatStack.
  //
  // The workbench-level strip keys off the active tab, and a docked chat is
  // never the active tab (its host terminal is) — so docking a chat silently
  // stripped it of Chat / Kanban / Runs / Terminal and left the conversation
  // as the only reachable surface. The strip belongs to the chat, so when the
  // chat moves into a cell it moves with it.
  //
  // These handlers deliberately drop the setActiveTab half of their
  // workbench-level twins: selecting a docked tab would "activate" a tab that
  // has no workbench slot, blanking the center while the cell keeps painting.
  // Flipping the view is the whole job here. Runs / preview pills still route
  // through handleInnerSelectTab — those are real tabs of their own.
  const handleDockedChatClick = useCallback(() => changeChatView("chat"), [changeChatView]);
  const handleDockedWhiteboardClick = useCallback(
    () => changeChatView("whiteboard"),
    [changeChatView],
  );
  const handleDockedBoardClick = useCallback(() => changeChatView("board"), [changeChatView]);
  // Returns whether a pane was actually focused, so callers with their own
  // notice surface (the board's card button) can explain a miss — a finished
  // worker's pane does not survive an app restart. The Runs Inspector ignores
  // the return value.
  const handleOpenWorkerTerminal = useCallback(
    (workerTaskId: string): boolean => {
      if (!activeRunId) return false;
      const workerTab = tabs.tabs.find(
        (tab): tab is TerminalTab =>
          tab.kind === "terminal" &&
          tab.scope?.kind === "workers" &&
          tab.scope.runId === activeRunId,
      );
      if (!workerTab) return false;
      const leaf = findWorkerLeafByTaskId(workerTab.root, workerTaskId);
      if (!leaf) return false;
      setActiveTerminalPane(workerTab.id, leaf.paneId);
      setActiveTab(workerTab.id);
      return true;
    },
    [activeRunId, tabs.tabs, setActiveTab, setActiveTerminalPane],
  );
  // When the underlying active tab is run-owned, the top strip should still
  // highlight the chat that owns it so the user keeps a "you're inside this
  // chat" anchor while viewing a worker / Runs / preview.
  const topStripActiveId = useMemo(
    () => resolveTopStripActiveId(effectiveActiveId, visibleTabs, topStripTabs),
    [effectiveActiveId, visibleTabs, topStripTabs],
  );

  // Top-strip selection routes through the chat-surface layer: clicking a
  // chat pill restores that chat's remembered run-owned surface (worker grid
  // / Runs canvas), or reads as the exit-to-conversation gesture when one of
  // its surfaces is already on screen.
  const handleTabSelect = selectTopStripTab;
  const handleTabClose = useCallback(
    (id: TabId) => confirmUserClose(layoutTabsRef.current, [{ tabId: id }], () => closeTab(id)),
    [closeTab],
  );
  const handleEditorDirty = useCallback(
    (id: TabId, dirty: boolean) => setDirty(id, dirty),
    [setDirty],
  );
  const handleSparkOpen = useCallback(
    (input: { file: string; line?: number; column?: number }) => {
      onSparkOpenFile(input.file);
      // A link with a line suffix (src/a.ts:42) shows that line once the
      // editor has read the file.
      if (input.line !== undefined && input.line > 0) {
        requestEditorReveal(input.file, { line: input.line, ...(input.column ? { column: input.column } : {}) });
      }
    },
    [onSparkOpenFile],
  );
  const handlePaneExit = useCallback(
    (tabId: string, paneId: string, info: PtyExitInfo) =>
      onTerminalPaneExit(tabId, paneId, info),
    [onTerminalPaneExit],
  );
  const handleActivatePane = useCallback(
    (tabId: string, paneId: string) => setActiveTerminalPane(tabId, paneId),
    [setActiveTerminalPane],
  );
  const handleSplitRatioChange = useCallback(
    (tabId: string, path: Parameters<typeof setTerminalSplitRatio>[1], ratio: number) =>
      setTerminalSplitRatio(tabId, path, ratio),
    [setTerminalSplitRatio],
  );
  const handleSplitPane = useCallback(
    (
      tabId: string,
      paneId: string,
      direction: Parameters<typeof splitTerminalPane>[2],
      autorun?: string,
      agentSession?: TerminalAgentSession | null,
      cwd?: string,
    ) => {
      return splitTerminalPane(tabId, paneId, direction, autorun, agentSession, cwd);
    },
    [splitTerminalPane],
  );
  const handleMovePane = useCallback(
    (
      payload: TerminalPaneDragPayload,
      targetTabId: string,
      target?: Parameters<typeof moveTerminalPane>[3],
    ) => moveTerminalPane(payload.tabId, payload.paneId, targetTabId, target),
    [moveTerminalPane],
  );
  const handleClosePane = useCallback(
    (tabId: string, paneId: string) =>
      confirmUserClose(layoutTabsRef.current, [{ tabId, paneId }], () => closeTerminalPane(tabId, paneId)),
    [closeTerminalPane],
  );
  const handlePaneZoomToggle = useCallback(
    (tabId: string, paneId: string) => toggleTerminalPaneZoom(tabId, paneId),
    [toggleTerminalPaneZoom],
  );
  // Each hidden kept-alive terminal layer needs a flush callback bound to its
  // own workspaceId. An inline arrow per layer would change identity every App
  // render and defeat TerminalStack's memo, so cache one closure per workspace
  // (flushWorkspaceScrollbackNow is stable, so cached closures never go stale;
  // the map is bounded by the workspaces mounted this session).
  const hiddenFlushScrollbackFnsRef = useRef(
    new Map<
      string,
      (entries: Array<{ tabId: TabId; paneId: string; text: string }>) => void
    >(),
  );
  const flushScrollbackForHiddenLayer = (workspaceId: string) => {
    const cache = hiddenFlushScrollbackFnsRef.current;
    let fn = cache.get(workspaceId);
    if (!fn) {
      fn = (entries) => flushWorkspaceScrollbackNow(workspaceId, entries);
      cache.set(workspaceId, fn);
    }
    return fn;
  };
  const handleDockTabDrop = useCallback(
    (
      dockedTabId: string,
      hostTabId: string,
      target: {
        paneId: string;
        direction: "horizontal" | "vertical";
        position: "before" | "after";
        mode: "split" | "line";
      },
    ) => {
      dockTabInTerminal(dockedTabId, hostTabId, target);
    },
    [dockTabInTerminal],
  );
  // Menu route into the grid: no drag, so useTabs resolves the host (the grid
  // on screen, else a container minted around the surface the user is looking
  // at) and places the cell itself.
  const handleOpenInSplit = useCallback(
    (dockedTabId: string) => {
      openTabInSplit(dockedTabId);
    },
    [openTabInSplit],
  );
  const splitTabBeside = tabs.splitTabBeside;
  const handleSplitTab = useCallback(
    (tabId: string, direction: SplitDirection) => {
      const change = splitTabBeside(tabId, direction);
      if (!change.ok) emitLocalToast("Could not split that tab", change.reason, "warning");
    },
    [splitTabBeside],
  );
  const handleUndockTab = useCallback(
    (dockedTabId: string) => undockTab(dockedTabId, { focus: true }),
    [undockTab],
  );
  // The × on a dock cell closes the TAB (same meaning it has everywhere else);
  // undocking is the separate, non-destructive control beside it.
  const handleCloseDockedTab = useCallback(
    (dockedTabId: string) => confirmUserClose(layoutTabsRef.current, [{ tabId: dockedTabId }], () => closeTab(dockedTabId)),
    [closeTab],
  );

  // Safety net for dock cells whose tab disappeared without going through
  // closeTab — a chat tab dropped by syncChatTabsToRuns when its run is
  // archived, say. Only runs when a reference is genuinely dangling.
  useEffect(() => {
    for (const [dockedTabId] of dockIndex) {
      if (visibleTabs.some((tab) => tab.id === dockedTabId)) continue;
      if (tabs.tabs.some((tab) => tab.id === dockedTabId)) continue;
      undockTab(dockedTabId);
    }
  }, [dockIndex, visibleTabs, tabs.tabs, undockTab]);
  // A restored pane's `--resume` probe found no transcript on disk (pruned, or
  // the session id went stale). Clear the dead pointer so the pane stops trying
  // to resume it AND so a future launch in this pane can capture a fresh session
  // — without this, a single failed restore stranded the pointer permanently and
  // the pane could never self-heal.
  const handleLeafResumeUnavailable = useCallback(
    (tabId: string, paneId: string) => {
      setLeafAgentSession(tabId, paneId, null);
    },
    [setLeafAgentSession],
  );
  // A failed Claude restore self-healed: the pane launched a FRESH forced-id
  // session (buildClaudeLaunch) in the same cwd. Persist the replacement
  // pointer so the next reopen resumes the new conversation instead of the
  // dead one.
  const handleLeafResumeFallback = useCallback(
    (tabId: string, paneId: string, session: TerminalAgentSession) => {
      setLeafAgentSession(tabId, paneId, session);
    },
    [setLeafAgentSession],
  );
  // A restored pane's first mount made its boot-restore attempt (whatever the
  // outcome) — clear the one-shot hydration marker so no later remount of the
  // pane auto-resumes again.
  const handleLeafBootResumeConsumed = useCallback(
    (tabId: string, paneId: string) => {
      setLeafBootResumeConsumed(tabId, paneId);
    },
    [setLeafBootResumeConsumed],
  );
  // Agent hibernation. A pane wakes only while on screen and after the user
  // asked, but the clear is workspace-agnostic so a wake that finishes after
  // a switch still lands.
  const handlePaneWoke = useCallback(
    (_tabId: string, paneId: string) => setPaneHibernation(paneId, null),
    [setPaneHibernation],
  );
  // A pane that finds itself asleep keeps a mark that is already there: it
  // may carry a Resume the user just pressed.
  // The pane's own hibernated exit marks it first, bare; Sleep now's answer
  // (fillOnly) lands after it and only fills in the card's line and the
  // memory freed (fillSleepMark). An existing mark keeps its time and
  // anything the user put on it (Resume).
  const handlePaneAsleep = useCallback(
    (_tabId: string, paneId: string, hibernation: TerminalLeafHibernation, fillOnly?: boolean) =>
      updateLeafHibernation(paneId, (current) =>
        current || fillOnly ? fillSleepMark(current, hibernation) : hibernation,
      ),
    [updateLeafHibernation],
  );
  const handlePaneKeepAwake = useCallback(
    (tabId: string, paneId: string, keepAwake: boolean) => setLeafKeepAwake(tabId, paneId, keepAwake),
    [setLeafKeepAwake],
  );
  const handlePaneResumeRequest = useCallback(
    (tabId: string, paneId: string, keepRunning: boolean) => {
      if (keepRunning) setLeafKeepAwake(tabId, paneId, true);
      patchPaneHibernation(paneId, { resumeRequested: true, wakeError: null });
    },
    [patchPaneHibernation, setLeafKeepAwake],
  );
  const handlePaneWakeFailed = useCallback(
    (_tabId: string, paneId: string, message: string) =>
      patchPaneHibernation(paneId, { resumeRequested: false, wakeError: message }),
    [patchPaneHibernation],
  );
  const handleWhiteboardSavedAs = useCallback(
    (id: TabId, path: string) => tabs.saveWhiteboardTabAs(id, entryFromPath(path)),
    [tabs.saveWhiteboardTabAs],
  );

  // Load ChatStack on first visible or docked chat tab, then keep it mounted
  // so every visited workspace retains its chat surface and scroll position.
  const chatStackMounted = useLatch(
    visibleTabs.some((tab) => tab.kind === "chat" && (tab.id === effectiveActiveId || dockIndex.has(tab.id))),
  );

  // Keep Preview registry synced with the active workspace even before any
  // preview tab loads PreviewStack.
  const activeLayerHasPreview = visibleTabs.some((tab) => tab.kind === "preview");
  useEffect(() => {
    if (!activeLayerHasPreview) {
      setActivePreviewTab(effectiveActiveId ?? null, workspace?.id ?? null);
    }
  }, [activeLayerHasPreview, effectiveActiveId, workspace?.id]);

  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        minHeight: 0,
      }}
    >
      <TabBar
        tabs={topStripTabs}
        activeId={topStripActiveId}
        onSelect={handleTabSelect}
        onClose={handleTabClose}
        onNewTerminal={onNewTerminalTab}
        onNewPreview={onNewPreviewTab}
        onNewClaudeWorker={onNewClaudeWorker}
        onNewCodexWorker={onNewCodexWorker}
        onNewGrokWorker={onNewGrokWorker}
        onNewPiWorker={onNewPiWorker}
        onNewAntigravityWorker={onNewAntigravityWorker}
        onOpenSessionPicker={onOpenSessionPicker}
        onNewChat={onNewChat}
        onRenameChat={onRenameChat}
        onCloseChat={onCloseChat}
        onTerminalPaneDrop={onTerminalPaneDrop}
        groupActions={tabGroupActions}
        onPinEditorTab={onPinEditorTab}
        onPinDiffTab={onPinDiffTab}
        onOpenInSplit={handleOpenInSplit}
        onSplitTab={handleSplitTab}
        pickerHints={pickerHints}
        closeOnMiddleClick={closeTabsOnMiddleClick}
        workspaceId={workspace?.id ?? null}
      />
      {innerStripVisible && (
        <InnerTabStrip
          activeId={effectiveActiveId}
          activeChatTabId={activeChatTabId}
          chatView={chatView}
          whiteboardAvailable={whiteboardAvailable}
          whiteboardCreatable={Boolean(activeRunForStrip)}
          whiteboardAttention={whiteboardAttention}
          runsTab={runOwnedTabs.runs}
          onChatClick={handleInnerChatClick}
          onWhiteboardClick={handleInnerWhiteboardClick}
          onBoardClick={handleInnerBoardClick}
          onSelectTab={handleInnerSelectTab}
        />
      )}
      {workspace && <BackgroundAgentNotice workspaceId={workspace.id} />}
      <div style={{ flex: 1, position: "relative", minWidth: 0, minHeight: 0 }}>
        {/* Also when effectiveActiveId is null with tabs present: every
            remaining tab is run-owned with no owning chat open (nothing is
            eligible to activate), and the empty state beats a blank void. */}
        {(visibleTabs.length === 0 || !effectiveActiveId) && (
          <EmptyWorkbench
            onNewChat={onNewChat}
            onNewTerminal={onNewTerminalTab}
            hints={pickerHints}
          />
        )}
        {chatStackMounted && (
          <LazyPartBoundary>
          <Suspense fallback={null}>
            <ChatStack
              tabs={visibleTabs}
              activeId={effectiveActiveId}
              dockIndex={dockIndex}
              dockedStrip={
                dockedChatTabId ? (
                  <InnerTabStrip
                    activeId={dockedChatTabId}
                    activeChatTabId={dockedChatTabId}
                    chatView={chatView}
                    whiteboardAvailable={whiteboardAvailable}
                    whiteboardCreatable={Boolean(activeRunForStrip)}
                    whiteboardAttention={whiteboardAttention}
                    runsTab={runOwnedTabs.runs}
                    onChatClick={handleDockedChatClick}
                    onWhiteboardClick={handleDockedWhiteboardClick}
                    onBoardClick={handleDockedBoardClick}
                    onSelectTab={handleInnerSelectTab}
                  />
                ) : null
              }
              workspace={workspace}
              tabsWorkspaceId={tabs.tabsWorkspaceId}
              validWorkspaceIds={validWorkspaceIds}
              runs={runs}
              runsWorkspaceId={runsWorkspaceId}
              activeRunId={activeRunId}
              chatView={chatView}
              onChatViewChange={changeChatView}
              onOpenBoardCardRun={handleOpenBoardCardRunInChat}
              onOpenBoardWorkerTerminal={handleOpenWorkerTerminal}
              onCreateBoardRun={handleCreateBoardRun}
              onSelectRun={onSelectRun}
              onRunSnapshot={onRunSnapshot}
              onSaveChatView={setChatTabView}
            />
          </Suspense>
          </LazyPartBoundary>
        )}
        {visibleTabs.some((tab) => tab.kind === "editor") && (
          <Suspense fallback={null}>
            <EditorStack
              tabs={visibleTabs}
              activeId={effectiveActiveId}
              dockIndex={dockIndex}
              onActivatePane={setActiveTerminalPane}
              onDirtyChange={handleEditorDirty}
              onViewChange={setEditorView}
              onClose={handleTabClose}
              onSaved={onFileSaved}
              markupOpenMode={markupOpenMode}
            />
          </Suspense>
        )}
        {visibleTabs.some((tab) => tab.kind === "diff") && (
          <LazyPartBoundary>
          <Suspense fallback={null}>
            <DiffStack
              tabs={visibleTabs}
              activeId={effectiveActiveId}
              dockIndex={dockIndex}
              cwd={gitCwd ?? workspace?.cwd ?? null}
              status={gitStatus}
              gitVersion={gitVersion}
              onOpenFile={onSparkOpenFile}
              onChanged={onGitChanged}
              onCloseTab={handleTabClose}
              onOpenFileDiff={openReviewFileDiff}
              onLaunchAgent={launchReviewAgent}
              onViewChange={setTabView}
            />
          </Suspense>
          </LazyPartBoundary>
        )}
        {/* A bounded set of mounted TerminalStacks. The active workspace is
            visible; one recent workspace stays warm for instant switching and
            bridge-owned background terminals stay mounted while in use. */}
        {terminalWorkspaceLayers.map((layer) => {
          const isActive = layer.active;
          return (
            <div
              key={layer.workspaceId}
              style={{
                position: "absolute",
                inset: 0,
                visibility: isActive ? "visible" : "hidden",
                // Always none — this layer paints above ChatStack, so enabling
                // pointer events here would let its empty space swallow clicks
                // aimed at the chat surface below (dead composer buttons).
                // TerminalStack keeps its own root at pointer-events:none and
                // each visible terminal-tab wrapper re-enables auto for itself.
                pointerEvents: "none",
              }}
            >
              <TerminalStack
                tabs={layer.tabs}
                activeId={isActive ? effectiveActiveId : null}
                workspaceVisible={isActive}
                shell={shell}
                scrollbackLineLimit={terminalScrollbackLineLimit}
                onDetectedUrl={isActive ? onDetectedUrl : noopTerminalCb}
                onSparkOpen={isActive ? handleSparkOpen : noopTerminalCb}
                onPaneExit={isActive ? handlePaneExit : onHiddenTerminalPaneExit}
                onActivatePane={isActive ? handleActivatePane : noopTerminalCb}
                onSplitRatioChange={isActive ? handleSplitRatioChange : noopTerminalCb}
                onSplitPane={isActive ? handleSplitPane : noopTerminalCb}
                onMovePane={isActive ? handleMovePane : noopTerminalCb}
                onClosePane={isActive ? handleClosePane : noopTerminalCb}
                onDockTabDrop={isActive ? handleDockTabDrop : noopTerminalCb}
                onUndockTab={isActive ? handleUndockTab : noopTerminalCb}
                onCloseDockedTab={isActive ? handleCloseDockedTab : noopTerminalCb}
                onTabZoomToggle={isActive ? handlePaneZoomToggle : noopTerminalCb}
                onPaneCwd={isActive ? onPaneCwd : noopTerminalCb}
                onPaneActivity={isActive ? onPaneActivity : noopTerminalCb}
                onPaneUserInput={isActive ? onPaneUserInput : noopTerminalCb}
                onPaneScrollback={isActive ? onPaneScrollback : noopTerminalCb}
                onFlushScrollback={
                  isActive
                    ? tabs.flushScrollbackNow
                    : flushScrollbackForHiddenLayer(layer.workspaceId)
                }
                onPaneAgentState={isActive ? onTerminalPaneAgentState : noopTerminalCb}
                onPaneRuntimeState={isActive ? onTerminalPaneRuntimeState : noopTerminalCb}
                onPaneResumeUnavailable={isActive ? handleLeafResumeUnavailable : noopTerminalCb}
                onPaneResumeFallback={isActive ? handleLeafResumeFallback : noopTerminalCb}
                onPaneBootResumeConsumed={isActive ? handleLeafBootResumeConsumed : noopTerminalCb}
                onPaneWoke={handlePaneWoke}
                onPaneAsleep={handlePaneAsleep}
                onPaneKeepAwake={isActive ? handlePaneKeepAwake : noopTerminalCb}
                onPaneResumeRequest={handlePaneResumeRequest}
                onPaneWakeFailed={handlePaneWakeFailed}
                onPaneSessionAdopt={tabs.setPaneAgentSession}
                onBackToRuns={isActive ? handleBackToRuns : noopTerminalCb}
              />
            </div>
          );
        })}
        {browserWorkspaceLayers
          .filter((layer) => layer.tabs.some((tab) => tab.kind === "preview"))
          .map((layer) => (
            <LazyPartBoundary key={layer.workspaceId} hidden={!layer.active}>
              <Suspense fallback={null}>
                <PreviewStack
                  workspaceId={layer.workspaceId}
                  workspaceActive={layer.active}
                  tabs={layer.tabs}
                  activeId={layer.active ? effectiveActiveId : null}
                  dockIndex={dockIndex}
                  onUrlChange={onPreviewUrlChange}
                  onViewChange={onPreviewViewChange}
                />
              </Suspense>
            </LazyPartBoundary>
          ))}
        <SplitDropOverlay tabs={visibleTabs} activeId={effectiveActiveId} onDrop={tabs.splitDrop} />
        {visibleTabs.some((tab) => tab.kind === "runs") && (
          <Suspense fallback={null}>
            <RunsStack
              tabs={visibleTabs}
              activeId={effectiveActiveId}
              workspace={workspace}
              runs={runs}
              runsWorkspaceId={runsWorkspaceId}
              activeRunId={activeRunId}
              onSelectRun={onSelectRun}
              onOpenWorkerTerminal={handleOpenWorkerTerminal}
            />
          </Suspense>
        )}
        {visibleTabs.some((tab) => tab.kind === "automations") && (
          <Suspense fallback={null}>
            <AutomationsStack
              tabs={visibleTabs}
              activeId={effectiveActiveId}
              dockIndex={dockIndex}
              workspace={workspace}
              onOpenRunChat={handleOpenBoardCardRunInChat}
              onAskCora={handleAskCora}
              onViewChange={setTabView}
            />
          </Suspense>
        )}
        {visibleTabs.some((tab) => tab.kind === "usage") && (
          <Suspense fallback={null}>
            <UsageStack
              tabs={visibleTabs}
              activeId={effectiveActiveId}
              dockIndex={dockIndex}
              onViewChange={setTabView}
            />
          </Suspense>
        )}
        {visibleTabs.some((tab) => tab.kind === "whiteboard") && (
          <Suspense fallback={null}>
            <WhiteboardStack
              tabs={visibleTabs}
              activeId={effectiveActiveId}
              dockIndex={dockIndex}
              workspacePath={workspace?.cwd ?? null}
              registerDispose={registerDispose}
              onSavedAs={handleWhiteboardSavedAs}
              onSaved={onFileSaved}
            />
          </Suspense>
        )}
        {/* The legacy hidden orchestration TerminalGrid was removed: worker
            PTYs now spawn inside the user-visible TerminalStack via the
            launch_requested claim flow in App.tsx. This means worker
            output is watchable, and one PTY surface (TerminalStack) carries
            both user shells and worker shells. */}
      </div>
    </div>
  );
});

// Memoized: its sole prop `onCreate` is a stable useCallback, so this static
// empty-state view never re-renders once mounted.
const NoWorkspace = React.memo(function NoWorkspace({ onCreate }: { onCreate: () => void }) {
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        background: "var(--bg)",
        backgroundImage:
          "radial-gradient(circle, var(--rule-soft) 1px, transparent 1px)",
        backgroundSize: "24px 24px",
        color: "var(--muted)",
        padding: 32,
        textAlign: "center",
      }}
    >
      <div className="spark-eyebrow" style={{ marginBottom: 2 }}>
        No workspace
      </div>
      <div
        style={{
          fontFamily: "var(--font-sans)",
          fontSize: 24,
          fontWeight: 700,
          color: "var(--ink)",
          letterSpacing: "-0.005em",
        }}
      >
        Your workspace is empty
      </div>
      <div
        style={{
          fontFamily: "var(--font-sans)",
          fontSize: 13,
          fontWeight: 400,
          color: "var(--ink-dim)",
          marginBottom: 8,
        }}
      >
        Pick a folder to start orchestrating workers in it.
      </div>
      <button
        type="button"
        onClick={onCreate}
        style={{
          appearance: "none",
          background: "transparent",
          border: "1px solid var(--rule-strong)",
          borderRadius: 6,
          boxShadow: "var(--lift-hi)",
          color: "var(--ink-dim)",
          padding: "10px 18px",
          fontFamily: "var(--font-sans)",
          fontSize: 12,
          letterSpacing: "0.04em",
          fontWeight: 600,
          cursor: "default",
          transition:
            "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = "var(--accent-soft)";
          e.currentTarget.style.borderColor = "var(--accent-edge)";
          e.currentTarget.style.color = "var(--ink)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = "transparent";
          e.currentTarget.style.borderColor = "var(--rule-strong)";
          e.currentTarget.style.color = "var(--ink-dim)";
        }}
      >
        + Add a workspace
      </button>
      <div
        style={{
          marginTop: 12,
          fontFamily: "var(--font-sans)",
          fontSize: 11,
          color: "var(--muted)",
          display: "inline-flex",
          alignItems: "baseline",
          gap: 6,
        }}
      >
        <span>Codara Studio stores its data in</span>
        <span
          style={{
            fontFamily: "var(--font-mono)",
            color: "var(--ink-dim)",
          }}
        >
          ~/.codarastudio
        </span>
      </div>
    </div>
  );
});

// Centered empty state for a workspace whose tab strip is empty: a brand-new
// workspace (nothing opens by default) or one whose user closed the Cora chat
// and every terminal. The close STICKS (no tab is auto-respawned), so this is
// a legitimate resting state, not an error; it gives the user the obvious ways
// in, each with its live keyboard shortcut. The "+" picker in the
// top strip offers the same actions plus Open file / Preview / Automations.
const EmptyWorkbench = React.memo(function EmptyWorkbench({
  onNewChat,
  onNewTerminal,
  hints,
}: {
  onNewChat: () => void;
  onNewTerminal: () => void;
  hints: PickerHints;
}) {
  const hintStyle: React.CSSProperties = {
    marginLeft: 10,
    fontFamily: "var(--font-mono)",
    fontSize: 11,
    fontWeight: 500,
    letterSpacing: 0,
    opacity: 0.7,
  };
  const buttonStyle: React.CSSProperties = {
    appearance: "none",
    background: "transparent",
    border: "1px solid var(--rule-strong)",
    borderRadius: 6,
    boxShadow: "var(--lift-hi)",
    color: "var(--ink-dim)",
    padding: "10px 18px",
    fontFamily: "var(--font-sans)",
    fontSize: 12,
    letterSpacing: "0.04em",
    fontWeight: 600,
    cursor: "default",
    transition:
      "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
  };
  const onEnter = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.style.background = "var(--accent-soft)";
    e.currentTarget.style.borderColor = "var(--accent-edge)";
    e.currentTarget.style.color = "var(--ink)";
  };
  const onLeave = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.style.background = "transparent";
    e.currentTarget.style.borderColor = "var(--rule-strong)";
    e.currentTarget.style.color = "var(--ink-dim)";
  };
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        // Above the (null-or-hidden) tab stacks so the buttons are always
        // clickable even if a worker terminal pane stays mounted-but-hidden.
        zIndex: 2,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        background: "var(--bg)",
        backgroundImage:
          "radial-gradient(circle, var(--rule-soft) 1px, transparent 1px)",
        backgroundSize: "24px 24px",
        color: "var(--muted)",
        padding: 32,
        textAlign: "center",
      }}
    >
      <div className="spark-eyebrow" style={{ marginBottom: 2 }}>
        No tabs open
      </div>
      <div
        style={{
          fontFamily: "var(--font-sans)",
          fontSize: 24,
          fontWeight: 700,
          color: "var(--ink)",
          letterSpacing: "-0.005em",
        }}
      >
        Nothing open here
      </div>
      <div
        style={{
          fontFamily: "var(--font-sans)",
          fontSize: 13,
          fontWeight: 400,
          color: "var(--ink-dim)",
          marginBottom: 8,
        }}
      >
        Start a chat with Cora or open a terminal. Past chats are still in the
        history popover.
      </div>
      <div style={{ display: "inline-flex", gap: 10 }}>
        <button
          type="button"
          onClick={onNewChat}
          style={{ ...buttonStyle, color: "var(--accent-text)", borderColor: "var(--accent-edge)" }}
          onMouseEnter={onEnter}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = "transparent";
            e.currentTarget.style.borderColor = "var(--accent-edge)";
            e.currentTarget.style.color = "var(--accent-text)";
          }}
        >
          + New chat
          {hints.chat && <span style={hintStyle}>{hints.chat}</span>}
        </button>
        <button
          type="button"
          onClick={onNewTerminal}
          style={buttonStyle}
          onMouseEnter={onEnter}
          onMouseLeave={onLeave}
        >
          + New terminal
          {hints.terminal && <span style={hintStyle}>{hints.terminal}</span>}
        </button>
      </div>
    </div>
  );
});
