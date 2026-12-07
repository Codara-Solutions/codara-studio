import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type {
  AddRunMessageAttachmentInput,
  BoardCard,
  RunState,
  Workspace,
} from "@shared/types";
import { isOpenRouterModelId } from "@shared/worker-model-roster";
import SectionHeader, { type SectionHeaderDragProps } from "../../panels/SectionHeader";
import { CloseIcon, HistoryIcon } from "../icons";
import RunIdChip from "../RunIdChip";
import ChatConversation from "./ChatConversation";
import ChatComposer, { type ChatComposerStartConfig } from "./ChatComposer";
import CopyBranchWelcome from "./CopyBranchWelcome";
import { describeRunStatus, railWorkers, statusToneColor } from "./timeline";
import { retryableFailedCallId } from "./failed-turn";
import WelcomeAutomations from "./WelcomeAutomations";
import { isUnstartedChatRun, type CoraView } from "./cora-view";
import { needsCoraAccount, openAccountsSettings, useCoraAccountReadiness } from "./account-readiness";
import DismissErrorButton from "./DismissErrorButton";
import { filterChatHistory } from "./conversation-search";
import { isShown, registerFindTarget } from "../find/find-router";

// The Cora Board sub-view. Lazy like App's other heavyweight stacks so the
// kanban chunk stays out of the startup bundle until the user opens the view.
const BoardView = lazy(() => import("../board/BoardView"));
// The run whiteboard is a React Flow canvas. It loads, and mounts, the first
// time this panel shows it; from then on it stays mounted (hidden) like the
// conversation, so in-flight canvas state survives view switches.
const CoraWhiteboardSurface = lazy(() => import("./CoraWhiteboard"));
// Inside a worker: its own chat in place of Main's (option A, DESIGN.md).
const WorkerView = lazy(() => import("./WorkerView"));
const AgentsRail = lazy(() => import("./AgentsRail"));

// Fallbacks for callers that don't thread the board callbacks (tests,
// isolated mounts). Module-level so their identities are stable across
// renders.
const noopOpenCardRun = () => undefined;
const noopOpenWorkerTerminal = () => false;
const noopCreateBoardRun = async () => undefined;

// The Cora chat panel: the workspace's chats live here, one conversation at
// a time. The header carries the live status; a switcher bar swaps between
// chats and starts new ones; the conversation and composer fill the rest.
// Each chat is a RunState; its node-graph view lives in a workbench tab.

interface Props {
  workspace: Workspace | null;
  runs: RunState[];
  activeRun: RunState | null;
  composerDraftKey?: string;
  suspendGlobalEvents?: boolean;
  error: string | null;
  onDismissError?: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  collapsible?: boolean;
  headerDrag?: SectionHeaderDragProps;
  // Chat / backend-PTY view mode. Optional during the transition — when not
  // provided, ChatPanel keeps a local state fallback and renders its own
  // inline Chat | Terminal strip (legacy path). When the hoisted inner tab
  // strip drives the mode, the legacy strip stays hidden.
  chatView?: CoraView;
  onChatViewChange?: (view: CoraView) => void;
  // "Open chat" on a LEGACY Cora Board card whose retired engine spawned a
  // separate run — App's run-selection path. Optional: without it the embedded
  // board's buttons no-op (tests).
  onOpenBoardCardRun?: (runId: string) => void;
  // "Open terminal" on a board card Cora put a worker on — focuses that
  // worker's pane in the run's workers terminal tab (App's
  // handleOpenWorkerTerminal path). Returns false when no pane could be
  // focused (a finished worker's pane does not survive a restart). Optional
  // like onOpenBoardCardRun.
  onOpenBoardWorkerTerminal?: (workerTaskId: string) => boolean;
  // First card mutation on a DRAFT chat's board: mint the run (without
  // starting autopilot), persist the cards on its board, and promote the
  // draft tab. Optional; without it a draft board stays local-only.
  onCreateBoardRun?: (cards: BoardCard[]) => Promise<void>;
  onStartChat: (
    message: string,
    clientMessageId: string,
    attachments?: AddRunMessageAttachmentInput[],
    chatConfig?: ChatComposerStartConfig,
  ) => RunState | void | Promise<RunState | void>;
  onForcePauseRun: () => void | Promise<unknown>;
  // Open a past chat from the history popover. The handler is expected to
  // both select the run (so the conversation switches) and surface the
  // chat tab in the top strip; OrchestrationSidebar's handleSelectRun
  // already does both via its onSelectRun → openChatTab plumbing.
  onSelectChat?: (runId: string) => void;
  // Delete a past chat from the history popover. Confirmed inline before
  // dispatching. If the deleted chat was active, the parent is responsible
  // for clearing the active selection (OrchestrationSidebar.handleDeleteRun
  // already does this).
  onDeleteChat?: (runId: string) => void;
}

