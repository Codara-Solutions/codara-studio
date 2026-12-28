import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import WorkspaceMenuItems from "./WorkspaceMenuItems";
import { isRewinding, subscribeRewindStatus } from "../components/Terminal/codexRewindStatus";
import { isRemotePath } from "@shared/remote";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { AnswerScope, AnswerToggle } from "../components/Terminal/InlineAnswer";
import { TerminalPane, type TerminalPaneHandle } from "../components/Terminal/TerminalPane";
import { KeepAwakeButton, SleepingPaneChip, SleepNowAnnouncer, SleepNowButton, SleepNowNotice } from "../components/Terminal/AgentSleepControls";
import { isAgentHibernationRuntime, sleepNowRefusalMessage } from "@shared/agent-hibernation";
import { requestAgentSleep } from "../lib/requestAgentSleep";
import type { TerminalLeafHibernation } from "./types";
import {
  overlayStartupCommand,
  paneOverlaysSnapshot,
  subscribePaneOverlays,
} from "../components/Terminal/paneOverlays";
import type {
  PtyExitInfo,
  RuntimeState,
  ShellInfo,
  TerminalAgentForegroundState,
} from "@shared/types";
import type { SparkOpenInput } from "../components/Terminal/useTerminalSession";
import { copyTerminalContext } from "../components/Terminal/terminalActions";
import { TerminalContextGlyph } from "../components/Terminal/TerminalGlyphs";
import DockedPaneChrome from "./DockedPaneChrome";
import { dockLeaf, isDockLeaf } from "./dock";
import {
  DOCK_CHROME_H,
  DOCK_CHROME_Z,
  clearDockPlacementsForHost,
  publishDockPlacements,
} from "./dockGeometry";
import {
  findLeaf,
  insertLeafAtLeaf,
  removeLeaf,
  smartAddTarget,
  type PanePath,
} from "./paneTree";
import type {
  PaneNode,
  Tab,
  TabId,
  TerminalAgentSession,
  TerminalLeaf,
  TerminalLeafWorker,
  TerminalSplit,
  TerminalTab,
} from "./types";
import { BackIcon, CloseIcon, DragHandleIcon, LockIcon, PlusIcon, SplitDownIcon, SplitRightIcon, ZoomPaneIcon } from "../components/icons";
import { workerModelLabel } from "../components/runs/run-format";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import SessionAgentMark from "../components/session-search/SessionAgentMark";
import LaunchViewSwitch from "../components/session-search/LaunchViewSwitch";
import { agentBrandColor, agentBrandRuntime } from "../lib/agent-brand";
import { visibleWorkerChip, workerFault } from "./terminalAgentState";
import { mayOpenInChat, showsEngineChat } from "./engineChatLeaf";
import { engineChatPanes, engineChatPanesVersion, subscribeEngineChatPanes } from "../lib/engineChatPanes";
import { subagentPanel, subagentPanelsVersion, subscribeSubagentPanels } from "../lib/subagentPanels";
import {
  TERMINAL_PANE_DRAG_MIME,
  beginTerminalPaneDrag,
  endTerminalPaneDrag,
  parseTerminalPaneDrag,
  peekTerminalPaneDrag,
  peekTerminalPaneDragState,
  subscribeTerminalPaneDrag,
  TAB_DOCK_DRAG_MIME,
  endTabDockDrag,
  parseTabDockDrag,
  peekTabDockDrag,
  peekTabDockDragState,
  subscribeTabDockDrag,
  updateTabDockDragPosition,
  type TabDockDragState,
  updateTerminalPaneDragPosition,
  type TerminalPaneDragPoint,
  type TerminalPaneDragPayload,
  type TerminalPaneDragState,
} from "./terminalDrag";
import {
  SESSION_LAUNCHERS,
  workerSessionsRuntime,
} from "../workers/launch-commands";
import { offerWorkerSessions } from "../components/session-search/sessionSearchStore";

const WhereLaunch = React.lazy(() => import("../components/machines/WhereLaunch"));

// Only a sleeping pane shows it, so it stays out of the startup bundle.
const SleepingPaneCard = React.lazy(() => import("../components/Terminal/SleepingPaneCard"));
const MoreMenu = React.lazy(() => import("../components/chat-engine/MoreMenu").then((module) => ({ default: module.MoreMenu })));

// TerminalStack hosts every terminal tab in the workspace. Each tab carries a
// recursive PaneNode tree — leaves are PTY-backed panes, splits are
// horizontal/vertical pairs separated by a draggable handle.
//
// Panes must outlive both tab switches AND tree restructures (split / close),
// otherwise an xterm instance — and the PTY behind it — gets destroyed and
// respawned as a blank shell. Tab switches are handled by keeping every tab
// mounted (visibility:hidden). Tree restructures are handled by rendering the
// tree FLAT: layoutPanes turns it into an absolutely-positioned list of
// leaves keyed by paneId, so a split or close just adds/removes one key and
// every pane that stayed put keeps its scrollback. A recursive render can't
// do this — it changes the React component *type* at a tree position
// whenever a leaf becomes a split, which unmounts the pane.
//
// `onDetectedUrl` carries (tabId, paneId, url, meta) so App.tsx can suppress repeat
// preview-tab spawns per pane (a chatty dev server shouldn't open ten
// previews if the user happens to scroll its log).

// Placeholder ShellInfo for Pi-harness worker panes. Their pty is a display
// session that MAIN already owns (run-store's ensurePiWorkerDisplayPty); the
// pane only ever ATTACHES, and pty-manager's existing-session branch ignores
// the shell. Same fail-closed contract as BACKEND_TERMINAL_SHELL: if the
// session is gone (attempt finished between the reconcile loop's exists check
// and this mount), the accidental spawn fails on a no-op executable with a
// visible one-liner instead of leaving a bare interactive shell wearing the
// worker's name.
const PI_WORKER_DISPLAY_SHELL: ShellInfo = {
  id: "spark-pi-worker-display",
  label: "Pi worker display",
  exe: "noop",
  args: [],
  family: "other",
};

const PaneAgents = React.lazy(() => import("../components/Terminal/PaneAgents"));
const EngineChatPane = React.lazy(() => import("./EngineChatPane"));
const SubagentPanel = React.lazy(() => import("./SubagentPanel"));

interface Props {
  workspaceId?: string;
  tabs: Tab[];
  activeId: TabId | null;
  // False when this stack belongs to a workspace that is mounted-but-hidden
  // (kept alive across a workspace switch). Defaults to true. Gates the
  // window-level drag listeners so only the visible workspace's stack reacts to
  // a pane drag — N mounted stacks must not each handle the same global drag.
  workspaceVisible?: boolean;
  shell: ShellInfo | null;
  scrollbackLineLimit: number;
  onDetectedUrl: (
    tabId: TabId,
    paneId: string,
    url: string,
    meta?: { replayed?: boolean },
  ) => void;
  onSparkOpen: (input: SparkOpenInput) => void;
  onPaneExit: (tabId: TabId, paneId: string, info: PtyExitInfo) => void;
  onActivatePane: (tabId: TabId, paneId: string) => void;
  onSplitRatioChange: (tabId: TabId, path: PanePath, ratio: number) => void;
  onSplitPane: (
    tabId: TabId,
    paneId: string,
    direction: TerminalSplit["direction"],
    autorun?: string,
    agentSession?: TerminalAgentSession | null,
    cwd?: string,
  ) => void;
  onMovePane: (
    payload: TerminalPaneDragPayload,
    targetTabId: TabId,
    target: {
      paneId: string;
      direction: TerminalSplit["direction"];
      position: "before" | "after";
      mode: "split" | "line";
    },
  ) => void;
  onClosePane: (tabId: TabId, paneId: string) => void;
  // A tab pill was dropped into this tab's grid at the given edge intent.
  onDockTabDrop: (
    tabId: TabId,
    hostTabId: TabId,
    target: {
      paneId: string;
      direction: TerminalSplit["direction"];
      position: "before" | "after";
      mode: "split" | "line";
    },
  ) => void;
  // Return a docked tab to the strip (content survives).
  onUndockTab: (tabId: TabId) => void;
  // Close a docked tab outright — the destructive counterpart to undocking.
  onCloseDockedTab: (tabId: TabId) => void;
  // Toggle the named pane between zoom (full tab area) and normal (its
  // position in the BSP split). The state lives on the TerminalTab so it
  // survives tab switches; the consumer flips `zoomedPaneId` on/off.
  onTabZoomToggle: (tabId: TabId, paneId: string) => void;
  onPaneCwd: (tabId: TabId, paneId: string, cwd: string) => void;
  onPaneActivity: (tabId: TabId, paneId: string) => void;
  onPaneUserInput: (tabId: TabId, paneId: string) => void;
  onPaneScrollback: (tabId: TabId, paneId: string, scrollback: string) => void;
  // Synchronous quit-time persist: collect every pane's final buffer and write
  // it to localStorage in one call. Routed straight to useTabs.flushScrollbackNow.
  onFlushScrollback: (entries: Array<{ tabId: TabId; paneId: string; text: string }>) => void;
  onPaneAgentState: (
    tabId: TabId,
    paneId: string,
    state: TerminalAgentForegroundState,
  ) => void;
  // Finer live agent state (working / blocked / idle / done) from the
  // per-pane runtime poller, used to colour + label the worker chip. Distinct
  // from onPaneAgentState, which carries the binary running/runtime lifecycle.
  onPaneRuntimeState: (tabId: TabId, paneId: string, state: RuntimeState) => void;
  // A restored pane's `--resume` probe found no transcript on disk — clear the
  // stale session pointer so it stops trying to resume and can re-capture.
  onPaneResumeUnavailable: (tabId: TabId, paneId: string) => void;
  // A failed Claude restore self-healed into a fresh forced-id session —
  // persist the replacement pointer on the leaf.
  onPaneResumeFallback: (tabId: TabId, paneId: string, session: TerminalAgentSession) => void;
  // A restored pane's first mount made its boot-restore attempt — clear the
  // leaf's one-shot `bootResume` hydration marker.
  onPaneBootResumeConsumed: (tabId: TabId, paneId: string) => void;
  // Agent hibernation (lib/agentHibernation.ts): a sleeping pane came back,
  // and the user flipped a pane's "Keep running" pin.
  onPaneWoke?: (tabId: TabId, paneId: string) => void;
  // fillOnly: Sleep now's answer, which fills an existing mark and never
  // creates one (the user may have resumed the pane meanwhile).
  onPaneAsleep?: (tabId: TabId, paneId: string, hibernation: TerminalLeafHibernation, fillOnly?: boolean) => void;
  onPaneKeepAwake?: (tabId: TabId, paneId: string, keepAwake: boolean) => void;
  // The user asked for a sleeping pane's agent back (its card, Enter in the
  // pane), optionally pinning it awake; or that resume failed.
  onPaneResumeRequest?: (tabId: TabId, paneId: string, keepRunning: boolean) => void;
  onPaneWakeFailed?: (tabId: TabId, paneId: string, message: string) => void;
  // A pane's session pointer wherever its workspace is now (Sleep now's
  // Antigravity pointer, which must land even if the user switched away).
  onPaneSessionAdopt?: (paneId: string, session: TerminalAgentSession) => void;
  onChatForked: (leaf: TerminalLeaf, nativeSessionId: string) => void;
  // Run-owned worker terminals are an observation surface by default. This
  // returns to the owning run canvas without tearing down the xterm or its PTY.
  onBackToRuns: () => void;
}

// Per-pane bundle of stable callbacks. Cached per `tabId:paneId` so a
// TerminalPane never sees a fresh callback identity (which would make it
// destroy + respawn its xterm + PTY). Hoisted to module scope so the
// extracted TerminalTabPane child below can reference the type.
type Bundle = {
  onDetectedUrl: (url: string, meta?: { replayed?: boolean }) => void;
  onSparkOpen: (input: SparkOpenInput) => void;
  onExit: (info: PtyExitInfo) => void;
  onActivate: () => void;
  onSplitRight: () => void;
  onSplitDown: () => void;
  onSmartAdd: (autorun?: string, agentSession?: TerminalAgentSession | null, cwd?: string) => void;
  onClose: () => void;
  onToggleZoom: () => void;
  onCwd: (cwd: string) => void;
  onActivity: () => void;
  onUserInput: () => void;
  onAgentState: (state: TerminalAgentForegroundState) => void;
  onRuntimeState: (state: RuntimeState) => void;
  onResumeUnavailable: () => void;
  onResumeFallback: (session: TerminalAgentSession) => void;
  onBootResumeConsumed: () => void;
  onWoke: () => void;
  onAsleep: (hibernation: TerminalLeafHibernation) => void;
  onSleepAnswer: (hibernation: TerminalLeafHibernation) => void;
  onSessionAdopt: (session: TerminalAgentSession) => void;
  onKeepAwake: (keepAwake: boolean) => void;
  onResumeRequest: () => void;
  onResumeKeepRunning: () => void;
  onWakeFailed: (message: string) => void;
  // A click, a scroll or a key in the pane: its idle clock starts over.
  onTouched: () => void;
};

// Touches are reported to main at most this often per pane.
const TOUCH_REPORT_MS = 5_000;

