import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BoardCard, RunState, Workspace } from "@shared/types";
import ChatConversation from "../components/chat/ChatConversation";
import RunIdChip from "../components/RunIdChip";
import { isShown, registerFindTarget } from "../components/find/find-router";
import { isDraftChatTabId } from "./useTabs";
import type { ChatTab, ChatTabView, Tab, TabId } from "./types";
import type { CoraView } from "../components/chat/cora-view";
import { ChatPlaceContext, type ChatPlaceMemory } from "../components/chat/chat-place";
import type { DockRef } from "./dock";
import {
  DOCK_CONTENT_Z,
  getDockVersion,
  peekDockPlacementSnapshot,
  registerDockElement,
  subscribeDockChanges,
} from "./dockGeometry";

const BoardView = React.lazy(() => import("../components/board/BoardView"));
const Whiteboard = React.lazy(() => import("../components/chat/CoraWhiteboard"));

interface Props {
  tabs: Tab[];
  activeId: TabId | null;
  workspace: Workspace | null;
  // Which workspace `tabs`/`activeId` belong to. During a workspace switch the
  // tab store lags `workspace` by one render, so retention must not mix the
  // entering workspace's id with the leaving workspace's tabs.
  tabsWorkspaceId: string | null;
  validWorkspaceIds: ReadonlySet<string>;
  // A chat docked into a terminal tab's split grid is positioned by that grid
  // instead of filling the workbench (see dockGeometry.ts).
  dockIndex: ReadonlyMap<TabId, DockRef>;
  // The chat's own sub-navigation (Chat / Kanban / Runs / Terminal), rendered
  // above the panel for the DOCKED chat only. The workbench-level strip keys
  // off the active tab, which a docked chat never is, so it has to travel into
  // the cell with the surface it belongs to. Built by App (which owns every
  // input it needs) and passed through as a node.
  dockedStrip?: React.ReactNode;
  runs: RunState[];
  runsWorkspaceId: string | null;
  chatView: CoraView;
  onOpenBoardCardRun: (runId: string) => void;
  // "Open terminal" on a board card with a worker (App's worker-pane focus).
  // Returns false when no pane could be focused (worker gone after restart).
  onOpenBoardWorkerTerminal: (workerTaskId: string) => boolean;
  // First card mutation on a draft chat's board (App's draft-promotion path).
  onCreateBoardRun: (cards: BoardCard[]) => Promise<void>;
  onRunSnapshot: (
    run: RunState,
    options?: { select?: boolean; focusRuns?: boolean },
  ) => void;
  // Records where a chat was left on its tab (useTabs.setChatTabView).
  onSaveChatView: (workspaceId: string, tabId: TabId, patch: Partial<ChatTabView>) => void;
}