function ChatPanel({
  workspace,
  runs,
  activeRun,
  composerDraftKey,
  suspendGlobalEvents,
  error,
  onDismissError,
  collapsed,
  onToggleCollapse,
  collapsible = true,
  headerDrag,
  chatView: chatViewProp,
  onChatViewChange,
  onOpenBoardCardRun,
  onOpenBoardWorkerTerminal,
  onCreateBoardRun,
  onStartChat,
  onForcePauseRun,
  onSelectChat,
  onDeleteChat,
}: Props) {
  // Per-chat view toggle. "chat" → ChatConversation (default). The hoisted
  // inner tab strip is the source of truth when it
  // provides chatViewProp + onChatViewChange. Local state is the fallback
  // for callers that have not lifted the toggle (kept so the component
  // stays usable in isolation, e.g. tests).
  const [localChatView, setLocalChatView] = useState<CoraView>("chat");
  const chatView = chatViewProp ?? localChatView;
  const setChatView = useCallback(
    (next: CoraView) => {
      if (onChatViewChange) onChatViewChange(next);
      else setLocalChatView(next);
    },
    [onChatViewChange],
  );
  const usingHoistedChatView = chatViewProp !== undefined;
  const [whiteboardOpened, setWhiteboardOpened] = useState(false);
  // The worker the user went inside, by logical worker id, for the run it
  // belongs to: another chat is never shown inside a worker, not even for the
  // one render before an effect could reset it. Null is Main. Main stays
  // mounted underneath, hidden, so it keeps its scroll position.
  const [insideTarget, setInsideTarget] = useState<{ runId: string; workerId: string } | null>(null);
  const insideWorker =
    insideTarget && activeRun && insideTarget.runId === activeRun.id ? insideTarget.workerId : null;
  const activeRunId = activeRun?.id ?? null;
  const setInsideWorker = useCallback(
    (workerId: string | null) =>
      setInsideTarget(workerId && activeRunId ? { runId: activeRunId, workerId } : null),
    [activeRunId],
  );
  const inside = insideWorker !== null && chatView === "chat" && activeRun !== null;
  // Anything that asks for Main's composer (its shortcut, a prefill from the
  // browser or a stop) brings Main back first: the composer is inert while a
  // worker covers it. A prefill lands in the draft either way and focuses it
  // a tick later; a focus request is sent again once Main is back, since the
  // composer's own listener may already have tried an inert textarea.
  useEffect(() => {
    if (!inside || suspendGlobalEvents) return undefined;
    const leave = (event: Event) => {
      flushSync(() => setInsideTarget(null));
      if (event.type === "spark:focus-composer") {
        window.requestAnimationFrame(() => window.dispatchEvent(new Event("spark:focus-composer")));
      }
    };
    window.addEventListener("spark:focus-composer", leave, true);
    window.addEventListener("spark:prefill-composer", leave, true);
    return () => {
      window.removeEventListener("spark:focus-composer", leave, true);
      window.removeEventListener("spark:prefill-composer", leave, true);
    };
  }, [inside, suspendGlobalEvents]);
  const leaveWorker = useCallback((keepFocus: boolean) => {
    const left = insideWorker;
    setInsideWorker(null);
    // Back where you came from: the row you opened, when it is still drawn.
    // From the agents rail, focus stays on the rail.
    window.requestAnimationFrame(() => {
      if (!left || keepFocus) return;
      const row = panelRef.current?.querySelector<HTMLElement>(`[data-worker-row="${CSS.escape(left)}"]`);
      row?.focus({ preventScroll: true });
    });
  }, [insideWorker]);
  // The agents rail: on the chat's left edge whenever the chat has workers,
  // in Main and inside a worker alike. A direct pass's worker is the one
  // doing Cora's own turn, so it is never listed (DESIGN.md, "Direct chats");
  // a chat with only those has no rail and no worker count either.
  const hasWorkers = useMemo(() => (activeRun ? railWorkers(activeRun).length > 0 : false), [activeRun]);
  // The bar's Back passes its click event: never read it as keepFocus.
  const leaveBack = useCallback(() => leaveWorker(false), [leaveWorker]);
  const leaveFromRail = useCallback(() => {
    if (inside) leaveWorker(true);
  }, [inside, leaveWorker]);
  const showRail = hasWorkers && chatView === "chat" && activeRun !== null && !isUnstartedChatRun(activeRun);
  const mountWhiteboard = whiteboardOpened || chatView === "whiteboard";
  useEffect(() => {
    if (chatView === "whiteboard") setWhiteboardOpened(true);
  }, [chatView]);

  // Mod+F opens find in the visible chat when focus is inside this panel, or
  // nowhere and the chat was the last thing clicked (find/find-router.ts
  // decides). Documents and terminals elsewhere keep their own find.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [findRequest, setFindRequest] = useState(0);
  const canFind =
    chatView === "chat" && activeRun !== null && !isUnstartedChatRun(activeRun) && insideWorker === null;
  useEffect(() => {
    if (suspendGlobalEvents || !canFind) return;
    return registerFindTarget({
      root: () => panelRef.current,
      eligible: () => isShown(panelRef.current),
      primary: () => false,
      open: () => setFindRequest((value) => value + 1),
    });
  }, [suspendGlobalEvents, canFind]);
  // A new chat starts in the normal conversation view. Terminal-view state
  // should not leak between runs because their PTYs are run-scoped. When the
  // parent owns chatView, the parent is also responsible for the reset —
  // re-applying it here would race with the parent.
  useEffect(() => {
    if (!usingHoistedChatView) setLocalChatView("chat");
  }, [activeRun?.id, usingHoistedChatView]);

  // The Cora Board sub-view. Per-chat: each run owns its board (a draft chat
  // shows an empty local board whose first card mints the run). Unlike the
  // chat/terminal/whiteboard layers (kept mounted + visibility-hidden to
  // preserve in-flight DOM state), the board mounts only while actually on
  // screen: its whole state lives on the run in main, so a remount rehydrates
  // fully — and conditional mounting keeps exactly one live board:changed
  // subscription (the visible instance's); hidden retained chat panels hold
  // none and never re-sync.
  const boardSurface =
    chatView === "board" && workspace && suspendGlobalEvents !== true ? (
      <Suspense fallback={null}>
        <BoardView
          // Keyed by run (or the workspace's draft slot) so a chat switch can
          // never bleed one board's optimistic write-chain state into
          // another's — and so draft promotion remounts onto the new run.
          key={activeRun ? `run:${activeRun.id}` : `draft:${workspace.id}`}
          run={activeRun}
          workspaceCwd={workspace.cwd}
          active
          onOpenCardRun={onOpenBoardCardRun ?? noopOpenCardRun}
          onOpenWorkerTerminal={onOpenBoardWorkerTerminal ?? noopOpenWorkerTerminal}
          onCreateBoardRun={onCreateBoardRun ?? noopCreateBoardRun}
          onOpenChat={() => setChatView("chat")}
        />
      </Suspense>
    ) : null;

  return (
    <div
      ref={panelRef}
      data-testid="cora-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        overflow: "hidden",
        background: "var(--panel)",
        fontFamily: "var(--font-sans)",
      }}
    >
      <SectionHeader
        label="Cora"
        glyph={<SparkMark size={13} />}
        collapsed={collapsed}
        onToggleCollapse={onToggleCollapse}
        collapsible={collapsible}
        {...headerDrag}
        compactLead
        hideLabel={Boolean(activeRun?.title)}
        meta={activeRun ? <HeaderMeta run={activeRun} /> : null}
        actions={
          activeRun || onSelectChat ? (
            <>
              {/* Beside history, away from the title: next to the status pill
                  a copy glyph read as "copy this title". */}
              {activeRun ? <RunIdChip runId={activeRun.id} compact hoverLabel="Copy run id" /> : null}
              {onSelectChat ? (
                <ChatHistoryButton
                  runs={runs}
                  activeRunId={activeRun?.id ?? null}
                  onSelect={onSelectChat}
                  onDelete={onDeleteChat}
                />
              ) : null}
            </>
          ) : null
        }
      />
      {!collapsed && (
        <>
          {error && <ErrorBar message={error} onDismiss={onDismissError} />}
          {/* The conversation and its composer, with room for a worker view
              to cover both: Main keeps its exact layout underneath, so its
              scroll position is still where it was when you come back. */}
          <div style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
          {showRail && activeRun && (
            // Holds the strip's 32 px while its chunk loads, so the chat
            // never shifts sideways when the rail arrives.
            <Suspense fallback={<div aria-hidden style={{ flex: "0 0 32px" }} />}>
              <AgentsRail
                // A run switch starts the rail fresh: no list or tooltip
                // carried over from another chat.
                key={activeRun.id}
                run={activeRun}
                insideId={inside ? insideWorker : null}
                mainGlyph={<SparkMark size={11} />}
                onOpenWorker={setInsideWorker}
                onOpenMain={leaveFromRail}
                suspended={suspendGlobalEvents === true}
              />
            </Suspense>
          )}
          <div style={{ position: "relative", flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {activeRun ? (
            // Both views stack absolutely so each ALWAYS has real
            // dimensions, even when "hidden". xterm's fit-addon measures
            // its container at mount and on every ResizeObserver fire — if
            // the container were display:none (or render-conditional, like
            // the post-2d63dca origin/main version) the measurements would
            // be 0 and CC's Ink REPL would render into a tiny dead frame
            // in the top-left, then need a re-fit + pty.resize round-trip
            // on tab switch. On Windows ConPTY absorbs this; on macOS/Linux
            // POSIX PTYs leave the chat Terminal sub-tab mostly black
            // until orchestration produces enough output to redraw the
            // alt-screen frame. Stacking with visibility keeps both at
            // full size at all times — this matches Codara's original (pre-
            // 2d63dca) layout that worked cross-platform.
            <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  flexDirection: "column",
                  // Inherit (undefined) when active, never an explicit
                  // "visible"/"auto": visibility and pointer-events are
                  // child-overridable, so an explicit value here would defeat
                  // ChatStack's hidden wrapper and paint/hit-test this
                  // retained panel over the active workspace's Cora.
                  visibility: chatView === "chat" && !inside ? undefined : "hidden",
                  pointerEvents: chatView === "chat" && !inside ? undefined : "none",
                }}
                aria-hidden={inside || undefined}
                // React 18 has no inert prop yet; the attribute keeps Main's
                // rows out of the tab order while a worker covers them.
                {...(inside ? ({ inert: "" } as Record<string, string>) : {})}
              >
                {isUnstartedChatRun(activeRun) ? (
                  // A run minted by the board's draft promotion (or a bare
                  // createRun) that has never had a conversation: keep showing
                  // the welcome so the Chat pill reads like the draft it
                  // replaced. The composer below routes the first send into
                  // THIS run (see ChatComposer's unstarted-run branch).
                  <WelcomeState workspace={workspace} />
                ) : (
                  <ChatConversation
                    key={`conversation:${activeRun.id}`}
                    run={activeRun}
                    cwd={workspace?.cwd ?? null}
                    onOpenWorker={setInsideWorker}
                    findRequest={findRequest}
                  />
                )}
              </div>
              {mountWhiteboard && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    visibility: chatView === "whiteboard" ? undefined : "hidden",
                    pointerEvents: chatView === "whiteboard" ? undefined : "none",
                  }}
                  aria-hidden={chatView !== "whiteboard"}
                >
                  <Suspense fallback={null}>
                    <CoraWhiteboardSurface
                      // Keyed like ChatConversation: the canvas holds optimistic
                      // board state, and reusing the instance across runs could
                      // persist run A's board into run B.
                      key={activeRun.id}
                      run={activeRun}
                      workspacePath={workspace?.cwd}
                      visible={chatView === "whiteboard" && suspendGlobalEvents !== true}
                      onAskCora={(prompt) => {
                        setChatView("chat");
                        window.requestAnimationFrame(() => {
                          window.dispatchEvent(
                            new CustomEvent("spark:prefill-composer", {
                              detail: { text: prompt, replace: true },
                            }),
                          );
                          window.dispatchEvent(new Event("spark:focus-composer"));
                        });
                      }}
                    />
                  </Suspense>
                </div>
              )}
              {boardSurface && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {boardSurface}
                </div>
              )}
            </div>
          ) : boardSurface ? (
            // Draft chat (no run yet) showing its empty board — e.g. the
            // board.open chord landing in a workspace with no chats. The first
            // card mutation mints the run, so render it instead of the
            // welcome state.
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
              }}
            >
              {boardSurface}
            </div>
          ) : workspace?.copyBranch ? (
            <CopyBranchWelcome copyBranch={workspace.copyBranch} />
          ) : (
            <WelcomeState workspace={workspace} />
          )}
          {/* Keep the composer MOUNTED and hide it with display:none when the
              Terminal sub-view is active, instead of render-conditionally
              unmounting it. Unmounting silently discarded the half-typed draft,
              pasted images, file references, and the tokensUsed accumulator
              (the ContextPill is rebuilt only from live usage events and can't
              be recovered). This matches the visibility-stacking the two views
              above use to preserve exactly this kind of in-flight state. The
              composer's window-level listeners (focus shortcut, prefill,
              chat.usage accumulation) are run-scoped and intentionally keep
              running while hidden so the token total stays accurate; none of
              them act on visible UI, so there's nothing to gate. */}
          <div
            style={{
              display: chatView === "chat" ? "contents" : "none",
              visibility: inside ? "hidden" : undefined,
            }}
            aria-hidden={inside || undefined}
            {...(inside ? ({ inert: "" } as Record<string, string>) : {})}
          >
            <ChatComposer
              key={`composer:${activeRun?.id ?? "new-chat"}`}
              run={activeRun}
              cwd={workspace?.cwd ?? null}
              draftKey={composerDraftKey}
              suspendGlobalEvents={suspendGlobalEvents}
              // Only block input when there's genuinely nothing to send to:
              // no workspace AND no active run. A follow-up to an existing run
              // goes through addRunMessage({runId}) and needs no workspace, so
              // an open chat must stay typeable even if `workspace` momentarily
              // resolves to null (e.g. a transient activeWorkspace gap after
              // deleting another run from history). Only the draft/new-chat
              // path (run === null) truly requires a workspace to start.
              disabled={!workspace && !activeRun}
              // A direct chat shows its turn's work in the conversation, so
              // the composer does not count its worker either.
              workersOnRail={showRail || !hasWorkers}
              onStartChat={onStartChat}
              onForcePauseRun={onForcePauseRun}
            />
          </div>
          {inside && insideWorker && activeRun && (
            <Suspense fallback={null}>
              <WorkerView
                run={activeRun}
                workerId={insideWorker}
                onBack={leaveBack}
                onSelectWorker={setInsideWorker}
                onAskCora={(text) => {
                  setInsideWorker(null);
                  window.requestAnimationFrame(() => {
                    window.dispatchEvent(
                      new CustomEvent("spark:prefill-composer", { detail: { text, prepend: true } }),
                    );
                    window.dispatchEvent(new Event("spark:focus-composer"));
                  });
                }}
              />
            </Suspense>
          )}
          </div>
          </div>
        </>
      )}
    </div>
  );
}

