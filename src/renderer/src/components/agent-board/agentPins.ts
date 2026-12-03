import { useSyncExternalStore } from "react";
import {
  agentConversationKey,
  agentPinTarget,
  standingPinPlaces,
  workspacePinKey,
  type AgentInboxPrefs,
  type AgentInboxRow,
  type AgentPinPlace,
} from "@shared/agent-inbox";
import type { AgentBoardCard, AgentBoardModel } from "@shared/agent-board";
import type { Workspace } from "@shared/types";
import { collectLeaves } from "../../tabs/paneTree";
import { isDockLeaf } from "../../tabs/dock";
import { emitLocalToast } from "../../notifications/local-toast";
import { getAgentBoardSources, type AgentBoardLayout } from "./agentBoardSources";
import { getAgentInboxPrefs } from "./agentInboxStore";
import type { PinHolder } from "./PinAsGrid";

// Numbered pins (DESIGN.md, "Pinned sessions have numbers"): which
// conversation each pane runs, so a pin follows the conversation into a new
// pane, who holds each number (a session or a workspace), and where Alt+N
// (Ctrl+N on macOS) goes. The jump reads the board the Agents switch keeps
// current and, for when the rail is hidden, the tab layouts and workspaces
// App publishes, so it works from anywhere in the app.

/** The conversation each terminal pane runs, by card key ("pane:<id>"), where Studio knows it. */
export function agentConversations(layouts: readonly AgentBoardLayout[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const layout of layouts) {
    for (const tab of layout.tabs) {
      if (tab.kind !== "terminal") continue;
      for (const leaf of collectLeaves(tab.root)) {
        if (isDockLeaf(leaf)) continue;
        const session = leaf.agentSession;
        const key = session ? agentConversationKey(session.runtime, session.sessionId) : null;
        if (key) out[`pane:${leaf.paneId}`] = key;
      }
    }
  }
  return out;
}

/** Every terminal pane as a place a pin can lead to. */
export function layoutPinPlaces(layouts: readonly AgentBoardLayout[]): AgentPinPlace[] {
  const out: AgentPinPlace[] = [];
  const conversations = agentConversations(layouts);
  for (const layout of layouts) {
    for (const tab of layout.tabs) {
      if (tab.kind !== "terminal") continue;
      for (const leaf of collectLeaves(tab.root)) {
        if (isDockLeaf(leaf)) continue;
        const key = `pane:${leaf.paneId}`;
        out.push({
          key,
          conversation: conversations[key] ?? null,
          target: { type: "terminal", workspaceId: layout.workspaceId, tabId: tab.id, paneId: leaf.paneId },
        });
      }
    }
  }
  return out;
}

/** The board's cards as places, opened as their row opens them. */
export function boardPinPlaces(
  model: AgentBoardModel,
  conversations: Readonly<Record<string, string>>,
): AgentPinPlace[] {
  const cards: AgentBoardCard[] = [...model.needsYou, ...model.working, ...model.done];
  return cards.map((card) => ({
    key: card.key,
    conversation: conversations[card.key] ?? null,
    target: card.origin?.target ?? card.target,
  }));
}

/**
 * Who holds each number, for the Pin as grid: the session rows on the board
 * and the workspaces that exist. A number held by neither shows as free.
 */
export function pinHolders(
  prefs: Pick<AgentInboxPrefs, "pins">,
  rows: Iterable<AgentInboxRow>,
  workspaces: readonly Pick<Workspace, "id" | "name" | "color">[],
): Map<number, PinHolder> {
  const out = new Map<number, PinHolder>();
  for (const workspace of workspaces) {
    const pin = prefs.pins[workspacePinKey(workspace.id)];
    if (pin !== undefined) out.set(pin, { title: workspace.name, color: workspace.color?.trim() || null });
  }
  for (const row of rows) {
    if (row.pin !== null) out.set(row.pin, { title: row.title, color: row.card.workspaceOwnColor });
  }
  return out;
}

/** The pin keys someone can see now: a holder outside it gives its number up when taken. */
export function visiblePinKeys(
  rows: Iterable<AgentInboxRow>,
  workspaces: readonly Pick<Workspace, "id">[],
): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) keys.add(row.pinKey).add(row.key);
  for (const workspace of workspaces) keys.add(workspacePinKey(workspace.id));
  return keys;
}

// The Agents rows, for a workspace row's Pin as grid: who holds a number
// and who is on screen. The switch above the rail publishes them while it is
// mounted, which is whenever a workspace row is.
let sessionRows: readonly AgentInboxRow[] = [];
const sessionRowListeners = new Set<() => void>();

export function publishSessionPinRows(rows: readonly AgentInboxRow[]): void {
  if (rows === sessionRows) return;
  sessionRows = rows;
  for (const listener of sessionRowListeners) listener();
}

export function useSessionPinRows(): readonly AgentInboxRow[] {
  return useSyncExternalStore(
    (listener) => {
      sessionRowListeners.add(listener);
      return () => sessionRowListeners.delete(listener);
    },
    () => sessionRows,
  );
}

let boardPlaces: readonly AgentPinPlace[] = [];

/** The Agents switch publishes its board here while it is mounted; null clears it. */
export function publishBoardPinPlaces(places: readonly AgentPinPlace[] | null): void {
  boardPlaces = places ?? [];
}

/**
 * Opens what is pinned as `number`. A session: its workspace, tab and pane,
 * as a click on its row does, but never waking a sleeping one. A workspace:
 * selects it, as a click on its row does. A number nobody holds says how to
 * give one and changes nothing. Returns whether it opened.
 */
export function openPinnedAgent(number: number): boolean {
  const sources = getAgentBoardSources();
  const places = [...boardPlaces, ...layoutPinPlaces(sources.layouts), ...standingPinPlaces(sources.workspaces, sources.runs)];
  const target = agentPinTarget(getAgentInboxPrefs(), number, places);
  if (!target || !sources.navigate) {
    emitLocalToast(`Nothing pinned as ${number}`, "Right-click a session or a workspace, then Pin as.");
    return false;
  }
  sources.navigate(target);
  return true;
}