// React.memo: with the useTabs API object now memoized, TerminalStack's
// props only change when the tab list / active id / callbacks genuinely
// change, so an unrelated App re-render no longer walks the whole terminal
// stack and re-runs layoutPanes for every tab.
function TerminalStack({
  workspaceId,
  tabs,
  activeId,
  workspaceVisible = true,
  shell,
  scrollbackLineLimit,
  onDetectedUrl,
  onSparkOpen,
  onPaneExit,
  onActivatePane,
  onSplitRatioChange,
  onSplitPane,
  onMovePane,
  onClosePane,
  onDockTabDrop,
  onUndockTab,
  onCloseDockedTab,
  onTabZoomToggle,
  onPaneCwd,
  onPaneActivity,
  onPaneUserInput,
  onPaneScrollback,
  onFlushScrollback,
  onPaneAgentState,
  onPaneRuntimeState,
  onPaneResumeUnavailable,
  onPaneResumeFallback,
  onPaneBootResumeConsumed,
  onPaneWoke,
  onPaneAsleep,
  onPaneKeepAwake,
  onPaneResumeRequest,
  onPaneWakeFailed,
  onPaneSessionAdopt,
  onChatForked,
  onBackToRuns,
}: Props) {
  // Memoize the filtered list so it keeps a stable identity when an
  // unrelated tab kind mutates, and so the bundle-GC effect (keyed on
  // `terminals`) only fires when the terminal set actually changes.
  const terminals = useMemo(
    () => tabs.filter((t): t is TerminalTab => t.kind === "terminal"),
    [tabs],
  );

  // Latest-callback refs so the per-pane closures stay stable across renders;
  // TerminalPane re-creates the xterm instance whenever its prop identities
  // change, so we hand it a stable bundle keyed by paneId.
  const detectedRef = useRef(onDetectedUrl);
  const sparkOpenRef = useRef(onSparkOpen);
  const exitRef = useRef(onPaneExit);
  const activateRef = useRef(onActivatePane);
  const ratioRef = useRef(onSplitRatioChange);
  const splitRef = useRef(onSplitPane);
  const moveRef = useRef(onMovePane);
  const closeRef = useRef(onClosePane);
  const dockDropRef = useRef(onDockTabDrop);
  const undockRef = useRef(onUndockTab);
  const closeDockedRef = useRef(onCloseDockedTab);
  const zoomToggleRef = useRef(onTabZoomToggle);
  const cwdRef = useRef(onPaneCwd);
  const activityRef = useRef(onPaneActivity);
  const userInputRef = useRef(onPaneUserInput);
  const scrollbackRef = useRef(onPaneScrollback);
  const workspaceVisibleRef = useRef(workspaceVisible);
  const flushScrollbackRef = useRef(onFlushScrollback);
  const agentStateRef = useRef(onPaneAgentState);
  const runtimeStateRef = useRef(onPaneRuntimeState);
  const resumeUnavailableRef = useRef(onPaneResumeUnavailable);
  const resumeFallbackRef = useRef(onPaneResumeFallback);
  const bootResumeConsumedRef = useRef(onPaneBootResumeConsumed);
  const wokeRef = useRef(onPaneWoke);
  wokeRef.current = onPaneWoke;
  const asleepRef = useRef(onPaneAsleep);
  asleepRef.current = onPaneAsleep;
  const keepAwakeRef = useRef(onPaneKeepAwake);
  keepAwakeRef.current = onPaneKeepAwake;
  const resumeRequestRef = useRef(onPaneResumeRequest);
  resumeRequestRef.current = onPaneResumeRequest;
  const wakeFailedRef = useRef(onPaneWakeFailed);
  wakeFailedRef.current = onPaneWakeFailed;
  const sessionAdoptRef = useRef(onPaneSessionAdopt);
  sessionAdoptRef.current = onPaneSessionAdopt;
  const lastTouchReportRef = useRef(new Map<string, number>());
  useEffect(() => {
    detectedRef.current = onDetectedUrl;
    sparkOpenRef.current = onSparkOpen;
    exitRef.current = onPaneExit;
    activateRef.current = onActivatePane;
    ratioRef.current = onSplitRatioChange;
    splitRef.current = onSplitPane;
    moveRef.current = onMovePane;
    closeRef.current = onClosePane;
    dockDropRef.current = onDockTabDrop;
    undockRef.current = onUndockTab;
    closeDockedRef.current = onCloseDockedTab;
    zoomToggleRef.current = onTabZoomToggle;
    cwdRef.current = onPaneCwd;
    activityRef.current = onPaneActivity;
    userInputRef.current = onPaneUserInput;
    scrollbackRef.current = onPaneScrollback;
    workspaceVisibleRef.current = workspaceVisible;
    flushScrollbackRef.current = onFlushScrollback;
    agentStateRef.current = onPaneAgentState;
    runtimeStateRef.current = onPaneRuntimeState;
    resumeUnavailableRef.current = onPaneResumeUnavailable;
    resumeFallbackRef.current = onPaneResumeFallback;
    bootResumeConsumedRef.current = onPaneBootResumeConsumed;
  }, [workspaceVisible, onDetectedUrl, onSparkOpen, onPaneExit, onActivatePane, onSplitRatioChange, onSplitPane, onMovePane, onClosePane, onDockTabDrop, onUndockTab, onCloseDockedTab, onTabZoomToggle, onPaneCwd, onPaneActivity, onPaneUserInput, onPaneScrollback, onFlushScrollback, onPaneAgentState, onPaneRuntimeState, onPaneResumeUnavailable, onPaneResumeFallback, onPaneBootResumeConsumed]);

  // Stable identities for the dock chrome: TerminalTabPane is memoized, and a
  // fresh callback identity here would re-render every tab (and with it every
  // xterm-hosting subtree) on any App render.
  const handleDockTabDrop = useCallback(
    (
      droppedTabId: TabId,
      hostTabId: TabId,
      target: {
        paneId: string;
        direction: TerminalSplit["direction"];
        position: "before" | "after";
        mode: "split" | "line";
      },
    ) => dockDropRef.current(droppedTabId, hostTabId, target),
    [],
  );
  const handleUndockTab = useCallback((dockedTabId: TabId) => undockRef.current(dockedTabId), []);
  const handleCloseDockedTab = useCallback(
    (dockedTabId: TabId) => closeDockedRef.current(dockedTabId),
    [],
  );

  // Latest tab roots so the + smart-add button can read whichever PaneNode
  // tree is current at click time (a stale capture would split a tree that
  // no longer matches what the user sees).
  const tabsRef = useRef<TerminalTab[]>([]);
  useEffect(() => {
    tabsRef.current = terminals;
  }, [terminals]);

  // Map of tab id → its rendered root <div>, used to measure actual width
  // and height when deciding which leaf to smart-split. Without measurements
  // we'd have to assume an aspect ratio (the inner widthFrac/heightFrac are
  // unitless), and a wide-screen workspace would always pick the wrong axis.
  const tabRootsRef = useRef(new Map<TabId, HTMLDivElement | null>());
  // useCallback so the per-tab `ref` callback identity is stable — a fresh
  // identity would make React detach + re-run the ref on every render.
  const setTabRoot = useCallback((id: TabId, el: HTMLDivElement | null) => {
    if (el) tabRootsRef.current.set(id, el);
    else tabRootsRef.current.delete(id);
  }, []);

  // useCallback (reads only refs, so empty deps): the per-pane bundles
  // close over this, and the memoized TerminalTabPane below takes it as a
  // prop — both need it to be referentially stable.
  const smartAddTargetInTab = useCallback((tabId: TabId) => {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (!tab) return null;
    const el = tabRootsRef.current.get(tabId);
    const rect = el?.getBoundingClientRect();
    // Sensible fallback for the rare case where the ref hasn't attached yet
    // (immediately after mount); default to a 16:9 box so direction picking
    // still leans toward horizontal splits on wide workspaces.
    const W = rect && rect.width > 0 ? rect.width : 1600;
    const H = rect && rect.height > 0 ? rect.height : 900;
    return smartAddTarget(tab.root, W, H);
  }, []);

  const smartAddInTab = useCallback((
    tabId: TabId,
    autorun?: string,
    agentSession?: TerminalAgentSession | null,
    cwd?: string,
  ): void => {
    const target = smartAddTargetInTab(tabId);
    if (!target) return;
    splitRef.current(tabId, target.paneId, target.direction, autorun, agentSession, cwd);
  }, [smartAddTargetInTab]);

  const handlesRef = useRef<Map<string, TerminalPaneHandle | null>>(new Map());
  const lastScrollbackSnapshotRef = useRef<Map<string, number>>(new Map());
  const snapshotScrollback = useCallback((tabId: TabId, paneId: string) => {
    const buffer = handlesRef.current.get(paneId)?.getBuffer(500);
    if (buffer && buffer.trim().length > 0) {
      scrollbackRef.current(tabId, paneId, buffer);
    }
  }, []);

  const bundles = useRef(new Map<string, Bundle>());
  // useCallback so the memoized TerminalTabPane gets a stable `getBundle`
  // prop. The bundles themselves are already cached per `tabId:paneId` and
  // route through latest-callback refs, so they never need to change.
  const getBundle = useCallback(
    (tabId: TabId, paneId: string): Bundle => {
      const key = `${tabId}:${paneId}`;
      let b = bundles.current.get(key);
      if (!b) {
        b = {
          onDetectedUrl: (url: string, meta?: { replayed?: boolean }) =>
            detectedRef.current(tabId, paneId, url, meta),
          onSparkOpen: (input: SparkOpenInput) => sparkOpenRef.current(input),
          onExit: (info) => exitRef.current(tabId, paneId, info),
          onActivate: () => activateRef.current(tabId, paneId),
          onSplitRight: () => splitRef.current(tabId, paneId, "horizontal"),
          onSplitDown: () => splitRef.current(tabId, paneId, "vertical"),
          onSmartAdd: (autorun, agentSession, cwd) => smartAddInTab(tabId, autorun, agentSession, cwd),
          onClose: () => closeRef.current(tabId, paneId),
          onToggleZoom: () => zoomToggleRef.current(tabId, paneId),
          onCwd: (cwd: string) => cwdRef.current(tabId, paneId, cwd),
          onActivity: () => {
            activityRef.current(tabId, paneId);
            const now = Date.now();
            const last = lastScrollbackSnapshotRef.current.get(paneId) ?? 0;
            if (workspaceVisibleRef.current && now - last >= 10_000) {
              lastScrollbackSnapshotRef.current.set(paneId, now);
              snapshotScrollback(tabId, paneId);
            }
          },
          onUserInput: () => userInputRef.current(tabId, paneId),
          onAgentState: (state) => agentStateRef.current(tabId, paneId, state),
          onRuntimeState: (state) => runtimeStateRef.current(tabId, paneId, state),
          onResumeUnavailable: () => resumeUnavailableRef.current(tabId, paneId),
          onResumeFallback: (session) => resumeFallbackRef.current(tabId, paneId, session),
          onBootResumeConsumed: () => bootResumeConsumedRef.current(tabId, paneId),
          onWoke: () => wokeRef.current?.(tabId, paneId),
          onAsleep: (hibernation) => asleepRef.current?.(tabId, paneId, hibernation),
          onSleepAnswer: (hibernation) => asleepRef.current?.(tabId, paneId, hibernation, true),
          onSessionAdopt: (session) => sessionAdoptRef.current?.(paneId, session),
          onKeepAwake: (keepAwake) => keepAwakeRef.current?.(tabId, paneId, keepAwake),
          onResumeRequest: () => resumeRequestRef.current?.(tabId, paneId, false),
          onResumeKeepRunning: () => resumeRequestRef.current?.(tabId, paneId, true),
          onWakeFailed: (message) => wakeFailedRef.current?.(tabId, paneId, message),
          onTouched: () => {
            const now = Date.now();
            const last = lastTouchReportRef.current.get(paneId) ?? 0;
            if (now - last < TOUCH_REPORT_MS) return;
            lastTouchReportRef.current.set(paneId, now);
            window.spark.agentHibernation?.touched?.([paneId]);
          },
        };
        bundles.current.set(key, b);
      }
      return b;
    },
    [smartAddInTab, smartAddTargetInTab, snapshotScrollback],
  );

  // Garbage-collect bundles for panes that no longer exist anywhere.
  useEffect(() => {
    const live = new Set<string>();
    for (const t of terminals) {
      forEachLeaf(t.root, (l) => live.add(`${t.id}:${l.paneId}`));
    }
    for (const key of bundles.current.keys()) {
      if (!live.has(key)) bundles.current.delete(key);
    }
  }, [terminals]);

  // useCallback so the per-pane `ref` callback identity is stable across
  // renders (and so the memoized TerminalTabPane gets a stable prop).
  const setHandle = useCallback((paneId: string, h: TerminalPaneHandle | null) => {
    if (h) handlesRef.current.set(paneId, h);
    else handlesRef.current.delete(paneId);
  }, []);

  useEffect(() => {
    // Collect every pane's final buffer and persist them in ONE synchronous
    // write. The previous version called snapshotScrollback per pane, which
    // routed through setLeafScrollback's state updater — and React runs only
    // the first queued updater synchronously during teardown, so all but one
    // pane's final scrollback was lost on quit. flushScrollbackNow folds the
    // whole batch into the tab tree and writes localStorage once, outside any
    // updater.
    const flushAllScrollback = () => {
      const entries: Array<{ tabId: TabId; paneId: string; text: string }> = [];
      for (const t of tabsRef.current) {
        forEachLeaf(t.root, (leaf) => {
          const buffer = handlesRef.current.get(leaf.paneId)?.getBuffer(500);
          if (buffer && buffer.trim().length > 0) {
            entries.push({ tabId: t.id, paneId: leaf.paneId, text: buffer });
          }
        });
      }
      flushScrollbackRef.current(entries);
    };
    window.addEventListener("pagehide", flushAllScrollback);
    window.addEventListener("beforeunload", flushAllScrollback);
    // System-suspend checkpoint (main's powerMonitor 'suspend'): flush the same
    // batch so a process torn down DURING sleep — before any pagehide fires —
    // still persisted every pane's latest scrollback and its live agentSession
    // pointers. Reuses the identical builder so the two paths can't drift.
    const offCheckpoint = window.spark.app.onCheckpoint?.(flushAllScrollback);
    // Quit-start (main's app:before-quit, BEFORE it kills the PTYs): persist now,
    // while every running agent's pointer is still active:true (the pty:exit
    // deactivation is suppressed during teardown). Deterministic persist of the
    // resume-critical state at quit-start instead of racing the final pagehide.
    const offBeforeQuit = window.spark.app.onBeforeQuit?.(flushAllScrollback);
    return () => {
      flushAllScrollback();
      window.removeEventListener("pagehide", flushAllScrollback);
      window.removeEventListener("beforeunload", flushAllScrollback);
      offCheckpoint?.();
      offBeforeQuit?.();
    };
  }, []);

  // Stable split-ratio callback (routes through the latest-callback ref) so
  // TerminalTabPane can be memoized — it builds its own per-handle closures
  // from this without TerminalStack handing down a fresh function each
  // render. Reading container geometry stays the child's job.
  const onPaneRatioChange = useCallback(
    (tabId: TabId, path: PanePath, ratio: number) => {
      ratioRef.current(tabId, path, ratio);
    },
    [],
  );

  const onPaneDrop = useCallback(
    (
      payload: TerminalPaneDragPayload,
      targetTabId: TabId,
      target: {
        paneId: string;
        direction: TerminalSplit["direction"];
        position: "before" | "after";
        mode: "split" | "line";
      },
    ) => {
      moveRef.current(payload, targetTabId, target);
    },
    [],
  );


  // Stable container lookup for ResizeHandle drags — reads the live tab root
  // out of the ref map at drag time so a mid-drag re-render can't stale it.
  const getTabRoot = useCallback(
    (tabId: TabId): HTMLDivElement | null => tabRootsRef.current.get(tabId) ?? null,
    [],
  );

  useEffect(() => {
    // Only the visible workspace's stack owns the global drag listeners.
    // Hidden (kept-alive) workspace stacks skip them so a single pane drag
    // isn't processed once per mounted stack.
    if (!workspaceVisible) return;
    const updatePosition = (event: DragEvent) => {
      if (!peekTerminalPaneDrag()) return;
      updateTerminalDragPositionFromPoint(event);
    };
    const finishTerminalDrag = () => {
      if (!peekTerminalPaneDrag()) return;
      window.setTimeout(() => endTerminalPaneDrag(), 0);
    };

    window.addEventListener("drag", updatePosition);
    window.addEventListener("dragover", updatePosition);
    window.addEventListener("drop", finishTerminalDrag);
    window.addEventListener("dragend", finishTerminalDrag);
    return () => {
      window.removeEventListener("drag", updatePosition);
      window.removeEventListener("dragover", updatePosition);
      window.removeEventListener("drop", finishTerminalDrag);
      window.removeEventListener("dragend", finishTerminalDrag);
    };
  }, [workspaceVisible]);

  if (terminals.length === 0) return null;
  if (!shell) {
    return (
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "var(--terminal-pane-pad)",
          background: "var(--panel)",
        }}
      >
        {/* Idle pane reads as a deliberate rounded card (matching a live pane's
            10px radius + hairline well) rather than a blank void, with the
            calm .spark-empty hint centered inside. */}
        <div
          className="spark-fade-in"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "100%",
            height: "100%",
            background: "var(--bg)",
            borderRadius: "var(--terminal-pane-radius)",
            boxShadow: "var(--lift-hi), 0 0 0 1px var(--rule-soft)",
          }}
        >
          <div className="spark-empty">
            <span className="spark-eyebrow">No shell</span>
            <span className="spark-empty__body">
              No shell detected on this system.
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    // pointer-events:none on the outer so this stack's empty space doesn't
    // absorb clicks meant for whichever stack is paint-order below it. The
    // active inner wrapper re-enables pointer-events:auto for its own panes.
    <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      {terminals.map((t) => (
        // Each tab is its own memoized child: when one tab's pane tree
        // mutates (split / close / ratio drag) only that TerminalTabPane
        // re-renders, leaving sibling tabs — and crucially their layoutPanes
        // tree-walks — untouched. All callback/ref props handed in here are
        // referentially stable, which is what makes the React.memo bite.
        <TerminalTabPane
          key={t.id}
          workspaceId={workspaceId}
          tab={t}
          visible={t.id === activeId}
          shell={shell}
          scrollbackLineLimit={scrollbackLineLimit}
          getBundle={getBundle}
          setTabRoot={setTabRoot}
          setHandle={setHandle}
          getTabRoot={getTabRoot}
          onRatioChange={onPaneRatioChange}
          onPaneDrop={onPaneDrop}
          onDockTabDrop={handleDockTabDrop}
          onUndockTab={handleUndockTab}
          onCloseDockedTab={handleCloseDockedTab}
          onChatForked={onChatForked}
          onBackToRuns={onBackToRuns}
        />
      ))}
    </div>
  );
}

export default React.memo(TerminalStack);

// The least width of a subagent's panel, and of what stays beside it.
const PANE_BESIDE_PANEL = 340;
const PANEL_WIDTH_KEY = "codara.subagentPanel.width";
const savedPanelWidth = (): number => {
  try { return Number(localStorage.getItem(PANEL_WIDTH_KEY)) || 460; } catch { return 460; }
};

interface TerminalTabPaneProps {
  workspaceId?: string;
  onChatForked: Props["onChatForked"];
  tab: TerminalTab;
  visible: boolean;
  shell: ShellInfo;
  scrollbackLineLimit: number;
  getBundle: (tabId: TabId, paneId: string) => Bundle;
  setTabRoot: (id: TabId, el: HTMLDivElement | null) => void;
  setHandle: (paneId: string, h: TerminalPaneHandle | null) => void;
  getTabRoot: (tabId: TabId) => HTMLDivElement | null;
  onRatioChange: (tabId: TabId, path: PanePath, ratio: number) => void;
  onDockTabDrop: (
    tabId: TabId,
    hostTabId: TabId,
    target: {
      paneId: string;
      direction: TerminalSplit["direction"];
      position: "before" | "after";
      mode: "split" | "line";
    },
  ) => void;
  onUndockTab: (dockedTabId: TabId) => void;
  onCloseDockedTab: (dockedTabId: TabId) => void;
  onPaneDrop: (
    payload: TerminalPaneDragPayload,
    targetTabId: TabId,
    target: {
      paneId: string;
      direction: TerminalSplit["direction"];
      position: "before" | "after";
      mode: "split" | "line";
    },
  ) => void;
  onBackToRuns: () => void;
}