export default React.memo(ChatPanel);

function HeaderMeta({ run }: { run: RunState }) {
  // Title, status and cost share one row to keep the SectionHeader compact.
  // The title is the only member that gives way: the status and cost pills
  // hold their width in every run state. The copy-id button lives with the
  // header actions, where it stays reachable exactly when a user hits trouble
  // and wants to share it (run-msa0s2t6-sz26w1). A paused run's park reason is
  // a whole sentence; it lives in the pill's tooltip and in the conversation,
  // never in this row.
  return (
    <span className="cora-header-meta">
      {run.title ? (
        <span className="cora-header-meta__title" title={run.title}>
          {run.title}
        </span>
      ) : null}
      <StatusMeta run={run} />
      <CostPill run={run} />
    </span>
  );
}

// History popover: lists every persisted chat for this workspace, newest
// first, so the user can jump back into an old one. Clicking a row calls
// onSelect(runId) — the OrchestrationSidebar wires that to handleSelectRun,
// which both swaps the active chat AND opens (or focuses) its tab in the
// top strip. Resume happens implicitly: typing into the composer of the
// reopened chat invokes resumeRun on the next turn.
// Exported for the Automations Hub's loom-assistant chat, which reuses the
// same button/popover to switch between past architect sessions.
export function ChatHistoryButton({
  runs,
  activeRunId,
  onSelect,
  onDelete,
}: {
  runs: RunState[];
  activeRunId: string | null;
  onSelect: (runId: string) => void;
  onDelete?: (runId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [pressed, setPressed] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  // Anchor rect measured at open time; the popover renders through a body
  // portal so no ancestor stacking context (SectionHeader's z-index, the
  // whiteboard surface layers) can paint over it.
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);

  // Close on outside click or Escape — same pattern as TabBar's "+" picker.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const node = wrapperRef.current;
      if (node && e.target instanceof Node && node.contains(e.target)) return;
      if (popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const sortedRuns = useMemo(() => {
    const score = (run: RunState) => {
      const candidate = run.updatedAt ?? run.completedAt ?? run.createdAt;
      const t = candidate ? Date.parse(candidate) : NaN;
      return Number.isFinite(t) ? t : 0;
    };
    return [...runs].sort((a, b) => score(b) - score(a));
  }, [runs]);

  return (
    <div ref={wrapperRef} style={{ position: "relative", display: "inline-flex" }}>
      <button
        type="button"
        onClick={() => {
          const rect = wrapperRef.current?.getBoundingClientRect();
          setAnchor(rect ? { top: rect.bottom + 4, right: Math.max(8, window.innerWidth - rect.right) } : null);
          setOpen((v) => !v);
        }}
        title="Chat history"
        aria-label="Open chat history"
        aria-expanded={open}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => {
          setHover(false);
          setPressed(false);
        }}
        onMouseDown={() => setPressed(true)}
        onMouseUp={() => setPressed(false)}
        style={{
          appearance: "none",
          width: 22,
          height: 22,
          border: "none",
          borderRadius: "var(--radius-control, 7px)",
          // No inline box-shadow, so the global :focus-visible ring renders.
          background: open
            ? "var(--accent-soft)"
            : pressed
              ? "var(--press, color-mix(in oklab, var(--ink) 12%, transparent))"
              : hover
                ? "var(--hover-strong)"
                : "transparent",
          color: open ? "var(--accent-text)" : hover ? "var(--ink)" : "var(--ink-dim)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 0,
          cursor: "default",
          transition:
            "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
        }}
      >
        <HistoryIcon size={12} />
      </button>
      {open && anchor && createPortal(
        <ChatHistoryPopover
          popRef={popoverRef}
          anchor={anchor}
          runs={sortedRuns}
          activeRunId={activeRunId}
          onPick={(id) => {
            setOpen(false);
            onSelect(id);
          }}
          onDelete={onDelete}
        />,
        document.body,
      )}
    </div>
  );
}

function ChatHistoryPopover({
  popRef,
  anchor,
  runs,
  activeRunId,
  onPick,
  onDelete,
}: {
  popRef: React.MutableRefObject<HTMLDivElement | null>;
  anchor: { top: number; right: number };
  runs: RunState[];
  activeRunId: string | null;
  onPick: (runId: string) => void;
  onDelete?: (runId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const matches = useMemo(() => filterChatHistory(runs, query), [runs, query]);
  return (
    <div
      ref={(node) => { popRef.current = node; }}
      role="listbox"
      aria-label="Recent chats"
      className="spark-menu"
      style={{
        position: "fixed",
        top: anchor.top,
        right: anchor.right,
        zIndex: 1000,
        width: 300,
        maxHeight: "min(50vh, 420px)",
        overflowY: "auto",
        padding: 4,
      }}
    >
      <div className="spark-eyebrow" style={{ padding: "6px 8px 5px" }}>
        Recent chats
      </div>
      {runs.length > 0 ? (
        <div style={{ padding: "0 4px 4px" }}>
          <input
            autoFocus
            type="search"
            className="spark-input"
            aria-label="Search chats"
            placeholder="Search titles and messages"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && matches.length > 0) {
                event.preventDefault();
                onPick(matches[0].run.id);
              }
            }}
            style={{ width: "100%", boxSizing: "border-box", height: 26, fontSize: 12 }}
          />
        </div>
      ) : null}
      {runs.length === 0 ? (
        <div className="spark-empty" style={{ minHeight: 0, padding: "18px 8px" }}>
          <div className="spark-eyebrow">No chats yet</div>
          <div className="spark-empty__body">Start one below to see it here.</div>
        </div>
      ) : matches.length === 0 ? (
        <div className="spark-empty__body" style={{ padding: "12px 8px", color: "var(--muted)" }}>
          No chat mentions "{query.trim()}".
        </div>
      ) : (
        matches.map(({ run, snippet }) => (
          <ChatHistoryRow
            key={run.id}
            run={run}
            snippet={snippet}
            active={run.id === activeRunId}
            onClick={() => onPick(run.id)}
            onDelete={onDelete}
          />
        ))
      )}
    </div>
  );
}

