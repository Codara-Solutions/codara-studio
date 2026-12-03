import { useSyncExternalStore } from "react";
import {
  agentConversationKey,
  agentPinHolder,
  agentPinTarget,
  standingPinPlaces,
  workspacePinKey,
  type AgentInboxPrefs,
  type AgentInboxRow,
  type AgentPinPlace,
} from "@shared/agent-inbox";
import type { AgentBoardCard, AgentBoardModel } from "@shared/agent-board";
import { worktreeNoteKey } from "@shared/agent-status";
import { collectLeaves } from "../../tabs/paneTree";
import { isDockLeaf } from "../../tabs/dock";
import { emitLocalToast } from "../../notifications/local-toast";
import { getAgentBoardSources, type AgentBoardLayout, type AgentBoardSources } from "./agentBoardSources";
import { getAgentInboxPrefs } from "./agentInboxStore";
import type { PinHolder } from "./PinAsGrid";

// Numbered pins (DESIGN.md, "Pinned sessions have numbers"): which
// conversation each pane runs, so a pin follows the conversation into a new
// pane, who holds each number (a session or a workspace), and where Alt+N
// (Ctrl+N on macOS) goes. The jump reads the board the Agents switch keeps
// current and, for when the rail is hidden, the tab layouts and workspaces
// App publishes, so it works from anywhere in the app.
//
// A session waiting in the saved layout of a workspace not opened since
// Studio started is not on the board (its pane starts when the workspace
// opens), yet it is not closed: it keeps its number, the grid shows it as
// the holder, and Alt+N opens its workspace and pane.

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

/** A terminal pane as a place a pin can lead to, with what the grid shows for it. */
export interface LayoutPinPlace extends AgentPinPlace {
  workspaceId: string;
  title: string;
}

/** Every terminal pane as a place a pin can lead to. */
export function layoutPinPlaces(layouts: readonly AgentBoardLayout[]): LayoutPinPlace[] {
  const out: LayoutPinPlace[] = [];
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
          workspaceId: layout.workspaceId,
          title: tab.title,
        });
      }
    }
  }
  return out;
}

type PinLayoutSources = Pick<AgentBoardSources, "workspaces" | "layouts" | "savedLayout">;

/** The saved layouts of the workspaces not loaded this session, read from storage. */
export function savedPinLayouts(sources: PinLayoutSources): AgentBoardLayout[] {
  const read = sources.savedLayout;
  if (!read) return [];
  const loaded = new Set(sources.layouts.map((layout) => layout.workspaceId));
  return sources.workspaces
    .filter((workspace) => !loaded.has(workspace.id))
    .map((workspace): AgentBoardLayout => ({ workspaceId: workspace.id, tabs: read(workspace.id) }));
}

/**
 * The panes, loaded or only saved, that hold a pin no key in `shown` covers.
 * Storage is read only when such a pin exists.
 */