// One terminal tab's flattened pane area. Extracted from TerminalStack and
// wrapped in React.memo so a change to tab A's pane tree doesn't re-render
// tabs B/C/D (and doesn't re-run their layoutPanes walks). Every prop is
// referentially stable except `tab` and `visible`, so the memo only lets a
// render through when this specific tab actually changed.
const TerminalTabPane = React.memo(function TerminalTabPane({
  workspaceId,
  onChatForked,
  tab,
  visible,
  shell,
  scrollbackLineLimit,
  getBundle,
  setTabRoot,
  setHandle,
  getTabRoot,
  onRatioChange,
  onPaneDrop,
  onDockTabDrop,
  onUndockTab,
  onCloseDockedTab,
  onBackToRuns,
}: TerminalTabPaneProps) {
  const tabRootRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  const [dropIntent, setDropIntent] = useState<DropIntent | null>(null);
  const dropIntentRef = useRef<DropIntent | null>(null);
  const [dragState, setDragState] = useState<TerminalPaneDragState | null>(() =>
    peekTerminalPaneDragState(),
  );
  const drag = dragState?.payload ?? null;
  // A tab pill being dragged in from the strip. Tracked separately from the
  // pane drag because the two gestures come from different input models (see
  // terminalDrag.ts), but they share this tab's hit-testing and reflow preview.
  const [tabDragState, setTabDragState] = useState<TabDockDragState | null>(() =>
    peekTabDockDragState(),
  );
  const tabDrag = tabDragState?.payload ?? null;
  const ghostPos = dragState ? dragGhostPosition(dragState) : null;
  const paneOverlays = useSyncExternalStore(subscribePaneOverlays, paneOverlaysSnapshot);
  useSyncExternalStore(subscribeEngineChatPanes, engineChatPanesVersion);
  // The overlays as of the last commit. Read during render so a host revealed
  // by its overlay closing can tell that apart from a tab or workspace reveal;
  // written in a layout effect, which React runs after every child's reveal
  // effect of the same commit.
  const committedOverlaysRef = useRef(paneOverlays);
  useLayoutEffect(() => {
    committedOverlaysRef.current = paneOverlays;
  });
  useSyncExternalStore(subscribeSubagentPanels, subagentPanelsVersion);
  const workerTerminal = tab.scope?.kind === "workers";
  // Worker terminals open in observation mode. Keep this renderer-local: it
  // is a safety latch for the current view, not durable run state, so every
  // fresh app/tab mount returns to protected input automatically.
  const [workerInputProtected, setWorkerInputProtected] = useState(true);
  const workerWasVisibleRef = useRef(false);
  // Where the guard controls dock: the inner tab strip's right-aligned slot,
  // so they sit in the strip's empty space instead of covering the top-right
  // pane's title. Null (strip not rendered) falls back to floating in-tab.
  const [guardSlot, setGuardSlot] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!workerTerminal || !visible) return;
    setGuardSlot(document.querySelector<HTMLElement>("[data-cora-guard-slot]"));
  }, [workerTerminal, visible]);

  useLayoutEffect(() => {
    if (!workerTerminal) return;
    // Treat each navigation into the worker terminal as a fresh observation
    // visit. An explicit unlock lasts for the current visit only; returning
    // from Runs (or any other tab) restores the safe default.
    if (visible && !workerWasVisibleRef.current) setWorkerInputProtected(true);
    workerWasVisibleRef.current = visible;
  }, [visible, workerTerminal]);

  useEffect(() => subscribeTerminalPaneDrag(setDragState), []);
  useEffect(() => subscribeTabDockDrag(setTabDragState), []);

  const setOwnTabRoot = useCallback(
    (el: HTMLDivElement | null) => {
      tabRootRef.current = el;
      setTabRoot(tab.id, el);
    },
    [setTabRoot, tab.id],
  );

  // The rendered base omits the dragged pane, but hit-testing uses the
  // original geometry so a same-tab drag still targets the row/cell the user
  // is pointing at instead of a sibling that expanded into the empty space.
  const layoutRoot = useMemo((): PaneNode | null => {
    if (!drag || drag.tabId !== tab.id) return tab.root;
    return removeLeaf(tab.root, drag.paneId);
  }, [tab.root, tab.id, drag]);

  const baseLayout = useMemo(() => layoutTree(tab.root), [tab.root]);

  const updateDropIntentAtPoint = useCallback(
    (
      pointLike: { clientX: number; clientY: number },
      options?: { inboundTab?: boolean },
    ): DropIntent | null => {
      const root = tabRootRef.current;
      // Either gesture can be live. An inbound tab has no leaf of its own in
      // this tree, so it hit-tests under a sentinel id that matches nothing —
      // which also means the self-drop suppression simply never fires for it.
      const dragPayload: TerminalPaneDragPayload | null =
        peekTerminalPaneDrag() ??
        (peekTabDockDrag() || options?.inboundTab
          ? { tabId: "", paneId: TAB_DOCK_PREVIEW_PANE_ID }
          : null);
      const point = terminalDragPointFromClient(pointLike);
      if (!root || !dragPayload || !point) {
        dropIntentRef.current = null;
        setDropIntent(null);
        return null;
      }
      const next = dropIntentFromBaseLayout(
        root.getBoundingClientRect(),
        baseLayout.leaves,
        point,
        dragPayload,
        tab.id,
      );
      if (!next) {
        dropIntentRef.current = null;
        setDropIntent(null);
        return null;
      }
      dropIntentRef.current = next;
      setDropIntent((current) => {
        if (sameDropIntent(current, next)) return current;
        return next;
      });
      return next;
    },
    [baseLayout.leaves, tab.id],
  );

  useEffect(() => {
    if (!dragState || !visible) return;
    updateDropIntentAtPoint(dragState);
  }, [dragState, visible, updateDropIntentAtPoint]);

  useEffect(() => {
    if (!dragState || !visible) return;

    const onPointerMove = (event: PointerEvent) => {
      updateTerminalDragPositionFromPoint(event);
      updateDropIntentAtPoint(event);
    };
    const finish = (event: PointerEvent) => {
      updateTerminalDragPositionFromPoint(event);
      const intent = updateDropIntentAtPoint(event);
      const payload = peekTerminalPaneDrag();
      if (event.type === "pointerup" && payload && intent) {
        onPaneDrop(payload, tab.id, intent);
      }
      setDropIntent(null);
      endTerminalPaneDrag();
    };

    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", finish, true);
    return () => {
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", finish, true);
    };
  }, [dragState, visible, updateDropIntentAtPoint, onPaneDrop, tab.id]);

  useEffect(() => {
    if (!dragState) {
      dropIntentRef.current = null;
      setDropIntent(null);
    }
  }, [dragState]);

  useEffect(() => {
    dropIntentRef.current = dropIntent;
  }, [dropIntent]);

  // Full post-drop tree when hovering a drop target — drives live reflow + slot.
  const dropPreviewRoot = useMemo(() => {
    if ((!drag && !tabDrag) || !dropIntent) return null;
    const moving: TerminalLeaf = tabDrag
      ? dockLeaf(TAB_DOCK_PREVIEW_PANE_ID, tabDrag.tabId, tabDrag.tabKind)
      : (findLeaf(tab.root, drag!.paneId) ??
        ({ kind: "leaf", paneId: drag!.paneId } satisfies TerminalLeaf));
    const base = drag && drag.tabId === tab.id ? layoutRoot : tab.root;
    if (!base) return null;
    const next = insertLeafAtLeaf(
      base,
      dropIntent.paneId,
      dropIntent.direction,
      moving,
      dropIntent.position,
      { rebalanceLine: dropIntent.mode === "line" },
    );
    return next === base ? null : next;
  }, [drag, tabDrag, dropIntent, tab.root, tab.id, layoutRoot]);

  const displayRoot = dropPreviewRoot ?? layoutRoot;

  const { flowLeaves, flowHandles, dropSlotRect } = useMemo(() => {
    const ls: LeafBox[] = [];
    const hs: HandleBox[] = [];
    if (!displayRoot) {
      return { flowLeaves: ls, flowHandles: hs, dropSlotRect: null };
    }
    layoutPanes(displayRoot, [], FULL_RECT, ls, hs);
    const movingPaneId = tabDrag ? TAB_DOCK_PREVIEW_PANE_ID : drag?.paneId;
    const slot =
      movingPaneId && dropPreviewRoot
        ? (ls.find((box) => box.leaf.paneId === movingPaneId)?.rect ?? null)
        : null;
    return { flowLeaves: ls, flowHandles: hs, dropSlotRect: slot };
  }, [displayRoot, drag, tabDrag, dropPreviewRoot]);

  const resizeIntersections = useMemo(
    () => buildResizeIntersections(flowHandles),
    [flowHandles],
  );

  // Tracks whether the last publish had any cells, so a tab that never docks
  // anything skips the publish call entirely.
  const hadDockCells = useRef(false);

  const hideDraggedPane = !!drag && (drag.tabId === tab.id || !!dropPreviewRoot);
  const layoutAnimating =
    (!!drag && (drag.tabId === tab.id || !!dropPreviewRoot)) || (!!tabDrag && !!dropPreviewRoot);

  // Zoom is honored only when the named pane actually exists in this tab's
  // current tree. If the zoomed leaf was closed (which clears the id) we
  // fall back to the normal split layout automatically.
  const zoomedPaneId: string | null =
    tab.zoomedPaneId &&
    flowLeaves.some((box) => box.leaf.paneId === tab.zoomedPaneId)
      ? tab.zoomedPaneId
      : null;

  // paneId → current flow rect for this render. Built from `flowLeaves`
  // (which derives from displayRoot, i.e. layoutRoot or the live drop
  // preview), so a pane that's mid-reflow under a drag reads its animated
  // target rect here. A pane absent from the flow (the dragged-and-hidden
  // leaf, removed from layoutRoot so its siblings expand) has no entry and is
  // parked off-screen below instead.
  const flowRectById = useMemo(() => {
    const map = new Map<string, FracRect>();
    for (const box of flowLeaves) map.set(box.leaf.paneId, box.rect);
    return map;
  }, [flowLeaves]);

  // Stable render list: EVERY leaf in tab.root, in tree order, on every
  // render — including the one being dragged. This is what keeps a dragged
  // pane mounted in place: it never leaves the React tree (no re-parent into a
  // separate off-screen mount), so its <TerminalPane> instance — and the live
  // colored / alt-screen xterm behind it — survives the whole drag instead of
  // being disposed, lossily snapshotted, and replayed as monochrome stale
  // text. Active-pane stacking is handled by z-index below, so a fixed
  // tree-order keeps every pane's React key/position stable across the drag.
  const renderLeaves = baseLayout.leaves;

  // Hand every docked cell's rect to the Stack that owns its content. This
  // runs on every render (no dep array): TerminalTabPane is memoized per tab,
  // so it only re-renders when THIS tab's layout, drag or visibility actually
  // changed — exactly the moments a docked rect can move. The publish itself
  // writes CSS strings straight to the registered elements, so a ratio drag
  // costs style writes rather than renders in the other stacks.
  useLayoutEffect(() => {
    const cells = renderLeaves.filter((box) => isDockLeaf(box.leaf));
    if (cells.length === 0 && !hadDockCells.current) return;
    hadDockCells.current = cells.length > 0;
    publishDockPlacements(
      tab.id,
      cells.map(({ leaf }) => {
        const parked = hideDraggedPane && !!drag && drag.tabId === tab.id && drag.paneId === leaf.paneId;
        const isZoomed = zoomedPaneId === leaf.paneId;
        const rect = isZoomed ? FULL_RECT : (flowRectById.get(leaf.paneId) ?? null);
        return {
          tabId: (leaf.content as { type: "tab"; tabId: TabId }).tabId,
          hostTabId: tab.id,
          leafId: leaf.paneId,
          rect: parked ? null : rect,
          shown: visible && !parked && !!rect && (zoomedPaneId === null || isZoomed),
        };
      }),
    );
  });

  useEffect(
    () => () => {
      clearDockPlacementsForHost(tab.id);
    },
    [tab.id],
  );

  // Size the off-screen park slot for the dragged pane to its LAST rendered
  // pixel box, not a hard-coded 480x320. A mismatched box forces the live PTY
  // to refit to a tiny ~60x16 grid on drag-start and back on drop — two
  // SIGWINCHes that visibly garble a running TUI. Matching the real size keeps
  // both refits a no-op (identical cols/rows). Derived from the dragged leaf's
  // fractional rect in the full tab layout × the live container's content box,
  // minus the same pane gap paneFrameStyle applies.
  const draggedPaneSize: { width: number; height: number } | null = (() => {
    if (!drag || drag.tabId !== tab.id) return null;
    const container = tabRootRef.current;
    if (!container) return null;
    const box = baseLayout.leaves.find((b) => b.leaf.paneId === drag.paneId);
    if (!box) return null;
    const gap = 3; // mirrors PANE_GAP fallback (--terminal-pane-gap)
    const width = box.rect.width * container.clientWidth - 2 * gap;
    const height = box.rect.height * container.clientHeight - 2 * gap;
    if (!(width > 0) || !(height > 0)) return null;
    return { width, height };
  })();

  const panelPane = renderLeaves.find(({ leaf }) => subagentPanel(leaf.paneId))?.leaf.paneId;
  const panel = panelPane ? subagentPanel(panelPane) : undefined;
  const [panelWidth, setPanelWidth] = useState(savedPanelWidth);
  const [tabWidth, setTabWidth] = useState(0);
  useLayoutEffect(() => {
    const stack = panel && tabRootRef.current?.parentElement;
    if (!stack) return;
    const observer = new ResizeObserver(() => setTabWidth(stack.clientWidth));
    setTabWidth(stack.clientWidth);
    observer.observe(stack);
    return () => observer.disconnect();
  }, [!panel]);
  const panelCovers = tabWidth < 2 * PANE_BESIDE_PANEL;
  const panelMax = Math.max(PANE_BESIDE_PANEL, tabWidth - PANE_BESIDE_PANEL);
  const panelSize = Math.min(panelMax, Math.max(PANE_BESIDE_PANEL, panelWidth));
  // Docked content is placed by other stacks, which know nothing of the panel: it lies over them.
  const besidePanel = panel && !panelCovers && !renderLeaves.some(({ leaf }) => isDockLeaf(leaf));
  const tabInset = { top: 0, left: 0, bottom: 0, right: besidePanel ? panelSize : 0 };

  return (
    <>
    <div
      ref={setOwnTabRoot}
      aria-hidden={!visible}
      className="spark-terminal-tab"
      onDragOver={(event) => {
        if (acceptsTabDock(event)) {
          // Accept on the MIME alone. The module-level channel only enriches
          // the live preview; requiring it here would make the grid refuse a
          // drop whose dragstart this renderer never observed.
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          updateTabDockDragPosition({ clientX: event.clientX, clientY: event.clientY });
          updateDropIntentAtPoint(event, { inboundTab: true });
          return;
        }
        if (!acceptsTerminalPane(event)) return;
        event.preventDefault();
        updateTerminalDragPositionFromPoint(event);
      }}
      onDrop={(event) => {
        const payload = parseTabDockDrag(event.dataTransfer);
        if (!payload) return;
        event.preventDefault();
        event.stopPropagation();
        const intent = updateDropIntentAtPoint(event, { inboundTab: true });
        setDropIntent(null);
        endTabDockDrag();
        if (intent) onDockTabDrop(payload.tabId, tab.id, intent);
      }}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        setDropIntent(null);
      }}
      style={{
        position: "absolute",
        ...tabInset,
        zIndex: visible ? 2 : 1,
        visibility: visible ? "visible" : "hidden",
        pointerEvents: visible ? "auto" : "none",
        boxSizing: "border-box",
        padding: "var(--terminal-pane-pad)",
        background: "var(--panel)",
      }}
    >
      {renderLeaves.map(({ leaf }) => {
        const bundle = getBundle(tab.id, leaf.paneId);
        const isActive = tab.activePaneId === leaf.paneId;
        const overlay = paneOverlays.get(leaf.paneId) ?? null;
        const overlayJustClosed = !overlay && committedOverlaysRef.current.has(leaf.paneId);
        const overlayFocusGate = () =>
          overlayMayTakeFocus(
            isActive,
            tabRootRef.current?.querySelector(`[data-terminal-pane-id="${CSS.escape(leaf.paneId)}"]`) ?? null,
          );
        const workerChip = visibleWorkerChip(leaf.worker);
        const remote = isRemotePath(leaf.cwd);
        // A restored sleeper has no live worker until Resume launches its CLI.
        const sleepingRuntime = !workerTerminal && !remote ? leaf.hibernation?.runtime : undefined;
        const runtime = sleepingRuntime ?? (!workerTerminal && workerChip?.source === "manual" ? workerChip.runtime : undefined);
        const engineChat = showsEngineChat(leaf);
        const engineView = engineChatPanes()?.view(leaf.paneId);
        const switching = Boolean(engineView?.switching || leaf.engineChat?.handoff);
        const agentRuntime = !engineChat && !overlay ? runtime : undefined;
        const sessionId = leaf.agentSession?.runtime === runtime ? leaf.agentSession?.sessionId || null : null;
        const isZoomed = zoomedPaneId === leaf.paneId;
        const isHiddenByZoom = zoomedPaneId !== null && !isZoomed;
        // Labelled once this tab is a real split: see the paddingTop note on
        // the pane below. Worker panes carry WorkerPaneHeader instead.
        const labelled = renderLeaves.length > 1 && !agentRuntime && !engineChat && !workerTerminal && !leaf.worker;
        // Dock cell: the content itself is mounted by its own Stack and merely
        // positioned at this rect (dockGeometry), so all the grid renders here
        // is the card well behind it. Deliberately carries neither
        // data-terminal-pane-id nor .spark-terminal-pane — pane counts in the
        // shortcut handlers and the e2e suite must keep meaning "terminals".
        if (isDockLeaf(leaf)) {
          const dockRect = isZoomed ? FULL_RECT : (flowRectById.get(leaf.paneId) ?? FULL_RECT);
          return (
            <div
              key={leaf.paneId}
              data-dock-cell-id={leaf.paneId}
              data-dock-tab-id={leaf.content.tabId}
              className="spark-dock-cell"
              onMouseDown={bundle.onActivate}
              onFocusCapture={bundle.onActivate}
              style={{
                position: "absolute",
                ...paneFrameStyle(dockRect),
                display: isHiddenByZoom ? "none" : undefined,
                background: "var(--bg)",
                borderRadius: "var(--terminal-pane-radius)",
                boxShadow: "var(--lift-hi), 0 0 0 1px var(--rule-soft)",
                zIndex: isActive ? 5 : 1,
                transition:
                  layoutAnimating && !reducedMotion
                    ? "left var(--motion) var(--ease-out), top var(--motion) var(--ease-out), width var(--motion) var(--ease-out), height var(--motion) var(--ease-out)"
                    : undefined,
              }}
            />
          );
        }
        // This leaf is the one being dragged within THIS tab and the layout is
        // currently hiding it (siblings reflowed into its slot, or a drop
        // preview is showing). Instead of unmounting it into a separate
        // off-screen host — which would dispose + recreate its xterm and
        // reprint stale monochrome text — we keep it mounted right here and
        // just park its wrapper off-screen at its last on-screen pixel size.
        // The live colored / alt-screen buffer is untouched; a dashed
        // PaneDropSlot below marks where it will land.
        const isParkedDragged =
          hideDraggedPane &&
          !!drag &&
          drag.tabId === tab.id &&
          drag.paneId === leaf.paneId;
        const flowRect = flowRectById.get(leaf.paneId);
        // A non-dragged pane with no flow rect can't happen (every tab.root
        // leaf is in displayRoot unless it's the removed drag source); guard
        // anyway so a transient mismatch parks rather than throws.
        const placeOffScreen = isParkedDragged || (!flowRect && !isZoomed);
        const keepAwake = leaf.agentSession?.sessionId || workerChip || engineChat
          ? { pinned: leaf.keepAwake === true, onToggle: () => bundle.onKeepAwake(leaf.keepAwake !== true) }
          : null;
        const paneControls = placeOffScreen || workerTerminal ? null : engineChat ? (
          <ChatPaneMenu
            source={{ tabId: tab.id, paneId: leaf.paneId }}
            paneCwd={leaf.cwd}
            visible={visible && !isHiddenByZoom}
            onSmartAdd={bundle.onSmartAdd}
            onSplitRight={bundle.onSplitRight}
            onSplitDown={bundle.onSplitDown}
            zoom={renderLeaves.length > 1 ? { on: isZoomed, toggle: bundle.onToggleZoom } : null}
            keepAwake={keepAwake}
            worker={leaf.hibernation ? null : workerChip}
            onClose={bundle.onClose}
          />
        ) : (
          <PaneToolbar
            dragPayload={{ tabId: tab.id, paneId: leaf.paneId }}
            viewSwitch={agentRuntime ? {
              busy: switching,
              agents: !leaf.hibernation && !remote && visible && !isHiddenByZoom && (sessionId || agentRuntime === "antigravity" || agentRuntime === "grok")
                ? { paneId: leaf.paneId, sessionId, runtime: agentRuntime } : null,
              worker: leaf.hibernation ? null : workerChip,
              toggle: switching || mayOpenInChat(leaf) ? () => {
                bundle.onActivate();
                void engineChatPanes()?.toChat(leaf.paneId);
              } : null,
            } : null}
            onSmartAdd={bundle.onSmartAdd}
            paneCwd={leaf.cwd}
            onSplitRight={bundle.onSplitRight}
            onSplitDown={bundle.onSplitDown}
            onCopyContext={() => void copyTerminalContext(leaf.paneId)}
            onClose={bundle.onClose}
            onToggleZoom={bundle.onToggleZoom}
            isZoomed={isZoomed}
            visible={visible && !isHiddenByZoom}
            keepAwake={keepAwake}
            sleepNow={sleepNowFor(leaf, bundle)}
          />
        );
        // On its way to Chat it is not asleep any more.
        const sleepMark = !workerTerminal && !leaf.engineChat ? leaf.hibernation : null;
        const sleepCard = !overlay && sleepMark ? (
          <React.Suspense fallback={null}>
            <SleepingPaneCard
              hibernation={sleepMark}
              onResume={bundle.onResumeRequest}
              onResumeKeepRunning={bundle.onResumeKeepRunning}
            />
          </React.Suspense>
        ) : null;
        // Zoomed pane occupies the full tab area; everything else stays
        // mounted but is hidden so its xterm/PTY survives the toggle.
        const renderRect = isZoomed ? FULL_RECT : (flowRect ?? FULL_RECT);
        const offScreenStyle: React.CSSProperties = {
          left: -10000,
          top: 0,
          width: draggedPaneSize ? Math.round(draggedPaneSize.width) : 480,
          height: draggedPaneSize ? Math.round(draggedPaneSize.height) : 320,
        };
        return (
          <div
            key={leaf.paneId}
            data-terminal-pane-id={leaf.paneId}
            aria-hidden={placeOffScreen ? true : undefined}
            onMouseDown={bundle.onActivate}
            onPointerDownCapture={bundle.onTouched}
            onWheelCapture={bundle.onTouched}
            onKeyDownCapture={bundle.onTouched}
            onDragEnter={(event) => {
              if (!acceptsTerminalPane(event)) return;
              event.preventDefault();
              event.stopPropagation();
              updateTerminalDragPositionFromPoint(event);
              if (isSelfDrop(tab.id, leaf.paneId)) {
                event.dataTransfer.dropEffect = "none";
                setDropIntent((current) =>
                  current?.paneId === leaf.paneId ? null : current,
                );
                return;
              }
              setDropIntent(dropIntentFromEvent(event, leaf.paneId));
            }}
            onDragOver={(event) => {
              if (!acceptsTerminalPane(event)) return;
              event.preventDefault();
              event.stopPropagation();
              updateTerminalDragPositionFromPoint(event);
              if (isSelfDrop(tab.id, leaf.paneId)) {
                event.dataTransfer.dropEffect = "none";
                setDropIntent((current) =>
                  current?.paneId === leaf.paneId ? null : current,
                );
                return;
              }
              event.dataTransfer.dropEffect = "move";
              setDropIntent(dropIntentFromEvent(event, leaf.paneId));
            }}
            onDragLeave={(event) => {
              if (
                event.relatedTarget instanceof Node &&
                event.currentTarget.contains(event.relatedTarget)
              ) {
                return;
              }
              setDropIntent((current) =>
                current?.paneId === leaf.paneId ? null : current,
              );
            }}
            onDrop={(event) => {
              const payload = parseTerminalPaneDrag(event.dataTransfer);
              if (!payload) return;
              event.preventDefault();
              event.stopPropagation();
              setDropIntent(null);
              endTerminalPaneDrag();
              // Dropping a pane onto itself is a no-op — short-circuit so the
              // move handler doesn't try to remove + reinsert the same leaf.
              if (payload.tabId === tab.id && payload.paneId === leaf.paneId) {
                return;
              }
              const intent = dropIntentFromEvent(event, leaf.paneId);
              onPaneDrop(payload, tab.id, intent);
            }}
            className="spark-terminal-pane"
            style={{
              position: "absolute",
              // Title band, on the same terms as a docked cell's. A grid whose
              // other cells announce themselves ("Chat", "Automations") while the
              // shells stay anonymous reads as half-finished, so once a tab holds
              // more than one cell every cell is labelled. A tab with a single
              // full-bleed terminal keeps the bare surface — there is nothing to
              // tell it apart FROM. Worker panes are excluded: their own header
              // already names the agent running in them.
              paddingTop: labelled ? DOCK_CHROME_H : undefined,
              // Worker panes stack a header row above the terminal; the
              // header is flex-static and TerminalPane (flex:1, minHeight:0)
              // absorbs the rest, so xterm reflows normally on resize. The
              // display value itself is set below (zoom hiding wins).
              flexDirection: workerTerminal ? "column" : undefined,
              // Parked dragged pane: pull the wrapper off-screen (kept mounted
              // so the live xterm survives) and suppress pointer/animation. A
              // normal pane positions to its flow rect.
              ...(placeOffScreen
                ? offScreenStyle
                : paneFrameStyle(renderRect)),
              overflow: placeOffScreen ? "hidden" : undefined,
              opacity: placeOffScreen
                ? 0
                : layoutAnimating && drag?.paneId !== leaf.paneId
                  ? 0.94
                  : 1,
              pointerEvents: placeOffScreen ? "none" : undefined,
              // display:none keeps the React subtree (and the xterm canvas /
              // PTY behind it) mounted while removing it from layout. When
              // the wrapper toggles back to "block"/"flex", the parent
              // ResizeObserver fires and xterm reflows to the new size.
              display: isHiddenByZoom ? "none" : workerTerminal ? "flex" : undefined,
              boxShadow: !placeOffScreen && renderLeaves.length > 1 && !isZoomed
                ? "0 0 0 1px var(--rule-soft)"
                : undefined,
              zIndex: isZoomed ? 6 : isActive ? 5 : 1,
              // Geometry tween while reflowing under a drag; suppressed under
              // prefers-reduced-motion so panes snap instead of sliding, and on
              // the parked pane itself so it doesn't slide off-screen visibly.
              transition:
                layoutAnimating && !reducedMotion && !placeOffScreen
                  ? "left var(--motion) var(--ease-out), top var(--motion) var(--ease-out), width var(--motion) var(--ease-out), height var(--motion) var(--ease-out), opacity var(--motion-fast) var(--ease-out)"
                  : undefined,
            }}
          >
            {!placeOffScreen && isActive && renderLeaves.length > 1 ? <PaneFocusRing /> : null}
            {!placeOffScreen && isZoomed ? <PaneZoomedRing /> : null}
            {labelled ? <PaneKindLabel label="Terminal" /> : null}
            {workerTerminal && leaf.worker ? (
              <WorkerPaneHeader
                worker={leaf.worker}
                // Only when the guard controls could not dock into the inner
                // tab strip do they float over the tab's top-right corner; the
                // pane rendered there then keeps its header meta clear of them.
                reserveControlsSpace={
                  guardSlot === null &&
                  renderRect.top < 0.001 &&
                  renderRect.left + renderRect.width > 0.999
                }
              />
            ) : null}
            <AnswerScope paneId={leaf.paneId} session={leaf.agentSession?.sessionId} runtime={leaf.agentSession?.runtime}>
            {!engineChat && <TerminalPane
              // A session coming back from Chat starts over in a clean view.
              key={engineView?.terminalMount ?? 0}
              ref={(h) => setHandle(leaf.paneId, h)}
              sessionId={leaf.paneId}
              workspaceId={workspaceId}
              // Pi worker panes attach to the main-owned display session and
              // must never be able to spawn a real shell of their own; every
              // other leaf keeps the workspace shell.
              shell={leaf.worker?.harness === "pi" ? PI_WORKER_DISPLAY_SHELL : shell}
              initialCwd={leaf.cwd}
              initialCommand={leaf.autorun}
              machineAttachment={leaf.machineAttachment}
              guestSession={leaf.guestSession}
              agentSession={leaf.agentSession}
              agentPermission={leaf.agentPermission}
              nativeCodexProfileId={
                leaf.agentSession?.nativeCodexProfileId ??
                leaf.worker?.nativeCodexProfileId
              }
              nativeClaudeProfileId={
                leaf.agentSession?.nativeClaudeProfileId ??
                leaf.worker?.nativeClaudeProfileId ??
                leaf.nativeClaudeProfileId
              }
              nativeGrokProfileId={
                leaf.agentSession?.nativeGrokProfileId ??
                leaf.worker?.nativeGrokProfileId
              }
              bootResume={leaf.bootResume === true}
              hibernation={leaf.hibernation ?? null}
              onWoke={bundle.onWoke}
              onAsleep={bundle.onAsleep}
              onResumeRequest={bundle.onResumeRequest}
              onWakeFailed={bundle.onWakeFailed}
              fromChat={leaf.engineChat?.handoff === "to-terminal" ? leaf.engineChat.settings ?? {} : null}
              onFromChatFailed={(message) => engineChatPanes()?.terminalFailed(leaf.paneId, message)}
              // Hidden under an overlay: it keeps its size and buffer but can
              // neither take the keyboard nor refit, and revealing it again
              // when the overlay's command exits hands the focus back, but
              // only to a user who was in the overlay.
              visible={visible && !placeOffScreen && !overlay}
              // A new split may finish mounting after the user has already
              // clicked back into its sibling. Only the selected pane may claim focus.
              mayAutoFocus={overlayJustClosed ? overlayFocusGate : isActive ? undefined : denyAutoFocus}
              // An opened workspace terminal is a live in-memory surface, even
              // while another tab or workspace is selected. Keep feeding its
              // xterm so returning reveals the existing buffer immediately.
              writeWhileHidden
              scrollbackLineLimit={scrollbackLineLimit}
              onDetectedLocalUrl={bundle.onDetectedUrl}
              onSparkOpen={bundle.onSparkOpen}
              onExit={bundle.onExit}
              onCwd={bundle.onCwd}
              onActivity={bundle.onActivity}
              onUserInput={bundle.onUserInput}
              onAgentState={bundle.onAgentState}
              onRuntimeState={bundle.onRuntimeState}
              onResumeUnavailable={bundle.onResumeUnavailable}
              onResumeFallback={bundle.onResumeFallback}
              onBootResumeConsumed={bundle.onBootResumeConsumed}
              inputBlocked={workerTerminal && workerInputProtected}
              externalSizeOwner={leaf.origin?.kind === "phone"}
              initialExternalCols={leaf.origin?.initialCols}
              initialExternalRows={leaf.origin?.initialRows}
            />}
            {leaf.engineChat || engineView?.switching ? (
              <React.Suspense fallback={null}>
                <EngineChatPane
                  leaf={leaf}
                  workspaceId={workspaceId ?? null}
                  visible={visible && !placeOffScreen && !isHiddenByZoom}
                  active={isActive}
                  paneControls={engineChat ? paneControls : null}
                  onForked={onChatForked}
                />
              </React.Suspense>
            ) : null}
            {overlay ? (
              <div
                data-pane-overlay-id={overlay.paneId}
                data-pane-overlay-host={leaf.paneId}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  top: labelled ? DOCK_CHROME_H : 0,
                  display: "flex",
                  background: "var(--bg)",
                  borderRadius: "inherit",
                  overflow: "hidden",
                }}
              >
                <TerminalPane
                  sessionId={overlay.paneId}
                  workspaceId={workspaceId}
                  shell={shell}
                  initialCwd={overlay.cwd ?? leaf.cwd}
                  initialCommand={overlayStartupCommand(overlay.command, shell.family)}
                  visible={visible && !placeOffScreen}
                  mayAutoFocus={overlayFocusGate}
                  writeWhileHidden
                  scrollbackLineLimit={scrollbackLineLimit}
                  onUserInput={bundle.onUserInput}
                />
              </div>
            ) : null}
            {!placeOffScreen && sleepMark ? (
              <SleepingPaneChip hibernation={sleepMark} waking={sleepMark.resumeRequested === true} />
            ) : !placeOffScreen && !workerTerminal && !agentRuntime && !engineChat && workerChip ? (
              <WorkerChip worker={workerChip} />
            ) : null}
            {!engineChat && paneControls}
            </AnswerScope>
            {!placeOffScreen && sleepCard}
          </div>
        );
      })}
      {workerTerminal && visible ? (
        <WorkerTerminalGuard
          slot={guardSlot}
          protectedInput={workerInputProtected}
          onToggleProtection={() => setWorkerInputProtected((current) => !current)}
          onBackToRuns={() => {
            // Lock before leaving so the still-mounted xterm can never remain
            // writable behind the Runs surface or on the next visit.
            setWorkerInputProtected(true);
            onBackToRuns();
          }}
        />
      ) : null}
      </div>
      {/* Chrome layer. Docked content is painted by its own Stack ABOVE this
          tab (it has to be — the tab paints an opaque panel background), so
          anything the user must still be able to grab has to sit above the
          content in turn: resize handles straddle cell edges by ~5px and would
          otherwise land under a docked webview. inset:0 like the tab itself, so
          every rect below keeps resolving percentages against an identical box
          (the tab's padding does not shrink that box — abspos children resolve
          against the padding box, which includes it). pointer-events:none
          except on the interactive children. */}
      <div
        className="spark-terminal-chrome"
        aria-hidden={!visible}
        style={{
          position: "absolute",
          ...tabInset,
          zIndex: DOCK_CHROME_Z,
          pointerEvents: "none",
          visibility: visible ? "visible" : "hidden",
        }}
      >
        {/* One drop surface for the whole tab rather than a handler per pane.
            It only exists while a tab pill is in flight, and it is what makes
            the drop work over a DOCKED cell at all: that area is covered by
            another Stack's content (a <webview> swallows drag events outright),
            so the grid has to own a layer above it. */}
        {tabDrag ? (
          <div
            data-dock-drop-shield
            style={{ position: "absolute", inset: 0, pointerEvents: "auto", background: "transparent" }}
            onDragOver={(event) => {
              if (!Array.from(event.dataTransfer.types).includes(TAB_DOCK_DRAG_MIME)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              updateTabDockDragPosition({ clientX: event.clientX, clientY: event.clientY });
              updateDropIntentAtPoint(event, { inboundTab: true });
            }}
            onDragLeave={(event) => {
              if (
                event.relatedTarget instanceof Node &&
                event.currentTarget.contains(event.relatedTarget)
              ) {
                return;
              }
              setDropIntent(null);
            }}
            onDrop={(event) => {
              const payload = parseTabDockDrag(event.dataTransfer);
              if (!payload) return;
              event.preventDefault();
              event.stopPropagation();
              const intent = updateDropIntentAtPoint(event, { inboundTab: true });
              setDropIntent(null);
              endTabDockDrag();
              if (intent) onDockTabDrop(payload.tabId, tab.id, intent);
            }}
          />
        ) : null}
        {dropSlotRect ? (
          <PaneDropSlot rect={dropSlotRect} reducedMotion={reducedMotion} />
        ) : null}
        {drag && ghostPos && visible ? (
          <TerminalDragGhost x={ghostPos.x} y={ghostPos.y} />
        ) : null}
        {zoomedPaneId === null
          ? flowHandles.map((handle) => (
              <ResizeHandle
                key={`h:${handle.path.join("/") || "root"}`}
                handle={handle}
                getContainer={() => getTabRoot(tab.id)}
                onRatioChange={(ratio) => onRatioChange(tab.id, handle.path, ratio)}
              />
            ))
          : null}
        {zoomedPaneId === null
          ? resizeIntersections.map((intersection) => (
              <ResizeIntersectionGrip
                key={intersection.key}
                intersection={intersection}
                getContainer={() => getTabRoot(tab.id)}
                onRatioChange={(path, ratio) => onRatioChange(tab.id, path, ratio)}
              />
            ))
          : null}
        {renderLeaves.map(({ leaf }) =>
          isDockLeaf(leaf) && (zoomedPaneId === null || zoomedPaneId === leaf.paneId) ? (
            <DockedPaneChrome
              key={`dock:${leaf.paneId}`}
              rect={zoomedPaneId === leaf.paneId ? FULL_RECT : flowRectById.get(leaf.paneId) ?? FULL_RECT}
              kind={leaf.content.tabKind}
              hostTabId={tab.id}
              leafId={leaf.paneId}
              contentTabId={leaf.content.tabId}
              isZoomed={zoomedPaneId === leaf.paneId}
              onUndock={() => onUndockTab(leaf.content.tabId)}
              onToggleZoom={() => getBundle(tab.id, leaf.paneId).onToggleZoom()}
              onClose={() => onCloseDockedTab(leaf.content.tabId)}
            />
          ) : null,
        )}
      </div>
      {panel && panelPane && (
        <React.Suspense fallback={null}>
          <SubagentPanel paneId={panelPane} view={panel} visible={visible} width={panelSize} min={PANE_BESIDE_PANEL} max={panelMax} covers={panelCovers}
            onWidth={(width, done) => {
              setPanelWidth(width);
              if (done) try { localStorage.setItem(PANEL_WIDTH_KEY, String(Math.round(width))); } catch { /* The width lasts until the next start. */ }
            }} />
        </React.Suspense>
      )}
    </>
  );
});