function ChatHistoryRow({
  run,
  snippet,
  active,
  onClick,
  onDelete,
}: {
  run: RunState;
  /** The message text a search matched, when the title did not. */
  snippet?: string;
  active: boolean;
  onClick: () => void;
  onDelete?: (runId: string) => void;
}) {
  const [hover, setHover] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [focusRing, setFocusRing] = useState(false);
  const status = describeRunStatus(run);
  const dotColor = statusToneColor(status.tone);
  const ts = run.updatedAt ?? run.completedAt ?? run.createdAt;
  const relTime = ts ? formatRelativeTime(ts) : "";
  // No native confirm dialog — the DeleteChatButton arms on the first click
  // and only deletes on the second (in-app "double-click to delete"), so this
  // just performs the actual removal once confirmed.
  const confirmDelete = () => {
    onDelete?.(run.id);
  };
  return (
    <div
      role="option"
      aria-selected={active}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setPressed(false);
      }}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      onFocus={(e) => setFocusRing(e.currentTarget.matches(":focus-visible"))}
      onBlur={() => setFocusRing(false)}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "stretch",
        gap: 3,
        width: "100%",
        padding: "7px 8px",
        background: active
          ? "var(--accent-soft)"
          : pressed
            ? "var(--press, color-mix(in oklab, var(--ink) 12%, transparent))"
            : hover
              ? "var(--hover)"
              : "transparent",
        border: active
          ? "1px solid var(--accent-edge)"
          : "1px solid transparent",
        // Selection collapses to two cues: an accent-edge border + the soft
        // --lift-hi (not the 4-layer accent-soft + border + shadow-glow halo).
        // outline:none would strip the keyboard ring, so we compose
        // --focus-ring back in on :focus-visible.
        boxShadow: focusRing
          ? "var(--focus-ring)"
          : active
            ? "var(--lift-hi)"
            : "none",
        borderRadius: "var(--radius-control, 7px)",
        textAlign: "left",
        cursor: "default",
        color: "var(--ink)",
        outline: "none",
        boxSizing: "border-box",
        transition:
          "background var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          minWidth: 0,
        }}
      >
        <span
          aria-hidden
          style={{
            width: 6,
            height: 6,
            borderRadius: 999,
            background: dotColor,
            flex: "0 0 6px",
            animation:
              status.tone === "live" ? "spark-pulse 1.3s ease-in-out infinite" : undefined,
          }}
        />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 12,
            color: active ? "var(--accent-text)" : "var(--ink)",
          }}
        >
          {run.title || "Untitled chat"}
        </span>
        {relTime && (
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 10,
              color: "var(--muted)",
              flex: "0 0 auto",
            }}
          >
            {relTime}
          </span>
        )}
        {onDelete && <DeleteChatButton visible={hover} onConfirm={confirmDelete} />}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
        }}
      >
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 11,
            color: "var(--muted)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          <span style={{ color: "var(--ink-dim)" }}>{status.label}</span>
          {status.detail ? ` · ${status.detail}` : ""}
        </span>
        <RunIdChip runId={run.id} compact />
      </div>
      {snippet ? (
        <div
          style={{
            paddingLeft: 12,
            fontSize: 11,
            lineHeight: 1.4,
            color: "var(--ink-dim)",
            overflow: "hidden",
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
          }}
        >
          {snippet}
        </div>
      ) : null}
    </div>
  );
}

