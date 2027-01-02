import { useSyncExternalStore } from "react";
import type {
  InAppNotificationKind,
  NavigationTarget,
  RunState,
  Workspace,
} from "@shared/types";
import type { WorktreeRailState } from "@shared/worktree-cleanup";
import type { Tab, TerminalAgentSession, TerminalLeafHibernation } from "../../tabs/types";

// What App knows that the Agents view needs: the workspaces, every run, the
// tab layouts it holds, the alerts not seen yet and how to navigate. App
// publishes it here instead of passing props through the memoized rail, so
// an agent changing state re-renders the Agents view and nothing else.

export interface AgentBoardLayout {
  workspaceId: string;
  tabs: readonly Tab[];
}

export interface AgentBoardSources {
  workspaces: readonly Workspace[];
  runs: readonly RunState[];
  layouts: readonly AgentBoardLayout[];
  /**
   * A workspace's saved tabs, read from storage, for one not in `layouts`
   * (not opened since Studio started): its panes are not started, so the
   * board does not list them, but a numbered pin can wait there.
   */
  savedLayout: ((workspaceId: string) => readonly Tab[]) | null;
  /** Unseen terminal alerts, workspace id to pane id. */
  attention: Readonly<Record<string, Readonly<Record<string, { tabId: string; kind: InAppNotificationKind }>>>>;
  activeWorkspaceId: string | null;
  activePaneId: string | null;
  navigate: ((target: NavigationTarget) => unknown) | null;
  /** Each workspace's current branch, by workspace id, as the rail reads it. */
  branches: Readonly<Record<string, string | null>>;
  /** Closes one terminal pane wherever its workspace is, ending its agent. */
  closePane: ((workspaceId: string, tabId: string, paneId: string) => void) | null;
  /** What a sleep asked for outside the pane reports back (System activity). */
  markPaneAsleep?: (paneId: string, hibernation: TerminalLeafHibernation) => void;
  adoptPaneSession?: (paneId: string, session: TerminalAgentSession) => void;
  openMachineTab?: (cwd: string, command?: string, session?: import("@shared/machines").MachineAttachment) => void;
  /** Opens a chat as a tab. With `paneId` the tab takes over the chat that runs under that id. */
  /** Takes a subagent's chat out of its tab, back into the panel beside the chat that started it. */
  returnToParent?: (tabId: string, paneId: string) => void;
  openChatTab?: (chat: import("@shared/chat-engine").ChatOpenRequest, title: string, paneId?: string) => void;
  /** Each copy-branch workspace's merge state and last commit, as the rail reads them. */
  worktreeStates: Readonly<Record<string, WorktreeRailState>>;
}

const EMPTY: AgentBoardSources = {
  workspaces: [],
  runs: [],
  layouts: [],
  savedLayout: null,
  attention: {},
  activeWorkspaceId: null,
  activePaneId: null,
  navigate: null,
  branches: {},
  closePane: null,
  worktreeStates: {},
};

let sources: AgentBoardSources = EMPTY;
const listeners = new Set<() => void>();

export function subscribeAgentBoardSources(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): AgentBoardSources {
  return sources;
}

/** What App published last, for event handlers that need the latest value. */
export function getAgentBoardSources(): AgentBoardSources {
  return sources;
}

export function publishAgentBoardSources(next: AgentBoardSources | null): void {
  sources = next ?? EMPTY;
  for (const listener of listeners) listener();
}

export function useAgentBoardSources(): AgentBoardSources {
  return useSyncExternalStore(subscribeAgentBoardSources, snapshot);
}

/**
 * The terminal pane in front while `workspaceId` is the one in view, else
 * null. Only a change of that pane re-renders the caller (the Catch-up panel).
 */
export function useActivePaneOf(workspaceId: string): string | null {
  return useSyncExternalStore(subscribeAgentBoardSources, () => (sources.activeWorkspaceId === workspaceId ? sources.activePaneId : null));
}

/** Catch-up follows a pane's current session even when the pane ID stays the same. */
export function useAgentTabs(workspaceId: string): readonly Tab[] | undefined {
  return useSyncExternalStore(subscribeAgentBoardSources, () => sources.layouts.find((layout) => layout.workspaceId === workspaceId)?.tabs);
}