function WorkerTerminalGuard({
  slot,
  protectedInput,
  onToggleProtection,
  onBackToRuns,
}: {
  // Inner tab strip slot to dock the controls into. Null floats them over
  // the tab's top-right corner instead (strip not rendered).
  slot: HTMLElement | null;
  protectedInput: boolean;
  onToggleProtection: () => void;
  onBackToRuns: () => void;
}) {
  const controls = (
    <div
      className={`cora-worker-terminal-controls${slot ? " is-docked" : ""}`}
      role="toolbar"
      aria-label="Worker terminal controls"
    >
        <button
          type="button"
          className="cora-worker-terminal-control"
          onClick={onBackToRuns}
          title="Return to the run graph"
        >
          <BackIcon size={12} />
          <span>Back to Runs</span>
        </button>
        <span className="cora-worker-terminal-control-divider" aria-hidden="true" />
        <button
          type="button"
          className={`cora-worker-terminal-control${protectedInput ? " is-protected" : ""}`}
          aria-pressed={protectedInput}
          onClick={onToggleProtection}
          title={
            protectedInput
              ? "Input is protected. Click to type in this worker terminal."
              : "Input is enabled. Click to protect this worker terminal."
          }
        >
          <LockIcon size={12} />
          <span>{protectedInput ? "Input protected" : "Input enabled"}</span>
        </button>
    </div>
  );
  return (
    <div
      className="cora-worker-terminal-guard"
      data-testid="cora-worker-terminal-guard"
      data-input-protected={protectedInput ? "true" : "false"}
    >
      {protectedInput ? (
        <div
          className="cora-worker-terminal-veil"
          data-testid="cora-worker-terminal-veil"
          aria-hidden="true"
        />
      ) : null}
      {slot ? createPortal(controls, slot) : controls}
    </div>
  );
}