// In-app delete confirmation (no native OS dialog). First click arms the
// button — it turns red and reads "Delete?"; a second click within a few
// seconds performs the delete. Moving the pointer away or waiting disarms it,
// so an accidental single click never destroys anything.
function DeleteChatButton({
  visible,
  onConfirm,
}: {
  visible: boolean;
  onConfirm: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [armed, setArmed] = useState(false);
  const disarmTimer = useRef<number | null>(null);

  // Auto-disarm so a half-finished delete doesn't stay primed indefinitely.
  useEffect(() => {
    if (!armed) return;
    disarmTimer.current = window.setTimeout(() => setArmed(false), 2600);
    return () => {
      if (disarmTimer.current !== null) window.clearTimeout(disarmTimer.current);
    };
  }, [armed]);

  const handleClick = (e: React.MouseEvent) => {
    // Never let the row's onClick (which opens the chat) fire from here.
    e.stopPropagation();
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    onConfirm();
  };

  // Stay interactive while armed even if the row hover ended, so the second
  // (confirm) click is always reachable.
  const shown = visible || armed;
  return (
    <button
      type="button"
      title={armed ? "Click again to delete permanently" : "Delete chat"}
      aria-label={armed ? "Confirm delete chat" : "Delete chat"}
      onClick={handleClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setArmed(false);
      }}
      style={{
        appearance: "none",
        // width/padding flip only on the armed confirmation toggle (a
        // deliberate state, not hover/focus) so the disclosure never reflows
        // on pointer movement.
        width: armed ? "auto" : 18,
        height: 18,
        border: "none",
        borderRadius: "var(--radius-control, 7px)",
        background: armed
          ? "var(--danger)"
          : hover
            ? "var(--danger-soft)"
            : "transparent",
        color: armed ? "var(--accent-ink)" : hover ? "var(--danger)" : "var(--muted)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        padding: armed ? "0 6px" : 0,
        fontSize: 10,
        fontWeight: 600,
        whiteSpace: "nowrap",
        // No inline box-shadow, so the global :focus-visible ring renders.
        cursor: "default",
        flex: "0 0 auto",
        opacity: shown ? 1 : 0,
        transition:
          "opacity 120ms ease, background 120ms ease, color 120ms ease",
        pointerEvents: shown ? "auto" : "none",
      }}
    >
      {armed ? "Delete?" : <CloseIcon size={11} />}
    </button>
  );
}