export function layoutPinHolders(
  prefs: Pick<AgentInboxPrefs, "pins">,
  shown: ReadonlySet<string>,
  sources: PinLayoutSources,
): LayoutPinPlace[] {
  const waiting = new Set(Object.keys(prefs.pins).filter((key) => !shown.has(key)));
  if (waiting.size === 0) return [];
  const holds = (place: LayoutPinPlace) =>
    waiting.has(place.key) || (place.conversation != null && waiting.has(place.conversation));
  const loaded = layoutPinPlaces(sources.layouts).filter(holds);
  for (const place of loaded) {
    waiting.delete(place.key);
    if (place.conversation) waiting.delete(place.conversation);
  }
  if (waiting.size === 0) return loaded;
  return [...loaded, ...layoutPinPlaces(savedPinLayouts(sources)).filter(holds)];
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

type PinHolderSources = PinLayoutSources & Pick<AgentBoardSources, "runs">;

interface StandingHolder {
  key: string;
  title: string;
  workspaceId: string;
}

// The holders that stand whether or not they are a row on the board, the
// same ones standingPinPlaces opens: every workspace, every worktree's
// background agent (named by its worktree) and every Cora chat.
function standingHolders(sources: Pick<PinHolderSources, "workspaces" | "runs">): StandingHolder[] {
  return [
    ...sources.workspaces.flatMap((workspace) => [
      { key: workspacePinKey(workspace.id), title: workspace.name, workspaceId: workspace.id },
      { key: worktreeNoteKey(workspace.id), title: workspace.name, workspaceId: workspace.id },
    ]),
    ...sources.runs.map((run) => ({ key: `run:${run.id}`, title: run.title, workspaceId: run.workspaceId })),
  ];
}

/**
 * Who holds each number, for the Pin as grid: the session rows on the board,
 * the workspaces, background agents and Cora chats that exist, and the
 * sessions waiting in a tab layout. A number held by none of them shows as
 * free.
 */
export function pinHolders(
  prefs: Pick<AgentInboxPrefs, "pins" | "names">,
  rows: Iterable<AgentInboxRow>,
  sources: PinHolderSources,
): Map<number, PinHolder> {
  const out = new Map<number, PinHolder>();
  const rowList = [...rows];
  const colors = new Map(sources.workspaces.map((workspace) => [workspace.id, workspace.color?.trim() || null]));
  for (const place of layoutPinHolders(prefs, visiblePinKeys(rowList, sources), sources)) {
    const pin = (place.conversation ? prefs.pins[place.conversation] : undefined) ?? prefs.pins[place.key];
    if (pin === undefined) continue;
    out.set(pin, { title: prefs.names[place.key] ?? place.title, color: colors.get(place.workspaceId) ?? null });
  }
  for (const holder of standingHolders(sources)) {
    const pin = prefs.pins[holder.key];
    if (pin === undefined) continue;
    out.set(pin, { title: prefs.names[holder.key] ?? holder.title, color: colors.get(holder.workspaceId) ?? null });
  }
  for (const row of rowList) {
    if (row.pin !== null) out.set(row.pin, { title: row.title, color: row.card.workspaceOwnColor });
  }
  return out;
}

/** The pin keys of the rows on the board and of the standing holders (workspaces, background agents, Cora chats). */
export function visiblePinKeys(
  rows: Iterable<AgentInboxRow>,
  sources: Pick<PinHolderSources, "workspaces" | "runs">,
): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) keys.add(row.pinKey).add(row.key);
  for (const holder of standingHolders(sources)) keys.add(holder.key);
  return keys;
}

/**
 * The pin keys whose holder still exists: the board's rows, the standing
 * holders and the panes in any tab layout, saved ones included. A holder
 * outside it (its pane closed) gives its number up when taken; one inside
 * swaps.
 */
export function standingPinKeys(
  prefs: Pick<AgentInboxPrefs, "pins">,
  rows: Iterable<AgentInboxRow>,
  sources: PinHolderSources,
): Set<string> {
  const keys = visiblePinKeys(rows, sources);
  for (const place of layoutPinHolders(prefs, keys, sources)) {
    keys.add(place.key);
    if (place.conversation) keys.add(place.conversation);
  }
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

/** Whether a session or workspace is pinned as `number`. */
export function isAgentPinHeld(number: number): boolean {
  return agentPinHolder(getAgentInboxPrefs(), number) !== null;
}

/**
 * Opens what is pinned as `number`. A session: its workspace, tab and pane,
 * as a click on its row does, but never waking a sleeping one; one waiting
 * in a workspace not opened yet opens that workspace on its pane. A
 * workspace: selects it, as a click on its row does. A number nobody holds
 * says how to give one; a holder that cannot be opened here (its session
 * closed) says so. Neither changes anything. Returns whether it opened.
 */
export function openPinnedAgent(number: number): boolean {
  const sources = getAgentBoardSources();
  const prefs = getAgentInboxPrefs();
  const holder = agentPinHolder(prefs, number);
  if (holder === null) {
    emitLocalToast(`Nothing pinned as ${number}`, "Right-click a session or a workspace, then Pin as.");
    return false;
  }
  const places = [...boardPlaces, ...layoutPinPlaces(sources.layouts), ...standingPinPlaces(sources.workspaces, sources.runs)];
  const target =
    agentPinTarget(prefs, number, places) ?? agentPinTarget(prefs, number, layoutPinPlaces(savedPinLayouts(sources)));
  if (!target || !sources.navigate) {
    const gone = holder.startsWith(workspacePinKey("")) ? "Its workspace is gone." : "Its session has closed.";
    emitLocalToast(`Pin ${number} is not open here`, gone);
    return false;
  }
  sources.navigate(target);
  return true;
}