// A rectangle inside a tab's pane area, expressed as fractions (0..1) so the
// layout is resolution-independent and maps directly onto CSS percentages.
interface FracRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const FULL_RECT: FracRect = { left: 0, top: 0, width: 1, height: 1 };

interface LeafBox {
  leaf: TerminalLeaf;
  rect: FracRect;
}

interface HandleBox {
  // Path from the tab root to the split node this handle resizes — exactly
  // what setRatioAtPath expects ([] addresses the root split).
  path: PanePath;
  direction: TerminalSplit["direction"];
  ratio: number;
  // The split node's own rect. Kept so a drag can convert a pointer position
  // into a ratio relative to the split, not the whole tab.
  rect: FracRect;
}

interface ResizeIntersection {
  key: string;
  x: number;
  y: number;
  xHandles: HandleBox[];
  yHandles: HandleBox[];
}

interface DropIntent {
  paneId: string;
  direction: TerminalSplit["direction"];
  position: "before" | "after";
  mode: "split" | "line";
}

// Invisible at rest; a soft groove appears on hover, accent while dragging.
const HANDLE_HIT = 11;
const INTERSECTION_GRIP = 14;
// Pane inset gap, sourced from the Foundation token so the rounded cards
// breathe at exactly one value (matches --terminal-pane-gap in styles.css).
// Referenced as a CSS var in calc() below; the numeric fallback keeps the
// resize-snap math correct if the token is ever unresolved.
const PANE_GAP = "var(--terminal-pane-gap, 3px)";
// Stands in for a tab pill being dragged in from the strip: it has no cell in
// this tree yet, so the reflow preview inserts a leaf under this id and the
// dashed drop slot follows it. Never persisted.
const TAB_DOCK_PREVIEW_PANE_ID = "__tab-dock-preview__";
const LINE_DROP_EDGE_PX = 12;
const RESIZE_SNAP_STEP = 1 / 24;
const RESIZE_SNAP_PX = 8;
const RESIZE_SNAP_RATIOS = [
  1 / 6,
  1 / 5,
  1 / 4,
  1 / 3,
  2 / 5,
  1 / 2,
  3 / 5,
  2 / 3,
  3 / 4,
  4 / 5,
  5 / 6,
];
const MIN_RATIO = 0.05;
const MAX_RATIO = 0.95;

const denyAutoFocus = () => false;

// A pane overlay opens and closes when a program says so, not when the user
// acts, so it moves the keyboard only for a user who is in that pane: the
// focus ring follows tab.activePaneId, and a program in another split cell
// must not pull keystrokes away from the pane, chat or field being typed in.
// A closing overlay's xterm leaves the focus on the body.
function overlayMayTakeFocus(isActive: boolean, frame: Element | null): boolean {
  if (!isActive) return false;
  const focused = document.activeElement;
  return !focused || focused === document.body || !!frame?.contains(focused);
}

function pct(fraction: number): string {
  return `${fraction * 100}%`;
}

// Read-only reduced-motion preference, used purely to drop the inline pane /
// drop-slot geometry transitions (those animate left/top/width/height, which a
// CSS media query can't reach from an inline style). Affects only which
// transition string is emitted — never any behavior, data flow, or DOM shape.
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

function terminalDragPointFromClient(pointLike: {
  clientX: number;
  clientY: number;
}): TerminalPaneDragPoint | null {
  const { clientX, clientY } = pointLike;
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
  // Chromium can report 0,0 on synthetic drag ticks while the pointer is
  // elsewhere. Ignoring that keeps the pickup card from snapping to the corner.
  if (clientX === 0 && clientY === 0) return null;
  return { clientX, clientY };
}

function updateTerminalDragPositionFromPoint(pointLike: {
  clientX: number;
  clientY: number;
}): void {
  const point = terminalDragPointFromClient(pointLike);
  if (!point) return;
  updateTerminalPaneDragPosition(point);
}

function dragGhostPosition(
  state: TerminalPaneDragState,
): { x: number; y: number } | null {
  const point = terminalDragPointFromClient(state);
  if (!point) return null;
  return { x: point.clientX, y: point.clientY };
}

function layoutTree(root: PaneNode | null): { leaves: LeafBox[]; handles: HandleBox[] } {
  const leaves: LeafBox[] = [];
  const handles: HandleBox[] = [];
  if (root) layoutPanes(root, [], FULL_RECT, leaves, handles);
  return { leaves, handles };
}

function buildResizeIntersections(handles: HandleBox[]): ResizeIntersection[] {
  const verticalLines = handles.filter((handle) => handle.direction === "horizontal");
  const horizontalLines = handles.filter((handle) => handle.direction === "vertical");
  const groups = new Map<string, ResizeIntersection>();
  for (const horizontalHandle of verticalLines) {
    const x = handleBoundary(horizontalHandle);
    const yStart = horizontalHandle.rect.top;
    const yEnd = horizontalHandle.rect.top + horizontalHandle.rect.height;
    for (const verticalHandle of horizontalLines) {
      const y = handleBoundary(verticalHandle);
      const xStart = verticalHandle.rect.left;
      const xEnd = verticalHandle.rect.left + verticalHandle.rect.width;
      if (
        x >= xStart - 0.001 &&
        x <= xEnd + 0.001 &&
        y >= yStart - 0.001 &&
        y <= yEnd + 0.001
      ) {
        const key = `${coordinateKey(x)}:${coordinateKey(y)}`;
        let intersection = groups.get(key);
        if (!intersection) {
          intersection = { key, x, y, xHandles: [], yHandles: [] };
          groups.set(key, intersection);
        }
        addUniqueHandle(intersection.xHandles, horizontalHandle);
        addUniqueHandle(intersection.yHandles, verticalHandle);
      }
    }
  }
  return [...groups.values()].map((intersection) => ({
    ...intersection,
    key: intersectionKey(intersection),
  }));
}

function handleBoundary(handle: HandleBox): number {
  return handle.direction === "horizontal"
    ? handle.rect.left + handle.rect.width * handle.ratio
    : handle.rect.top + handle.rect.height * handle.ratio;
}

function coordinateKey(value: number): string {
  return String(Math.round(value * 10000));
}

function addUniqueHandle(handles: HandleBox[], handle: HandleBox): void {
  const key = handlePathKey(handle);
  if (!handles.some((item) => handlePathKey(item) === key)) {
    handles.push(handle);
  }
}

function intersectionKey(intersection: Pick<ResizeIntersection, "xHandles" | "yHandles">): string {
  const xKeys = intersection.xHandles.map(handlePathKey).sort().join(",");
  const yKeys = intersection.yHandles.map(handlePathKey).sort().join(",");
  return `x:${xKeys}|y:${yKeys}`;
}

function handlePathKey(handle: HandleBox): string {
  return handle.path.join("/") || "root";
}

// Inset each pane slightly so rounded cards breathe (macOS split style).
// Inset comes from the shared --terminal-pane-gap token (PANE_GAP) so every
// pane card relates to one geometry source rather than a duplicated literal.
function paneFrameStyle(rect: FracRect): React.CSSProperties {
  return {
    left: `calc(${pct(rect.left)} + ${PANE_GAP})`,
    top: `calc(${pct(rect.top)} + ${PANE_GAP})`,
    width: `calc(${pct(rect.width)} - 2 * ${PANE_GAP})`,
    height: `calc(${pct(rect.height)} - 2 * ${PANE_GAP})`,
  };
}

function leafCellClientRect(container: DOMRect, rect: FracRect): DOMRect {
  return new DOMRect(
    container.left + rect.left * container.width,
    container.top + rect.top * container.height,
    rect.width * container.width,
    rect.height * container.height,
  );
}

function acceptsTabDock(event: React.DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes(TAB_DOCK_DRAG_MIME);
}

function acceptsTerminalPane(event: React.DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes(TERMINAL_PANE_DRAG_MIME);
}

// True when the in-flight drag's source pane is the leaf we're hovering — used
// to suppress the drop preview so a pane dropped onto itself is a clear no-op
// rather than appearing to land in one of its own halves.
function isSelfDrop(tabId: TabId, paneId: string): boolean {
  const active = peekTerminalPaneDrag();
  return !!active && active.tabId === tabId && active.paneId === paneId;
}

function dropIntentFromEvent(
  event: React.DragEvent<HTMLElement>,
  paneId: string,
): DropIntent {
  return dropIntentFromRect(
    event.currentTarget.getBoundingClientRect(),
    event.clientX,
    event.clientY,
    paneId,
  );
}

function dropIntentFromBaseLayout(
  containerRect: DOMRect,
  leaves: LeafBox[],
  point: TerminalPaneDragPoint,
  dragPayload: TerminalPaneDragPayload,
  targetTabId: TabId,
): DropIntent | null {
  if (leaves.length === 0) return null;
  if (!pointInsideRect(point.clientX, point.clientY, containerRect)) return null;

  let best: { box: LeafBox; rect: DOMRect; distance: number; contains: boolean } | null = null;
  for (const box of leaves) {
    if (dragPayload.tabId === targetTabId && dragPayload.paneId === box.leaf.paneId) {
      continue;
    }
    const rect = leafCellClientRect(containerRect, box.rect);
    const contains = pointInsideRect(point.clientX, point.clientY, rect);
    const distance = contains ? -1 : distanceToRectSq(point.clientX, point.clientY, rect);
    if (!best || distance < best.distance) {
      best = { box, rect, distance, contains };
    }
  }
  if (!best) return null;
  const mode =
    best.contains && isNearInsertEdge(best.rect, point.clientX, point.clientY)
      ? "line"
      : "split";
  return dropIntentFromRect(
    best.rect,
    point.clientX,
    point.clientY,
    best.box.leaf.paneId,
    mode,
  );
}

function dropIntentFromRect(
  rect: DOMRect,
  clientX: number,
  clientY: number,
  paneId: string,
  mode: DropIntent["mode"] = "split",
): DropIntent {
  const x = rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
  const y = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
  const distances = [
    { edge: "left", value: x },
    { edge: "right", value: 1 - x },
    { edge: "top", value: y },
    { edge: "bottom", value: 1 - y },
  ].sort((a, b) => a.value - b.value);
  const edge = distances[0]?.edge ?? "right";
  if (edge === "left") {
    return { paneId, direction: "horizontal", position: "before", mode };
  }
  if (edge === "right") {
    return { paneId, direction: "horizontal", position: "after", mode };
  }
  if (edge === "top") {
    return { paneId, direction: "vertical", position: "before", mode };
  }
  return { paneId, direction: "vertical", position: "after", mode };
}

function sameDropIntent(a: DropIntent | null, b: DropIntent | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.paneId === b.paneId &&
    a.direction === b.direction &&
    a.position === b.position &&
    a.mode === b.mode
  );
}

function pointInsideRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function distanceToRectSq(x: number, y: number, rect: DOMRect): number {
  const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
  const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
  return dx * dx + dy * dy;
}

function isNearInsertEdge(rect: DOMRect, clientX: number, clientY: number): boolean {
  const edgeDistance = Math.min(
    Math.abs(clientX - rect.left),
    Math.abs(rect.right - clientX),
    Math.abs(clientY - rect.top),
    Math.abs(rect.bottom - clientY),
  );
  return edgeDistance <= LINE_DROP_EDGE_PX;
}