// Compact "5m / 3h / 2d / 1w" formatter for the history popover. We pick the
// largest unit that fits and drop everything below so the timestamp stays
// glanceable in a tight row.
function formatRelativeTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const diffMs = Date.now() - t;
  if (diffMs < 0) return "now";
  const sec = Math.floor(diffMs / 1000);
  if (sec < 45) return "now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d`;
  const wk = Math.floor(day / 7);
  if (wk < 5) return `${wk}w`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo`;
  const yr = Math.floor(day / 365);
  return `${yr}y`;
}

function StatusMeta({ run }: { run: RunState }) {
  const status = describeRunStatus(run);
  // A run parked on a failed turn is paused, but the reason is a failure the
  // user has to act on; the calm info tone undersold it next to the error
  // card below.
  const color = retryableFailedCallId(run) ? "var(--warn)" : statusToneColor(status.tone);
  return (
    <span
      className="cora-status-pill"
      data-tone={status.tone}
      title={status.detail ? `${status.label} · ${status.detail}` : status.label}
      style={{ "--cora-status-color": color } as React.CSSProperties}
    >
      <span aria-hidden className="cora-status-pill__dot" />
      {status.label}
    </span>
  );
}

// Cost for this run: catalog-priced usage on OPENROUTER MODELS ONLY. That is
// the pill's whole point: subscription models (Claude, Codex, Grok families)
// bill the plan the user already pays for, so catalog-pricing their tokens
// into a "$" pill reads as money that will never be charged. pi-ai prices
// every catalog model, so without this gate a gpt-5.6-sol chat lit the pill
// up too. The rule mirrors the main process (piProviderForModel): a model is
// OpenRouter when it carries a vendor slash and no first-party family prefix.
// Manager turns contribute SparkCall.costUsd, sub-agent attempts contribute
// attempt.costUsd filtered the same way. OpenRouter worker attempts fall back
// to Codara's per-model rate table when the provider omits a cost block;
// generic whole-run placeholder estimates (estimatedWorkerCostUsd) stay
// excluded. While a turn streams the pill folds in live chat.usage cost events
// so the number ticks up as the turn runs, then hands over to the
// persisted record once the snapshot lands. Hidden until OpenRouter spend
// exists. This is still an estimate based on the provider catalog; the final
// OpenRouter invoice remains authoritative.

function CostPill({ run }: { run: RunState }) {
  // Turn-cumulative estimated cost per in-flight SparkCall, from live
  // chat.usage events. Keyed by call so a finished call's persisted costUsd
  // replaces (never doubles) its live value via the max() below.
  const [liveCostByCall, setLiveCostByCall] = useState<Map<string, number>>(() => new Map());
  const sparkCallsRef = useRef(run.sparkCalls);
  sparkCallsRef.current = run.sparkCalls;

  // Keep the event subscriber stable for the life of the chat. Snapshot
  // updates arrive throughout a turn; rebuilding the subscriber and clearing
  // its map on every SparkCall update made the live pill flicker back to zero.
  useEffect(() => {
    setLiveCostByCall((prev) => {
      let next: Map<string, number> | null = null;
      for (const call of run.sparkCalls ?? []) {
        if (isOpenRouterModelId(call.model) || !prev.has(call.id)) continue;
        next ??= new Map(prev);
        next.delete(call.id);
      }
      return next ?? prev;
    });
  }, [run.sparkCalls]);

  useEffect(() => {
    const runId = run.id;
    // Chat switch: the accumulator is per chat, so stale call ids from the
    // previous conversation must not bleed into this one's total.
    setLiveCostByCall(new Map());
    const off = window.spark.orchestration.onEvent((event) => {
      if (event.runId !== runId || event.type !== "chat.usage" || !event.sparkCallId) return;
      // The main process emits cost only for OpenRouter sessions. If the
      // SparkCall snapshot has already arrived, retain a second defensive
      // model gate; otherwise accept the source-gated event immediately so
      // the pill can tick before the next snapshot flush.
      const call = sparkCallsRef.current?.find((entry) => entry.id === event.sparkCallId);
      if (call && !isOpenRouterModelId(call.model)) return;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const cost =
        typeof payload.costUsd === "number" && Number.isFinite(payload.costUsd) && payload.costUsd > 0
          ? payload.costUsd
          : 0;
      if (cost <= 0) return;
      const callId = event.sparkCallId;
      setLiveCostByCall((prev) => {
        if (prev.get(callId) === cost) return prev;
        const next = new Map(prev);
        next.set(callId, cost);
        return next;
      });
    });
    return off;
  }, [run.id]);

  const managerCost = useMemo(() => {
    let total = 0;
    const persistedIds = new Set<string>();
    for (const call of run.sparkCalls ?? []) {
      if (!isOpenRouterModelId(call.model)) continue;
      persistedIds.add(call.id);
      const persisted = typeof call.costUsd === "number" && Number.isFinite(call.costUsd)
        ? call.costUsd
        : 0;
      // max(): while the call runs only the live value exists; after settle
      // the persisted one is authoritative and equal or larger (recovery
      // backfill may have folded in spend the live stream never reported).
      total += Math.max(persisted, liveCostByCall.get(call.id) ?? 0);
    }
    // A call whose SparkCall record has not reached this snapshot yet (the
    // event always names a started call, but snapshots lag the journal).
    for (const [callId, cost] of liveCostByCall) {
      if (!persistedIds.has(callId)) total += cost;
    }
    return total;
  }, [run.sparkCalls, liveCostByCall]);

  // Worker spend mirrors the main process's provider-priced rollup (any attempt
  // with a finite costUsd counts) narrowed to OpenRouter models via the
  // attempt's own resolved model.
  const workerCost = (run.workerAttempts ?? []).reduce((total, attempt) => {
    if (!isOpenRouterModelId(attempt.model)) return total;
    const cost = typeof attempt.costUsd === "number" && Number.isFinite(attempt.costUsd)
      ? attempt.costUsd
      : 0;
    return total + cost;
  }, 0);
  const total = managerCost + workerCost;
  if (!(total > 0)) return null;

  const parts = [
    managerCost > 0 ? `Cora turns $${formatCostUsd(managerCost, { stripDollar: true })}` : null,
    workerCost > 0 ? `sub-agents $${formatCostUsd(workerCost, { stripDollar: true })}` : null,
  ].filter(Boolean);
  const title = `Estimated OpenRouter usage for this chat: $${formatCostUsd(total, { stripDollar: true })} (${parts.join(" · ")}). Only OpenRouter models count; subscription models run on your plan. Calculated from per-request catalog rates; the final OpenRouter bill may differ.`;
  return (
    <span
      title={title}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 2,
        height: 20,
        padding: "0 8px",
        borderRadius: 999,
        border: "1px solid var(--rule-soft)",
        background: "transparent",
        color: "var(--ink-dim)",
        fontFamily: "var(--font-sans)",
        fontSize: 11,
        fontWeight: 500,
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        // Never the member that gives way when the title is long.
        flex: "0 0 auto",
      }}
    >
      <span aria-hidden style={{ color: "var(--muted)" }}>$</span>
      <span>{formatCostUsd(total, { stripDollar: true })}</span>
    </span>
  );
}

// Cost is sub-cent for cheap models and tens of dollars for big runs, so a
// single fixed precision feels wrong. The pill renders 2 decimals once a run
// crosses 1¢ and 4 decimals below, so users see real activity even on the
// cheapest models.
function formatCostUsd(value: number, opts: { stripDollar?: boolean } = {}): string {
  const abs = Math.abs(value);
  let formatted: string;
  if (abs >= 0.01) formatted = value.toFixed(2);
  else if (abs >= 0.0001) formatted = value.toFixed(4);
  else if (abs > 0) formatted = "<0.0001";
  else formatted = "0.00";
  if (opts.stripDollar) return formatted;
  return formatted.startsWith("<") ? `<$0.0001` : `$${formatted}`;
}



const PROJECT_STARTERS = [
  {
    label: "Understand",
    title: "Map this project",
    body: "Architecture, entry points, workflows, and the best place to start.",
    prompt:
      "Map this project for me. Explain its architecture, main entry points, important workflows, and the highest-leverage place to start working.",
  },
  {
    label: "Build",
    title: "Create a feature",
    body: "Turn an idea into a scoped plan and verified implementation.",
    prompt: "Help me design and build this feature in the current project: ",
  },
  {
    label: "Fix",
    title: "Investigate a bug",
    body: "Reproduce it, find the cause, fix it, and protect it with tests.",
    prompt: "Investigate and fix this bug in the current project: ",
  },
  {
    label: "Improve",
    title: "Audit project health",
    body: "Find the most important reliability, UX, and testing gaps.",
    prompt:
      "Audit this project for the highest-impact reliability bugs, UX problems, and missing tests. Prioritize the findings, then fix the most important verified issues.",
  },
] as const;

function WelcomeState({ workspace }: { workspace: Workspace | null }) {
  const accounts = useCoraAccountReadiness();
  // Only a settled read that found nothing claims "no account": an unreadable
  // status keeps the welcome as it was rather than nagging on a guess, and an
  // OpenRouter setup already runs Cora without a subscription.
  const needsAccount = needsCoraAccount(accounts);
  const prefill = (text: string) => {
    // A starter frames the task; it must not wipe a half-typed description.
    window.dispatchEvent(
      new CustomEvent("spark:prefill-composer", {
        detail: { text, prepend: true },
      }),
    );
  };
  return (
    <div className="cora-welcome">
      <div className="cora-welcome__copy">
        <div className="cora-welcome__title">Work with Cora on this project</div>
        <div className="cora-welcome__body">
          Ask a question or describe an outcome. Cora can inspect the project,
          plan the work, coordinate Claude and Codex, and verify the result.
        </div>
      </div>
      {workspace && (
        <div className="cora-welcome__project" title={workspace.cwd}>
          <span
            aria-hidden
            className="cora-welcome__project-dot"
            style={{ background: workspace.color || "var(--accent)" }}
          />
          <span className="cora-welcome__project-name">{workspace.name}</span>
          <span className="cora-welcome__project-path">{workspace.cwd}</span>
        </div>
      )}
      {needsAccount && (
        <div className="cora-welcome__connect" role="status">
          <div className="cora-welcome__connect-copy">
            <strong>Connect an account to start</strong>
            <span>
              {accounts.runtimeMissing
                ? "Cora runs on Pi with your Claude, ChatGPT or Grok subscription. Install Pi and sign in once in Settings > Agents."
                : "Cora runs on your Claude, ChatGPT or Grok subscription. Sign in once in Settings > Agents."}
            </span>
          </div>
          <button type="button" className="cora-failure-action" onClick={openAccountsSettings}>
            {accounts.runtimeMissing ? "Install Pi" : "Connect an account"}
          </button>
        </div>
      )}
      <div className="cora-welcome__starters" aria-label="Suggested ways to start">
        {PROJECT_STARTERS.map((starter) => (
          <button
            key={starter.title}
            type="button"
            className="cora-starter"
            title={starter.body}
            onClick={() => prefill(starter.prompt)}
          >
            {starter.title}
          </button>
        ))}
      </div>
      {/* The door to Automations, doubling as the live cue while one runs. */}
      {workspace && <WelcomeAutomations workspaceId={workspace.id} />}
    </div>
  );
}

function ErrorBar({ message, onDismiss }: { message: string; onDismiss?: () => void }) {
  return (
    <div
      role="alert"
      style={{
        flex: "0 0 auto",
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        padding: "7px 12px",
        background: "var(--danger-soft)",
        borderBottom: "1px solid color-mix(in oklch, var(--danger) 30%, transparent)",
        color: "var(--danger)",
        fontSize: 11,
        lineHeight: 1.4,
      }}
    >
      <span style={{ flex: "1 1 auto", minWidth: 0 }}>{message}</span>
      {onDismiss ? <DismissErrorButton onClick={onDismiss} /> : null}
    </div>
  );
}


function SparkMark({ size = 13 }: { size?: number }) {
  return (
    <span aria-hidden style={{ display: "inline-flex", color: "var(--accent-text)" }}>
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        <path
          d="M8 1.25L9.35 6.05L14.15 7.4L9.35 8.75L8 13.55L6.65 8.75L1.85 7.4L6.65 6.05L8 1.25Z"
          fill="currentColor"
        />
      </svg>
    </span>
  );
}