function ChatStack({
  tabs,
  activeId,
  workspace,
  tabsWorkspaceId,
  validWorkspaceIds,
  dockIndex,
  dockedStrip,
  runs,
  runsWorkspaceId,
  chatView,
  onOpenBoardCardRun,
  onOpenBoardWorkerTerminal,
  onCreateBoardRun,
  onRunSnapshot,
  onSaveChatView,
}: Props) {
  const chatTabs = useMemo(
    () => tabs.filter((tab): tab is ChatTab => tab.kind === "chat"),
    [tabs],
  );
  // Read at mount and written at unmount, so through refs: the memory object
  // a chat holds stays the same while the tabs around it change.
  const chatTabsRef = useRef(chatTabs);
  chatTabsRef.current = chatTabs;
  const saveChatViewRef = useRef(onSaveChatView);
  saveChatViewRef.current = onSaveChatView;
  const placeMemories = useRef(new Map<string, ChatPlaceMemory>());
  const getPlaceMemory = (key: string, workspaceId: string, tabId: TabId): ChatPlaceMemory => {
    let memory = placeMemories.current.get(key);
    if (!memory) {
      memory = {
        read: () => chatTabsRef.current.find((tab) => tab.id === tabId)?.view,
        save: (patch) => saveChatViewRef.current(workspaceId, tabId, patch),
      };
      placeMemories.current.set(key, memory);
    }
    return memory;
  };
  // Re-render when a docked cell's shown-state flips (one subscription for the
  // whole stack — hooks can't be called per entry below).
  useSyncExternalStore(subscribeDockChanges, getDockVersion, getDockVersion);

  // Stable per-tab callback refs so registering doesn't re-run every render.
  const dockRefs = useRef(new Map<TabId, (el: HTMLDivElement | null) => void>());
  const getDockRef = (id: TabId) => {
    let ref = dockRefs.current.get(id);
    if (!ref) {
      ref = (el: HTMLDivElement | null) => registerDockElement(id, el);
      dockRefs.current.set(id, ref);
    }
    return ref;
  };

  type RetainedChat = {
    workspace: Workspace;
    tab: ChatTab;
    runs: RunState[];
  };
  // Retain the transcript DOM and scroll position across workspace changes.
  // Keyed `workspaceId::tabId`: a workspace may need TWO surfaces alive at
  // once — the chat filling the workbench and a different chat docked inside a
  // terminal tab's grid. Without that, docking a chat and then selecting
  // another one would leave the docked cell showing nothing.
  const retainedByWorkspaceRef = useRef<Map<string, RetainedChat>>(new Map());
  const retained = retainedByWorkspaceRef.current;
  for (const key of Array.from(retained.keys())) {
    if (!validWorkspaceIds.has(retained.get(key)!.workspace.id)) retained.delete(key);
  }

  // Skip retention on the one flip render where `tabs` still belongs to the
  // leaving workspace — writing then would point the entering workspace's
  // retained entry at a tab id from another workspace (mirrors the
  // runsWorkspaceId ownership gate below).
  if (workspace && tabsWorkspaceId === workspace.id) {
    const keyFor = (tabId: TabId) => `${workspace.id}::${tabId}`;
    const ownedKeys = Array.from(retained.keys()).filter(
      (key) => retained.get(key)!.workspace.id === workspace.id,
    );
    const previousTabId = ownedKeys.length > 0 ? retained.get(ownedKeys[0])!.tab.id : null;
    const activeChat = chatTabs.find((tab) => tab.id === activeId);
    const dockedChat = chatTabs.find((tab) => dockIndex.has(tab.id));
    const wanted: ChatTab[] = [];
    if (activeChat) wanted.push(activeChat);
    if (dockedChat && dockedChat.id !== activeChat?.id) wanted.push(dockedChat);
    if (wanted.length === 0) {
      const fallback =
        chatTabs.find((tab) => tab.id === previousTabId) ?? chatTabs[0];
      if (fallback) wanted.push(fallback);
    }
    const keep = new Set(wanted.map((tab) => keyFor(tab.id)));
    for (const key of ownedKeys) {
      if (!keep.has(key)) retained.delete(key);
    }
    const ownsRunPayload = runsWorkspaceId === workspace.id;
    for (const tab of wanted) {
      const previous = retained.get(keyFor(tab.id));
      retained.set(keyFor(tab.id), {
        workspace,
        tab,
        runs: ownsRunPayload ? runs : (previous?.runs ?? []),
      });
    }
  }

  for (const key of Array.from(placeMemories.current.keys())) {
    if (!retained.has(key)) placeMemories.current.delete(key);
  }

  if (retained.size === 0) return null;
  return (
    <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      {Array.from(retained.entries()).map(([key, entry]) => {
        const workspaceId = entry.workspace.id;
        const docked = dockIndex.has(entry.tab.id);
        const run = entry.runs.find((candidate) => candidate.id === entry.tab.id) ?? null;
        const draft = isDraftChatTabId(entry.tab.id);
        // A docked chat is on screen whenever its host terminal tab is.
        const visible = docked
          ? (peekDockPlacementSnapshot(entry.tab.id)?.shown ?? false)
          : workspace?.id === workspaceId && activeId === entry.tab.id;
        return (
          <div
            key={key}
            ref={getDockRef(entry.tab.id)}
            data-dock-content-id={docked ? entry.tab.id : undefined}
            aria-hidden={!visible}
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              visibility: visible ? "visible" : "hidden",
              pointerEvents: visible ? "auto" : "none",
              ...(docked
                ? {
                    zIndex: DOCK_CONTENT_Z,
                    visibility: "hidden" as const,
                    pointerEvents: "none" as const,
                    overflow: "hidden",
                    // Top corners belong to the DockedPaneChrome band above.
                    borderRadius: "0 0 var(--terminal-pane-radius) var(--terminal-pane-radius)",
                  }
                : null),
            }}
          >
            {docked ? dockedStrip : null}
            <ChatPlaceContext.Provider value={getPlaceMemory(key, workspaceId, entry.tab.id)}>
              <React.Suspense fallback={null}>
                {draft || (run && chatView === "board") ? (
                  visible && <BoardView
                    active
                    run={run}
                    workspaceCwd={entry.workspace.cwd}
                    onOpenCardRun={onOpenBoardCardRun}
                    onOpenWorkerTerminal={onOpenBoardWorkerTerminal}
                    onCreateBoardRun={onCreateBoardRun}
                  />
                ) : run && chatView === "whiteboard" ? (
                  <Whiteboard run={run} workspacePath={entry.workspace.cwd} visible={visible} />
                ) : run ? (
                  <RunTranscript run={run} cwd={entry.workspace.cwd} visible={visible} onRunSnapshot={onRunSnapshot} />
                ) : null}
              </React.Suspense>
            </ChatPlaceContext.Provider>
          </div>
        );
      })}
    </div>
  );
}

function RunTranscript({ run, cwd, visible, onRunSnapshot }: {
  run: RunState;
  cwd: string;
  visible: boolean;
  onRunSnapshot: Props["onRunSnapshot"];
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [findRequest, setFindRequest] = useState(0);
  useEffect(() => {
    if (!visible) return;
    return registerFindTarget({
      root: () => panel.current,
      eligible: () => isShown(panel.current),
      primary: () => false,
      open: () => setFindRequest((value) => value + 1),
    });
  }, [visible]);
  useEffect(() => {
    if (!visible || run.status !== "complete" || run.seen) return;
    void window.spark.orchestration.markRunSeen({ runId: run.id })
      .then((updated) => onRunSnapshot(updated))
      .catch(() => undefined);
  }, [visible, run.id, run.status, run.seen, onRunSnapshot]);
  return (
    <div ref={panel} data-testid="run-transcript" style={{
      display: "flex", flex: 1, flexDirection: "column", minHeight: 0, background: "var(--panel)",
    }}>
      <header style={{
        display: "flex", alignItems: "center", gap: 8, padding: "8px 14px",
        borderBottom: "1px solid var(--rule-soft)", color: "var(--ink-dim)", fontSize: 12,
      }}>
        <strong style={{ color: "var(--ink)", whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }}>
          {run.title || "Transcript"}
        </strong>
        <RunIdChip runId={run.id} compact hoverLabel="Copy run id" />
        <span style={{ marginLeft: "auto", flexShrink: 0 }}>Read only</span>
      </header>
      <ChatConversation readOnly run={run} cwd={cwd} findRequest={findRequest} />
    </div>
  );
}

export default React.memo(ChatStack);