// Subtle accent border that signals the pane is currently full-tab zoomed.
// Sits below PaneFocusRing's z-index so the focus ring still wins when this
// pane is also active. Pointer events are off so the canvas underneath stays
// interactive.
function PaneZoomedRing() {
  return (
    <div
      aria-hidden
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 19,
        pointerEvents: "none",
        // Two cues only — an accent-edge border + one soft glow — so the zoom
        // mark stays a quiet frame below the brighter active focus ring.
        border: "1px solid var(--accent-edge)",
        borderRadius: "var(--terminal-pane-radius)",
        boxShadow: "0 0 28px color-mix(in oklch, var(--accent) 12%, transparent)",
      }}
    />
  );
}

// Accent frame drawn above the xterm canvas. Sits on a raised z-index pane so
// every edge — including splits against a sibling — stays visible. Two cues
// only — an accent border plus one soft accent glow — instead of the former
// border + 1px ring + inset-wash stack, keeping the active-pane mark precise.
// The quiet name in a cell's title band. Mirrors DockedPaneChrome's label
// exactly (same classes, same position) so a shell and a docked surface in the
// same grid read as two of the same thing rather than two different designs.
function PaneKindLabel({ label }: { label: string }) {
  return (
    <span
      className="spark-eyebrow spark-dock-chrome__label"
      style={{
        position: "absolute",
        top: 0,
        left: 10,
        height: DOCK_CHROME_H,
        display: "inline-flex",
        alignItems: "center",
        fontSize: 10,
        pointerEvents: "none",
        zIndex: 1,
      }}
    >
      {label}
    </span>
  );
}

function PaneFocusRing() {
  return (
    <div
      aria-hidden
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 20,
        pointerEvents: "none",
        border: "1px solid var(--pane-focus-edge)",
        borderRadius: "var(--terminal-pane-radius)",
        transition: "border-color var(--motion-fast) var(--ease-out)",
      }}
    />
  );
}

// Exact footprint the dragged pane will occupy after drop (from preview layout).
// A transient drag affordance, so a touch of accent is allowed past the <10%
// ration — but toned to read as precise guidance (a dashed accent edge + one
// faint fill), not a light show: the outer glow and inset halo are dropped so
// only a single soft cue remains alongside the border.
function PaneDropSlot({
  rect,
  reducedMotion,
}: {
  rect: FracRect;
  reducedMotion: boolean;
}) {
  return (
    <div
      aria-hidden
      style={{
        position: "absolute",
        ...paneFrameStyle(rect),
        zIndex: 8,
        pointerEvents: "none",
        border: "1px dashed var(--accent-edge)",
        borderRadius: "var(--terminal-pane-radius)",
        background: "color-mix(in oklch, var(--accent) 8%, transparent)",
        boxShadow:
          "inset 0 0 0 1px color-mix(in oklch, var(--accent) 18%, transparent)",
        transition: reducedMotion
          ? undefined
          : "left var(--motion) var(--ease-out), top var(--motion) var(--ease-out), width var(--motion) var(--ease-out), height var(--motion) var(--ease-out)",
      }}
    />
  );
}

// NOTE: the dragged pane is no longer torn out into a separate off-screen
// mount. It now stays at its stable position in the per-leaf render map (see
// TerminalTabPane's renderLeaves loop) and is simply parked off-screen via the
// wrapper style during a drag, so its live xterm — colors, alt-screen TUI
// frame, scrollback — survives the drag instead of being disposed and replayed
// as monochrome stale text. The old DraggedPaneMount component lived here.

function TerminalDragGhost({ x, y }: { x: number; y: number }) {
  return (
    <div
      aria-hidden
      style={{
        position: "fixed",
        left: x + 14,
        top: y + 14,
        width: 168,
        height: 108,
        zIndex: 10000,
        pointerEvents: "none",
        borderRadius: "var(--terminal-pane-radius)",
        border: "1px solid var(--accent)",
        background: "color-mix(in oklab, var(--panel) 88%, var(--accent) 12%)",
        boxShadow: [
          "0 0 0 1px color-mix(in oklch, var(--accent) 22%, transparent)",
          "var(--shadow-2)",
          "0 0 28px color-mix(in oklch, var(--accent) 18%, transparent)",
        ].join(", "),
        transform: "rotate(-1.5deg) scale(1.02)",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          borderRadius: "inherit",
          background:
            "repeating-linear-gradient(0deg, color-mix(in oklab, var(--ink) 4%, transparent) 0 2px, transparent 2px 18px)",
          opacity: 0.55,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 10,
          bottom: 10,
          fontFamily: "var(--font-mono)",
          fontSize: 10,
          letterSpacing: "0.06em",
          color: "var(--accent-text)",
          fontWeight: 600,
        }}
      >
        &gt; terminal
      </div>
    </div>
  );
}

// Walk the pane tree once, appending a LeafBox for every leaf and a HandleBox
// for every split. `rect` is the area the current node occupies within the
// tab. The flat output is what lets TerminalStack render leaves as siblings
// keyed by paneId — see the file header for why that keeps PTYs alive.
function layoutPanes(
  node: PaneNode,
  path: PanePath,
  rect: FracRect,
  leaves: LeafBox[],
  handles: HandleBox[],
): void {
  if (node.kind === "leaf") {
    leaves.push({ leaf: node, rect });
    return;
  }
  handles.push({ path, direction: node.direction, ratio: node.ratio, rect });
  if (node.direction === "horizontal") {
    const aWidth = rect.width * node.ratio;
    layoutPanes(node.a, [...path, "a"], { ...rect, width: aWidth }, leaves, handles);
    layoutPanes(
      node.b,
      [...path, "b"],
      { ...rect, left: rect.left + aWidth, width: rect.width - aWidth },
      leaves,
      handles,
    );
  } else {
    const aHeight = rect.height * node.ratio;
    layoutPanes(node.a, [...path, "a"], { ...rect, height: aHeight }, leaves, handles);
    layoutPanes(
      node.b,
      [...path, "b"],
      { ...rect, top: rect.top + aHeight, height: rect.height - aHeight },
      leaves,
      handles,
    );
  }
}

interface ResizeHandleProps {
  handle: HandleBox;
  getContainer: () => HTMLDivElement | null;
  onRatioChange: (ratio: number) => void;
}

function ratioForHandle(
  handle: HandleBox,
  container: DOMRect,
  clientX: number,
  clientY: number,
): number | null {
  if (handle.direction === "horizontal") {
    const splitLeft = container.left + handle.rect.left * container.width;
    const splitWidth = handle.rect.width * container.width;
    if (splitWidth <= 0) return null;
    return snapResizeRatio((clientX - splitLeft) / splitWidth, splitWidth);
  }

  const splitTop = container.top + handle.rect.top * container.height;
  const splitHeight = handle.rect.height * container.height;
  if (splitHeight <= 0) return null;
  return snapResizeRatio((clientY - splitTop) / splitHeight, splitHeight);
}

function snapResizeRatio(rawRatio: number, splitPixels: number): number {
  const clamped = Math.min(MAX_RATIO, Math.max(MIN_RATIO, rawRatio));
  const snapDistance = splitPixels > 0 ? RESIZE_SNAP_PX / splitPixels : 0;
  const snappedMajor = nearestRatio(clamped, RESIZE_SNAP_RATIOS);
  if (Math.abs(clamped - snappedMajor) <= snapDistance) {
    return snappedMajor;
  }
  const gridRatio = Math.round(clamped / RESIZE_SNAP_STEP) * RESIZE_SNAP_STEP;
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, gridRatio));
}

function nearestRatio(value: number, ratios: number[]): number {
  let best = ratios[0];
  let bestDistance = Math.abs(value - best);
  for (let i = 1; i < ratios.length; i++) {
    const distance = Math.abs(value - ratios[i]);
    if (distance < bestDistance) {
      best = ratios[i];
      bestDistance = distance;
    }
  }
  return best;
}

// A draggable divider between two panes. Invisible until hover; then a recessed
// groove that works on any theme. Accent only while actively resizing.
function ResizeHandle({ handle, getContainer, onRatioChange }: ResizeHandleProps) {
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState(false);
  const { rect, ratio } = handle;
  const isHorizontal = handle.direction === "horizontal";
  // Boundary as a fraction of the whole tab, derived from the split's own
  // rect so handles for nested splits land in the right place.
  const boundary = isHorizontal
    ? rect.left + rect.width * ratio
    : rect.top + rect.height * ratio;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    draggingRef.current = true;
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const container = getContainer();
    if (!container) return;
    const cr = container.getBoundingClientRect();
    const next = ratioForHandle(handle, cr, e.clientX, e.clientY);
    if (next !== null) onRatioChange(next);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    setDragging(false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const showLine = dragging || hover;
  const cursor = isHorizontal ? "col-resize" : "row-resize";
  // Hairline groove built from the rule tokens (re-tints per theme) rather than
  // raw ink mixes: a soft --rule core feathered to transparent edges so it
  // reads as a recessed seam, not a hard line.
  const grooveAxis = isHorizontal ? "to right" : "to bottom";
  const groove = `linear-gradient(${grooveAxis},
        transparent 0%,
        var(--rule-soft) 40%,
        var(--rule) 50%,
        var(--rule-soft) 60%,
        transparent 100%)`;

  return (
    <div
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      aria-hidden
      style={{
        position: "absolute",
        zIndex: dragging ? 8 : hover ? 7 : 3,
        touchAction: "none",
        cursor,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        ...(isHorizontal
          ? {
              left: `calc(${pct(boundary)} - ${HANDLE_HIT / 2}px)`,
              top: pct(rect.top),
              width: HANDLE_HIT,
              height: pct(rect.height),
            }
          : {
              top: `calc(${pct(boundary)} - ${HANDLE_HIT / 2}px)`,
              left: pct(rect.left),
              height: HANDLE_HIT,
              width: pct(rect.width),
            }),
      }}
    >
      <div
        style={{
          pointerEvents: "none",
          opacity: showLine ? 1 : 0,
          // Borderless groove that signals state purely by color/glow, never by
          // changing size — the line holds a constant 3px so the seam doesn't
          // thin (or shift its neighbours) when a drag begins.
          transition:
            "opacity var(--motion-fast) var(--ease-out), background var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
          ...(isHorizontal ? { width: 3, height: "100%" } : { height: 3, width: "100%" }),
          ...(dragging
            ? {
                background: "var(--accent)",
                boxShadow: "0 0 10px var(--accent-glow)",
              }
            : { background: groove }),
        }}
      />
      {dragging ? (
        <div style={{ position: "fixed", inset: 0, zIndex: 9999, cursor }} />
      ) : null}
    </div>
  );
}

interface ResizeIntersectionGripProps {
  intersection: ResizeIntersection;
  getContainer: () => HTMLDivElement | null;
  onRatioChange: (path: PanePath, ratio: number) => void;
}

function ResizeIntersectionGrip({
  intersection,
  getContainer,
  onRatioChange,
}: ResizeIntersectionGripProps) {
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState(false);

  const updateBoth = (clientX: number, clientY: number) => {
    const container = getContainer();
    if (!container) return;
    const cr = container.getBoundingClientRect();
    for (const handle of intersection.xHandles) {
      const ratio = ratioForHandle(handle, cr, clientX, clientY);
      if (ratio !== null) onRatioChange(handle.path, ratio);
    }
    for (const handle of intersection.yHandles) {
      const ratio = ratioForHandle(handle, cr, clientX, clientY);
      if (ratio !== null) onRatioChange(handle.path, ratio);
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    draggingRef.current = true;
    setDragging(true);
    updateBoth(e.clientX, e.clientY);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    updateBoth(e.clientX, e.clientY);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    setDragging(false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const active = dragging || hover;
  const dotColor = active ? "var(--accent)" : "var(--muted)";

  return (
    <div
      aria-hidden
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        position: "absolute",
        zIndex: dragging ? 11 : hover ? 10 : 5,
        left: `calc(${pct(intersection.x)} - ${INTERSECTION_GRIP / 2}px)`,
        top: `calc(${pct(intersection.y)} - ${INTERSECTION_GRIP / 2}px)`,
        width: INTERSECTION_GRIP,
        height: INTERSECTION_GRIP,
        // On the small-control rung (5px) so the grip nests with the toolbar
        // chrome instead of sitting at an off-ladder 4px.
        borderRadius: "var(--radius-control, 5px)",
        touchAction: "none",
        cursor: dragging ? "grabbing" : "grab",
        display: "grid",
        gridTemplateColumns: "repeat(2, 3px)",
        gridTemplateRows: "repeat(2, 3px)",
        gap: 2,
        alignContent: "center",
        justifyContent: "center",
        background: active
          ? "color-mix(in oklch, var(--accent) 16%, var(--panel))"
          : "color-mix(in oklab, var(--panel) 82%, transparent)",
        border: active
          ? "1px solid color-mix(in oklch, var(--accent) 58%, transparent)"
          : "1px solid color-mix(in oklab, var(--rule-strong) 74%, transparent)",
        boxShadow: dragging ? "0 0 12px var(--accent-glow)" : "none",
        opacity: active ? 1 : 0.58,
        transition:
          "opacity var(--motion-fast) var(--ease-out), background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
      }}
    >
      {[0, 1, 2, 3].map((index) => (
        <span
          key={index}
          style={{
            width: 3,
            height: 3,
            borderRadius: 999,
            background: dotColor,
            pointerEvents: "none",
          }}
        />
      ))}
      {dragging ? (
        <div style={{ position: "fixed", inset: 0, zIndex: 9999, cursor: "grabbing" }} />
      ) : null}
    </div>
  );
}

/**
 * Sleep now for a pane holding a resumable session of an agent hibernation
 * supports that is not asleep yet (a worker and a phone pane never sleep
 * by hand either). A pane pinned Keep running may be put to sleep too: the
 * user asked, and the pin stays for when it is resumed. Resolves with the
 * refusal in words, or null once the pane sleeps.
 */
function sleepNowFor(leaf: TerminalLeaf, bundle: Bundle): PaneToolbarProps["sleepNow"] {
  const session = leaf.agentSession;
  if (!session?.sessionId || session.active !== true || !isAgentHibernationRuntime(session.runtime)) return null;
  if (leaf.hibernation || leaf.origin?.kind === "phone" || leaf.worker?.source === "spark") return null;
  const runtime = session.runtime;
  return {
    onSleep: async () => {
      const outcome = await requestAgentSleep({
        paneId: leaf.paneId,
        session,
        placement: "visible",
        manual: true,
        adoptSession: bundle.onSessionAdopt,
      });
      if (!outcome) return sleepNowRefusalMessage("stop-failed", runtime);
      if (outcome.ok) {
        bundle.onSleepAnswer(outcome.hibernation);
        return null;
      }
      return sleepNowRefusalMessage(outcome.reason, isAgentHibernationRuntime(outcome.runtime) ? outcome.runtime : runtime);
    },
  };
}

// After Sleep now the button is gone and the focus with it: hand it to the
// sleeping card's Resume, so the keyboard stays in the pane. Only when the
// focus is nowhere else (the user may have moved on while main decided).
function focusResumeWhenShown(pane: HTMLElement): void {
  const startedAt = performance.now();
  const step = () => {
    const active = document.activeElement;
    if (active && active !== document.body && !pane.contains(active)) return;
    const resume = pane.querySelector<HTMLButtonElement>('[data-testid="pane-resume"]');
    if (resume) {
      resume.focus({ preventScroll: true });
      return;
    }
    if (performance.now() - startedAt < 2_000) window.requestAnimationFrame(step);
  };
  step();
}

// How long Sleep now's refusal stays in the pane.
const SLEEP_NOW_NOTICE_MS = 6_000;

interface PaneToolbarProps {
  // The switch closes this side and reopens the session on the other. No
  // `toggle`: this pane's agent stays in its terminal.
  viewSwitch: { busy: boolean; agents: import("@shared/pane-agent").PaneAgentTarget | null; worker: TerminalLeafWorker | null; toggle: (() => void) | null } | null;
  dragPayload: TerminalPaneDragPayload;
  onSmartAdd: (autorun?: string, agentSession?: TerminalAgentSession | null, cwd?: string) => void;
  /** The pane's folder, so the Where picker knows which machine it is on. */
  paneCwd?: string;
  onSplitRight: () => void;
  onSplitDown: () => void;
  onCopyContext: () => void;
  onClose: () => void;
  onToggleZoom: () => void;
  isZoomed: boolean;
  visible: boolean;
  // Agent panes only: the "Keep running" pin (agent hibernation).
  keepAwake?: { pinned: boolean; onToggle: () => void } | null;
  // Agent panes that can sleep: "Sleep now" (sleepNowFor).
  sleepNow?: { onSleep: () => Promise<string | null> } | null;
}

function PaneToolbar({
  viewSwitch,
  dragPayload,
  onSmartAdd,
  paneCwd,
  onSplitRight,
  onSplitDown,
  onCopyContext,
  onClose,
  onToggleZoom,
  isZoomed,
  visible,
  keepAwake = null,
  sleepNow = null,
}: PaneToolbarProps) {
  const stop = (e: React.MouseEvent | React.PointerEvent) => e.stopPropagation();
  const [sleeping, setSleeping] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const sleepNowRef = useRef(sleepNow);
  sleepNowRef.current = sleepNow;
  useEffect(() => {
    if (!refusal) return;
    const timer = window.setTimeout(() => setRefusal(null), SLEEP_NOW_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [refusal]);
  const onSleepNow = useCallback(() => {
    const action = sleepNowRef.current;
    if (!action) return;
    const pane = wrapRef.current?.closest<HTMLElement>("[data-terminal-pane-id]") ?? null;
    setRefusal(null);
    setSleeping(true);
    void action
      .onSleep()
      .catch(() => "It could not be put to sleep. Try again.")
      .then((message) => {
        setSleeping(false);
        setRefusal(message);
        if (message === null && pane) focusResumeWhenShown(pane);
      });
  }, []);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const plusRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!visible) setMenuOpen(false);
  }, [visible]);

  const switchButton = viewSwitch?.toggle && (
    <span role="group" aria-label="Agent view" className="pane-view-switch" style={{ display: "flex", alignItems: "center" }}>
      <ToolbarButton
        title={viewSwitch.busy ? "Switching…" : "Open in Chat"}
        onClick={viewSwitch.busy ? () => undefined : viewSwitch.toggle}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.35" aria-hidden>
          <path d="M5 12.25 1.75 14V5A2.5 2.5 0 0 1 4.25 2.5h7.5a2.5 2.5 0 0 1 2.5 2.5v4.75a2.5 2.5 0 0 1-2.5 2.5Z" />
        </svg>
      </ToolbarButton>
    </span>
  );
  return (
    <div className="spark-pane-controls">
      <AnswerToggle />
      {viewSwitch?.worker && <PaneAgentStatus worker={viewSwitch.worker} paneId={dragPayload.paneId} />}
      {viewSwitch?.agents && <React.Suspense fallback={null}>
        <PaneAgents key={JSON.stringify(viewSwitch.agents)} {...viewSwitch.agents} />
      </React.Suspense>}
      <div
        ref={wrapRef}
        onMouseDown={stop}
        onPointerDown={stop}
        className="spark-pane-toolbar"
        data-menu-open={menuOpen ? "true" : undefined}
      >
        <PaneDragHandle payload={dragPayload} />
        <span
          aria-hidden
          style={{
            width: 1,
            alignSelf: "stretch",
            margin: "2px 1px",
            background: "color-mix(in oklab, var(--rule-soft) 70%, transparent)",
          }}
        />
        {switchButton}
        <ToolbarButton
          ref={plusRef}
          title="Add pane…"
          onClick={() => setMenuOpen((open) => !open)}
          active={menuOpen}
          hasPopup
        >
          <PlusIcon size={12} />
        </ToolbarButton>
        <span
          aria-hidden
          style={{
            width: 1,
            alignSelf: "stretch",
            margin: "2px 1px",
            background: "color-mix(in oklab, var(--rule-soft) 70%, transparent)",
          }}
        />
        <div className="spark-pane-tools">
          <ToolbarButton title="Copy terminal context" onClick={onCopyContext}>
            <TerminalContextGlyph size={12} />
          </ToolbarButton>
          <ToolbarButton title="Split right (Ctrl+\\)" onClick={onSplitRight}>
            <SplitRightIcon size={12} />
          </ToolbarButton>
          <ToolbarButton title="Split down (Ctrl+Shift+\\)" onClick={onSplitDown}>
            <SplitDownIcon size={12} />
          </ToolbarButton>
          <ToolbarButton
            title={isZoomed ? "Restore pane (Ctrl+Shift+Z)" : "Zoom pane (Ctrl+Shift+Z)"}
            onClick={onToggleZoom}
            active={isZoomed}
          >
            <ZoomPaneIcon size={12} zoomed={isZoomed} />
          </ToolbarButton>
          {sleepNow ? <SleepNowButton busy={sleeping} refusal={refusal} onSleep={onSleepNow} /> : null}
          {keepAwake ? <KeepAwakeButton pinned={keepAwake.pinned} onToggle={keepAwake.onToggle} /> : null}
        </div>
        <ToolbarButton title="Close pane" onClick={onClose} danger>
          <CloseIcon size={12} />
        </ToolbarButton>
        {menuOpen && <AddPanePopover anchorRef={plusRef} source={dragPayload} paneCwd={paneCwd} onSmartAdd={onSmartAdd} close={() => setMenuOpen(false)} />}
      </div>
      {refusal && !sleeping ? <SleepNowNotice message={refusal} onDismiss={() => setRefusal(null)} /> : null}
      <SleepNowAnnouncer message={sleeping ? null : refusal} />
    </div>
  );
}

/** A pane in Chat has no toolbar over it: its actions are the last button of the composer's row. */
function ChatPaneMenu({ source, paneCwd, visible, onSmartAdd, onSplitRight, onSplitDown, zoom, keepAwake, worker, onClose }: {
  source: TerminalPaneDragPayload;
  paneCwd?: string;
  visible: boolean;
  onSmartAdd: PaneToolbarProps["onSmartAdd"];
  onSplitRight: () => void;
  onSplitDown: () => void;
  /** Null for a pane that already fills its tab. */
  zoom: { on: boolean; toggle: () => void } | null;
  keepAwake: PaneToolbarProps["keepAwake"];
  worker: TerminalLeafWorker | null;
  onClose: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!visible) setAdding(false);
  }, [visible]);
  return (
    <React.Suspense fallback={null}>
      {worker && <PaneAgentStatus worker={worker} paneId={source.paneId} announceOnly />}
      <MoreMenu label="More pane actions" buttonRef={button} actions={[
        { id: "add", label: "Add pane…", run: () => setAdding(true) },
        { id: "split-right", label: "Split right", run: onSplitRight },
        { id: "split-down", label: "Split down", run: onSplitDown },
        ...(zoom ? [{ id: "zoom", label: zoom.on ? "Restore pane" : "Zoom pane", run: zoom.toggle }] : []),
        ...(keepAwake ? [{ id: "keep-awake", label: "Keep running", checked: keepAwake.pinned, run: keepAwake.onToggle }] : []),
        { id: "close", label: "Close pane", run: onClose },
      ]} />
      {adding && <AddPanePopover anchorRef={button} above source={source} paneCwd={paneCwd} onSmartAdd={onSmartAdd} close={() => setAdding(false)} />}
    </React.Suspense>
  );
}

export function PaneDragHandle({ payload }: { payload: TerminalPaneDragPayload }) {
  const [dragging, setDragging] = useState(false);
  const pointerIdRef = useRef<number | null>(null);

  const finishPointerDrag = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (pointerIdRef.current !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    updateTerminalDragPositionFromPoint(event);
    pointerIdRef.current = null;
    setDragging(false);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    window.setTimeout(() => {
      if (peekTerminalPaneDrag()?.paneId === payload.paneId) endTerminalPaneDrag();
    }, 0);
  };

  return (
    // .spark-icon-btn supplies the shared rest/hover (ink-9%)/press (ink-13%)
    // backgrounds, the global :focus-visible accent ring, and disabled idiom;
    // the dragging state overlays the accent (color + accent-soft fill) and a
    // grabbing cursor. Kept as a role=button span with tabIndex -1 so the drag
    // gesture and focus semantics are unchanged.
    <span
      role="button"
      tabIndex={-1}
      className={`spark-icon-btn${dragging ? " is-active" : ""}`}
      title="Drag pane"
      aria-label="Drag pane"
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        pointerIdRef.current = event.pointerId;
        setDragging(true);
        event.currentTarget.setPointerCapture?.(event.pointerId);
        beginTerminalPaneDrag(
          payload,
          terminalDragPointFromClient(event) ?? { clientX: 0, clientY: 0 },
        );
      }}
      onPointerMove={(event) => {
        if (pointerIdRef.current !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        updateTerminalDragPositionFromPoint(event);
      }}
      onPointerUp={finishPointerDrag}
      onPointerCancel={finishPointerDrag}
      style={{
        // Match the 20px / 6px geometry of the sibling ToolbarButtons.
        ["--spark-icon-btn-size" as string]: "20px",
        borderRadius: "var(--terminal-control-radius, 6px)",
        cursor: dragging ? "grabbing" : "grab",
        touchAction: "none",
      }}
    >
      <DragHandleIcon size={12} />
    </span>
  );
}

/** The Add pane menu at the button that opened it, clear of the window's edges. */
function AddPanePopover({ anchorRef, above, source, paneCwd, onSmartAdd, close }: {
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  above?: boolean;
  source: TerminalPaneDragPayload;
  paneCwd?: string;
  onSmartAdd: PaneToolbarProps["onSmartAdd"];
  close: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  useLayoutEffect(() => {
    const updatePosition = () => {
      const anchor = anchorRef.current?.getBoundingClientRect();
      if (!anchor) return;
      const menuWidth = menuRef.current?.offsetWidth ?? 198;
      const menuHeight = menuRef.current?.offsetHeight ?? 140;
      const gap = 6;
      const margin = 8;
      const maxLeft = Math.max(margin, window.innerWidth - menuWidth - margin);
      const left = Math.min(Math.max(margin, anchor.right - menuWidth), maxLeft);
      const below = anchor.bottom + gap;
      const top = !above && below + menuHeight <= window.innerHeight - margin
        ? below
        : Math.max(margin, anchor.top - menuHeight - gap);
      setPosition({ top, left });
    };
    updatePosition();
    const frame = window.requestAnimationFrame(updatePosition);
    const observer = new ResizeObserver(updatePosition);
    if (menuRef.current) observer.observe(menuRef.current);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchorRef, above, Boolean(position)]);

  // The menu is portaled out of the pane, so its button counts as inside:
  // that button's own click closes it.
  useEffect(() => {
    const onDown = (event: Event) => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) {
        closeRef.current();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeRef.current();
      anchorRef.current?.focus();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [anchorRef]);

  return position && createPortal(
    <AddPaneMenu
      ref={menuRef}
      source={source}
      close={close}
      position={position}
      paneCwd={paneCwd}
      onPick={(command, cwd) => {
        close();
        const runtime = workerSessionsRuntime(command);
        if (runtime && !isRemotePath(cwd ?? paneCwd)) {
          offerWorkerSessions({
            runtime,
            cwd: cwd ?? paneCwd ?? null,
            placement: "pane",
            startNew: () => onSmartAdd(command, undefined, cwd),
          });
        } else {
          onSmartAdd(command, undefined, cwd);
        }
      }}
    />,
    document.body,
  );
}

const AddPaneMenu = React.forwardRef<
  HTMLDivElement,
  {
    onPick: (command: string | undefined, cwd?: string) => void;
    close(): void;
    source: TerminalPaneDragPayload;
    position: { top: number; left: number };
    paneCwd?: string;
  }
>(function AddPaneMenu({ onPick, close, position, paneCwd, source }, ref) {
  const [choosing, setChoosing] = useState(false);
  const agentFocused = useRef(false);
  const back = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!choosing) return;
    agentFocused.current = false;
    (grid.current?.querySelector<HTMLButtonElement>("button:enabled") ?? back.current)?.focus();
  }, [choosing]);
  // Disabled while the launch places are read, at first and again when they
  // change. A disabled button takes no focus, and drops the one it had. Passed
  // as a new ref each time, so React calls it whenever the rows change.
  const focusAgent = (button: HTMLButtonElement | null) => {
    if (!button || button.disabled || (agentFocused.current && document.activeElement !== document.body)) return;
    agentFocused.current = true;
    button.focus();
  };

  const launchRows = (pick?: () => void, detail?: string, disabled = true) => <>
    <button type="button" className="spark-menu-item" role="menuitem" disabled={disabled}
      title={detail} onClick={pick}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="m2 3 5 5-5 5m6 0h6" />
      </svg>
      <span>New shell</span>
    </button>
    <button type="button" ref={(button) => focusAgent(button)} disabled={!pick} className="spark-menu-item" role="menuitem"
      onKeyDown={event => { if (event.key === "ArrowRight") setChoosing(true); }}
      onClick={() => setChoosing(true)}>
      <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" aria-hidden>
        <rect x="2" y="5" width="14" height="10" rx="3" /><path d="M9 2v3M6.5 9v2M11.5 9v2" />
      </svg>
      <span>Agent</span><span aria-hidden style={{ marginLeft: "auto" }}>›</span>
    </button>
  </>;
  const pending = choosing ? null : launchRows();
  return (
    <div
      ref={ref}
      role="menu"
      onKeyDown={event => {
        if (event.key === "Escape" && choosing && !(event.target instanceof HTMLInputElement)) {
          event.stopPropagation();
          setChoosing(false);
        }
      }}
      aria-label="Add terminal pane"
      className="spark-menu tab-strip-menu"
      style={{
        position: "fixed",
        top: position.top,
        left: position.left,
        zIndex: 50,
        minWidth: choosing ? "min(304px, 100vw - 16px)" : 198,
        maxHeight: "calc(100vh - 16px)",
        overflowY: "auto",
      }}
    >
      <React.Suspense fallback={pending}>
        <WhereLaunch pending={pending} key={paneCwd} paneCwd={paneCwd} onPick={onPick}>
          {({ available, loadingAgents, unread, remote, disabled, detail, pick }) => {
            const agents = SESSION_LAUNCHERS.filter(([id]) => available.includes(id));
            if (!choosing) return launchRows(() => pick(), detail("shell"), disabled);
            return <div className="pane-agent-picker">
              <div className="pane-agent-heading">
                <button ref={back} type="button" className="spark-menu-item" role="menuitem"
                  aria-label="Back to Add pane" onClick={() => setChoosing(false)}>
                  <span aria-hidden>‹</span> Agent
                </button>
                {!remote && <LaunchViewSwitch />}
              </div>
              <div ref={grid} className="pane-agent-grid" onKeyDown={event => {
                const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -3, ArrowDown: 3 }[event.key];
                if (!delta) return;
                event.preventDefault();
                const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
                const next = buttons.indexOf(event.target as HTMLButtonElement) + delta;
                if (next < 0) back.current?.focus();
                else buttons[next]?.focus();
              }}>
                {agents.map(([id, command]) => (
                  <button type="button" role="menuitem" key={id} className="spark-menu-item" disabled={disabled}
                    title={detail(id)} onClick={() => pick(command)}>
                    <SessionAgentMark agent={id} size={20} />
                    {AGENT_CLI_LABELS[id]}
                  </button>
                ))}
              </div>
              {!agents.length && <div role="status">{loadingAgents ? "Loading agents…" : unread ? "Couldn’t check agents on this machine." : "No agents available here."}</div>}
            </div>;
          }}
        </WhereLaunch>
      </React.Suspense>
      {!choosing && <WorkspaceMenuItems source={source} close={close} />}
    </div>
  );
});

// Built on .spark-icon-btn so every pane-chrome glyph shares the app's
// transparent-rest / ink-9%-hover / ink-13%-press / accent-active idiom plus
// the global :focus-visible accent ring and pointer cursor — no per-button
// reimplementation. Sized to 20px and the 6px --terminal-control-radius so the
// buttons nest concentrically inside the 10px pane card. Danger (close) tints
// the close glyph with --danger, re-tinting per OKLCH theme.
const ToolbarButton = React.forwardRef<
  HTMLButtonElement,
  {
    title: string;
    onClick: () => void;
    danger?: boolean;
    active?: boolean;
    hasPopup?: boolean;
    children: React.ReactNode;
  }
>(function ToolbarButton({ title, onClick, danger = false, active = false, hasPopup = false, children }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      className={`spark-icon-btn${active ? " is-active" : ""}`}
      title={title}
      aria-label={title}
      aria-haspopup={hasPopup ? "menu" : undefined}
      aria-expanded={hasPopup ? active : undefined}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      style={{
        // 20px target + 6px radius, overriding the class defaults (22/5) so the
        // pane toolbar stays compact and concentric with the 10px pane card.
        ["--spark-icon-btn-size" as string]: "20px",
        borderRadius: "var(--terminal-control-radius, 6px)",
        cursor: "default",
        // Danger close glyph reads red; its hover/press background still comes
        // from the class (ink-tint) so the press beat stays identical across
        // the cluster, and the color re-tints per theme via --danger.
        ...(danger ? { color: "var(--danger)" } : null),
      }}
    >
      {children}
    </button>
  );
});

function forEachLeaf(node: PaneNode, fn: (l: TerminalLeaf) => void): void {
  if (node.kind === "leaf") {
    fn(node);
    return;
  }
  forEachLeaf(node.a, fn);
  forEachLeaf(node.b, fn);
}

// visibleWorkerChip lives in terminalAgentState.ts so the tab glyph and the
// pane chip agree: a standing terminal that once ran Claude does not keep
// the Claude mark after the TUI is gone.

// Resolved visual treatment for a worker chip, derived from the finer
// runtimeState (working / blocked / idle / done) when the poller has reported
// one, falling back to the lifecycle `state` (running / done) before then.
interface ChipTone {
  // Secondary status eyebrow text.
  status: string;
  // Dot fill + halo, and whether the dot pulses. "blocked" deliberately uses a
  // STEADY amber dot (no pulse) so "waiting for you" reads as a calm, standing
  // request for input rather than busy motion. "ready" (a finished turn) uses a
  // calm GREEN dot so it reads as "your turn", distinct from the grey "done".
  dot: string;
  dotGlow: string;
  pulse: boolean;
  // Chip frame: accent for actively-working, amber for needs-you (blocked),
  // success for a finished/ready turn, danger for a crash, calm neutral for
  // launching / idle-pre-poll / done.
  frame: "accent" | "warn" | "success" | "danger" | "calm";
}

function workerBrandColor(worker: TerminalLeafWorker): string {
  if (worker.runtime === "pi" || worker.runtime === "omp" || worker.runtime === "antigravity") return agentBrandColor(worker.runtime);
  const runtime = agentBrandRuntime(worker.runtime);
  return runtime ? agentBrandColor(runtime) : "var(--accent)";
}

function deriveChipTone(worker: TerminalLeafWorker): ChipTone {
  const runtime = worker.runtimeState;
  if (runtime === "launching") {
    // Freshly detected agent, booting — calm/neutral steady dot, no pulse. Reads
    // as "starting" so a just-launched agent doesn't imply it's already busy.
    return {
      status: "starting",
      dot: "var(--muted-2)",
      dotGlow: "none",
      pulse: false,
      frame: "calm",
    };
  }
  if (runtime === "working") {
    const brand = workerBrandColor(worker);
    return {
      status: "working",
      dot: brand,
      dotGlow: `0 0 9px color-mix(in oklch, ${brand} 45%, transparent)`,
      pulse: true,
      frame: "accent",
    };
  }
  if (runtime === "background") {
    // The turn ended but work the agent started (subagents, shells) still
    // runs and will wake it: busy, not ready. A hollow ring in the brand
    // colour, the way the agent CLIs mark a background task, keeps it apart
    // from the filled "working" dot.
    const brand = workerBrandColor(worker);
    return {
      status: "working in background",
      dot: "transparent",
      dotGlow: `inset 0 0 0 1.5px ${brand}, 0 0 9px color-mix(in oklch, ${brand} 35%, transparent)`,
      pulse: true,
      frame: "accent",
    };
  }
  if (runtime === "blocked") {
    return {
      status: "needs you",
      dot: "var(--warn)",
      dotGlow: "0 0 9px color-mix(in oklch, var(--warn) 45%, transparent)",
      pulse: false,
      frame: "warn",
    };
  }
  if (runtime === "stalled") {
    // We have heard nothing from this agent for long enough that "working" would
    // be a claim we cannot support. Amber like "needs you" because it wants
    // attention, but STEADY and worded as the absence it is — the pane that
    // sat on a pulsing "working" for an hour after its provider died is exactly
    // what this state exists to prevent. Not red: the process has not died, and
    // a stalled worker that resumes flips straight back to working.
    return {
      status: "no response",
      dot: "var(--warn)",
      dotGlow: "0 0 9px color-mix(in oklch, var(--warn) 45%, transparent)",
      pulse: false,
      frame: "warn",
    };
  }
  if (runtime === "idle") {
    // The WIRE "idle" means turn complete / your turn. Render it as a calm GREEN
    // "ready" — distinct from the grey "done" so a finished turn reads as "ready
    // for you", the key visual of the super-state-aware banner.
    return {
      status: "ready",
      dot: "var(--ok)",
      dotGlow: "0 0 9px color-mix(in oklch, var(--ok) 45%, transparent)",
      pulse: false,
      frame: "success",
    };
  }
  const fault = workerFault(worker);
  if (fault) {
    // Unsanctioned pty death / spawn failure: the agent CRASHED. Red danger
    // frame with a steady dot; the chip stays visible until the pane is closed.
    // Labelled "crashed", not "exited": only the scheduler is allowed to end a worker,
    // so "exited" read as a routine, sanctioned shutdown and hid the fact that
    // this pane died on its own. The word has to name the fault, so a live
    // agent whose turn failed (a usage limit) reads "stopped" instead.
    //
    // Gated on the lifecycle (workerFault): once the attempt reported done its
    // outcome is settled, and a late error write (a stale notifier snapshot, a
    // wake-from-sleep sweep of the already-disposed shell) must not rename a
    // finished worker. Crashed is reserved for a worker that died before it
    // finished.
    return {
      status: fault,
      dot: "var(--danger)",
      dotGlow: "0 0 9px color-mix(in oklch, var(--danger) 45%, transparent)",
      pulse: false,
      frame: "danger",
    };
  }
  if (runtime === "done") {
    // Clean finish: the worker's foreground TUI ended after reporting. This is
    // the sanctioned end of a session, so it stays calm and grey.
    return {
      status: "done",
      dot: "var(--muted-2)",
      dotGlow: "none",
      pulse: false,
      frame: "calm",
    };
  }
  // No runtimeState yet — fall back to the attempt lifecycle.
  const running = worker.state === "running";
  // Manual chips (the user ran `claude`/`codex` in a shell): the pulsing accent
  // "working" look is reserved STRICTLY for a confirmed runtimeState==="working"
  // above. The binary `running` lifecycle flag controls only whether the chip
  // EXISTS, never whether it pulses — a freshly launched agent sitting at its
  // idle input box (nothing run yet) lands here before the poller's first
  // report, and must read CALM ("ready"), not imply the agent is busy. The
  // poller resolves it to a real working/idle/blocked tone within a tick or two.
  if (worker.source === "manual") {
    return {
      status: running ? "ready" : "done",
      dot: "var(--muted-2)",
      dotGlow: "none",
      pulse: false,
      frame: "calm",
    };
  }
  // Codara-owned attempts: a running attempt is genuinely working from the
  // moment it spawns (the orchestrator drove the launch), so keep the pulsing
  // "running" accent until the poller refines it — same as before.
  return running
    ? {
        status: "running",
        dot: "var(--accent)",
        dotGlow: "0 0 9px var(--accent-glow)",
        pulse: true,
        frame: "accent",
      }
    : {
        status: "done",
        dot: "var(--muted-2)",
        dotGlow: "none",
        pulse: false,
        frame: "calm",
      };
}

// Live "3m 12s" readout for a running worker. Ticks once a second while a
// start timestamp is provided; callers pass undefined once the attempt is done
// (no finish timestamp is carried on the leaf, so a frozen value would drift).
function useWorkerElapsed(startedAt: string | undefined): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  if (!startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const totalSeconds = Math.max(0, Math.floor((now - startMs) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

// Per-pane header row for worker terminals: names the worker (task
// title), shows attempt ordinal / runtime / live elapsed, and carries the
// status word that used to float on the WorkerChip overlay. Restrained on
// purpose — hairline bottom rule, muted metadata, tone color reserved for the
// status word — and it sits in normal flow above the terminal so it never
// covers output. Clicks bubble to the pane wrapper, so the header also
// selects its pane; the aria-label keeps the "… worker <status>" phrasing the
// chip announced.
function WorkerPaneHeader({
  worker,
  reserveControlsSpace,
}: {
  worker: TerminalLeafWorker;
  reserveControlsSpace?: boolean;
}) {
  const tone = deriveChipTone(worker);
  const title = worker.title?.trim() || "Automation worker";
  const elapsed = useWorkerElapsed(worker.state === "running" ? worker.startedAt : undefined);
  const runtimeLabel =
    worker.runtime === "claude"
      ? "Claude"
      : worker.runtime === "codex"
        ? "Codex"
        : worker.runtime === "grok"
          ? "Grok"
          : worker.runtime === "omp" ? "Oh My Pi"
          : worker.runtime === "antigravity"
            ? "Antigravity"
            : null;
  const harnessLabel =
    worker.harness === "pi" ? (runtimeLabel ? `Pi · ${runtimeLabel}` : "Pi") : runtimeLabel;
  // Name the MODEL, not the harness. Under Pi every worker runs the same
  // harness, so "Pi · Claude" told the user only which subscription was
  // authenticated, never which model was doing the work. The harness/provider
  // detail moves into the tooltip, and remains the label for older attempts
  // that predate the persisted model field.
  // Trim before testing: a whitespace-only model is the same "no model" state
  // as an absent one, and treating it as truthy would fall through to a
  // different fallback (the bare runtime) than the absent case (the harness
  // label) for what the user experiences as one situation.
  const paneModel = worker.model?.trim() || undefined;
  const engine = paneModel
    ? workerModelLabel(paneModel, worker.runtime ?? "claude")
    : harnessLabel;
  const engineTitle = paneModel
    ? `${paneModel}${harnessLabel ? `: ${harnessLabel}` : ""}`
    : undefined;
  const statusColor =
    tone.frame === "accent"
      ? workerBrandColor(worker)
      : tone.frame === "warn"
        ? "var(--warn)"
        : tone.frame === "success"
          ? "var(--ok)"
          : tone.frame === "danger"
            ? "var(--danger)"
            : "var(--muted)";
  return (
    <div
      className="cora-worker-pane-header"
      style={{
        flex: "0 0 auto",
        display: "flex",
        alignItems: "center",
        gap: 8,
        minWidth: 0,
        height: 28,
        padding: "0 10px",
        paddingRight: reserveControlsSpace ? 236 : 10,
        borderBottom: "1px solid var(--rule-soft)",
        background: "var(--panel)",
        fontSize: 11,
        lineHeight: "16px",
        color: "var(--muted)",
        whiteSpace: "nowrap",
        userSelect: "none",
      }}
    >
      <span
        aria-hidden
        style={{
          width: 6,
          height: 6,
          borderRadius: "50%",
          flex: "0 0 auto",
          background: tone.dot,
          animation: tone.pulse ? "spark-pulse 1.8s var(--ease-out) infinite" : undefined,
        }}
      />
      <span
        title={title}
        style={{
          color: "var(--ink-dim)",
          fontWeight: 500,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {title}
      </span>
      {typeof worker.attemptOrdinal === "number" && worker.attemptOrdinal > 1 ? (
        <span style={{ flex: "0 0 auto" }}>attempt {worker.attemptOrdinal}</span>
      ) : null}
      <span style={{ flex: 1 }} aria-hidden />
      {engine ? (
        <span style={{ flex: "0 0 auto" }} title={engineTitle}>
          {engine}
        </span>
      ) : null}
      {elapsed ? (
        <span style={{ flex: "0 0 auto", fontVariantNumeric: "tabular-nums" }}>{elapsed}</span>
      ) : null}
      {/* Only the status word is a live region — the ticking elapsed readout
          above must stay outside it, or it would be announced every second. */}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label={`${title}, worker ${tone.status}`}
        style={{ flex: "0 0 auto", color: statusColor }}
      >
        {tone.status}
      </span>
    </div>
  );
}

function PaneAgentStatus({ worker, paneId, announceOnly }: { worker: TerminalLeafWorker; paneId: string; announceOnly?: boolean }) {
  const rewinding = useSyncExternalStore(subscribeRewindStatus, () => worker.runtime === "codex" && isRewinding(paneId));
  const tone = deriveChipTone(worker);
  const agent = worker.runtime ? SESSION_SEARCH_AGENT_LABEL[worker.runtime] : "Agent";
  const status = rewinding ? "Rewinding"
    : worker.runtimeState === "background" ? "In background"
    : tone.status[0].toUpperCase() + tone.status.slice(1);
  return (
    <span className={announceOnly ? "spark-sr-only" : "spark-pane-agent-status"} role="status"
      aria-label={`${agent.toUpperCase()} ${rewinding ? "rewinding" : tone.status}`}>
      <span aria-hidden style={{ background: tone.dot, boxShadow: tone.dotGlow }} />
      <strong>{agent}</strong> <span className="spark-pane-state">{status}</span>
    </span>
  );
}

// Small overlay chip rendered on a pane that's hosting a live manual agent or
// a Codara-owned worker attempt. Manual chips are visible while the foreground
// agent is live (through working / blocked / idle); Codara chips can go static
// as "done" after the attempt-finished event, then disappear once the
// foreground agent has returned to the shell prompt.
function WorkerChip({ worker }: { worker: TerminalLeafWorker }) {
  const label = worker.source === "spark"
    ? "WORKER"
    : worker.runtime
      ? worker.runtime.toUpperCase()
      : "WORKER";
  const tone = deriveChipTone(worker);
  const accent = tone.frame === "accent";
  const warn = tone.frame === "warn";
  const success = tone.frame === "success";
  const danger = tone.frame === "danger";
  // The eyebrow/status text inherits the frame colour on any toned frame
  // (accent / warn / success / danger) so the state word pops; a calm frame
  // keeps the muted eyebrow.
  const toned = accent || warn || success || danger;
  // Border / text colour by frame: accent (working), amber (needs-you), green
  // (ready/your turn), red (crashed), or a calm neutral (launching / idle-pre-
  // poll / done).
  const brand = workerBrandColor(worker);
  const frameColor = accent
    ? brand
    : warn
      ? "var(--warn)"
      : success
        ? "var(--ok)"
        : danger
          ? "var(--danger)"
          : "var(--ink-dim)";
  const frameEdge = accent
    ? `color-mix(in oklch, ${brand} 40%, transparent)`
    : warn
      ? "color-mix(in oklch, var(--warn) 40%, transparent)"
      : success
        ? "color-mix(in oklch, var(--ok) 40%, transparent)"
        : danger
          ? "color-mix(in oklch, var(--danger) 40%, transparent)"
          : "var(--rule)";
  const frameGlow = accent
    ? `var(--lift-hi), 0 0 0 1px var(--rule-soft), 0 0 14px color-mix(in oklch, ${brand} 32%, transparent)`
    : warn
      ? "var(--lift-hi), 0 0 0 1px var(--rule-soft), 0 0 14px color-mix(in oklch, var(--warn) 30%, transparent)"
      : success
        ? "var(--lift-hi), 0 0 0 1px var(--rule-soft), 0 0 14px color-mix(in oklch, var(--ok) 30%, transparent)"
        : danger
          ? "var(--lift-hi), 0 0 0 1px var(--rule-soft), 0 0 14px color-mix(in oklch, var(--danger) 30%, transparent)"
          : "var(--lift-hi), 0 0 0 1px var(--rule-soft)";
  return (
    <div
      className="spark-fade-in"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-label={`${label} ${tone.status}`}
      style={{
        position: "absolute",
        top: 6,
        left: 8,
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "2px 8px",
        borderRadius: 999,
        // Reserve the right-anchored toolbar's footprint so the chip can never
        // reach the toolbar at minimum pane width, with a max() floor so a very
        // narrow pane clamps the box to a sane minimum instead of 0 (which let
        // a nowrap label overflow into the toolbar). The label span — not this
        // container — owns the ellipsis, so the live dot's glow is never
        // clipped.
        maxWidth: "max(80px, calc(100% - 180px))",
        minWidth: 0,
        whiteSpace: "nowrap",
        // A panel veil over the terminal canvas keeps the label legible
        // without baking white/black (which invert on the light themes). It
        // is part of the pane, so it stays unblurred with glass on or off.
        background: "color-mix(in oklab, var(--panel-2) 82%, transparent)",
        // Glows live, calms when done: a working worker carries the accent
        // (edge + text + halo), a blocked one carries amber to flag it needs
        // you, and an idle / finished one drops to a neutral --rule border +
        // --ink-dim text + no glow so it stops reading as live.
        border: `1px solid ${frameEdge}`,
        color: frameColor,
        fontFamily: "var(--font-mono)",
        fontSize: 10,
        fontWeight: 600,
        letterSpacing: "0.08em",
        textTransform: "uppercase",
        boxShadow: frameGlow,
        pointerEvents: "none",
        zIndex: 5,
        animationDuration: "var(--motion-fast)",
        transition:
          "color var(--motion) var(--ease-out), border-color var(--motion) var(--ease-out), box-shadow var(--motion) var(--ease-out)",
      }}
    >
      <span
        aria-hidden
        style={{
          width: 6,
          height: 6,
          borderRadius: "50%",
          flex: "0 0 auto",
          background: tone.dot,
          boxShadow: tone.dotGlow,
          animation: tone.pulse ? "spark-pulse 1.8s var(--ease-out) infinite" : undefined,
        }}
      />
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>
        {label}
      </span>
      {/* Status word as a quieter eyebrow: smaller, more tracking so the
          runtime label leads and the state reads as a subordinate tag. Inherits
          the frame colour on accent / warn so "waiting for you" pops amber. */}
      <span
        style={{
          fontSize: 9,
          fontWeight: 600,
          letterSpacing: "0.14em",
          color: toned ? "currentcolor" : "var(--muted)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          minWidth: 0,
        }}
      >
        {tone.status}
      </span>
    </div>
  );
}
