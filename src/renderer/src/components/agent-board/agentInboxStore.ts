import { useSyncExternalStore } from "react";
import {
  emptyAgentInboxPrefs,
  hasOldAgentPins,
  parseAgentInboxPrefs,
  restoreAgentInbox,
  settleAgent,
  snapshotAgentInbox,
  unsettleAgent,
  type AgentInboxPrefs,
  type AgentInboxSnapshot,
} from "@shared/agent-inbox";

// What the user decided about each agent on the Agents tab (settled,
// pinned, renamed, marked unread), kept in localStorage like the
// rest of the rail's layout, plus the last actions undo can take back and
// the quiet line in the footer that offers it. One store for the window.

export const AGENT_INBOX_STORAGE_KEY = "codara.rail.agents.inbox";
const UNDO_DEPTH = 20;
/** How long the footer line offers Undo after an action. */
export const AGENT_INBOX_NOTICE_MS = 8_000;

export interface AgentInboxNotice {
  id: number;
  text: string;
}

interface UndoEntry {
  snapshots: AgentInboxSnapshot[];
}

function read(): { prefs: AgentInboxPrefs; converted: boolean } {
  try {
    const raw = window.localStorage.getItem(AGENT_INBOX_STORAGE_KEY);
    if (!raw) return { prefs: emptyAgentInboxPrefs(), converted: false };
    const stored: unknown = JSON.parse(raw);
    return { prefs: parseAgentInboxPrefs(stored, Date.now()), converted: hasOldAgentPins(stored) };
  } catch {
    return { prefs: emptyAgentInboxPrefs(), converted: false };
  }
}

const loaded = read();
let prefs: AgentInboxPrefs = loaded.prefs;
let notice: AgentInboxNotice | null = null;
let noticeTimer: number | null = null;
let noticeSeq = 0;
const undo: UndoEntry[] = [];
const listeners = new Set<() => void>();

// The phone shows the same sections, so main hears which panes are settled.
let told: string | null = null;
function tellMain(): void {
  const panes = Object.keys(prefs.settled).filter((key) => key.startsWith("pane:")).map((key) => key.slice(5));
  const now = panes.join("\n");
  if (now === told) return;
  told = now;
  void window.spark?.agentBoard?.settled(panes).catch(() => undefined);
}

function emit(): void {
  tellMain();
  for (const listener of listeners) listener();
}

function write(next: AgentInboxPrefs): void {
  prefs = next;
  try {
    window.localStorage.setItem(AGENT_INBOX_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* remembering is best-effort */
  }
}

// Old pins become numbers once: saved at once, or the next load would number
// them again, and one that passed its age limit in between would shift the
// others' numbers.
if (loaded.converted) write(prefs);
if (typeof window !== "undefined") {
  tellMain();
  window.spark?.agentBoard?.onSettle(({ paneId, settled }) => {
    const key = `pane:${paneId}`;
    // Settled once more counts from now: what the agent did before is no longer new.
    if (!settled && !prefs.settled[key]) return;
    updateAgentInbox(
      (current) => (settled ? settleAgent(current, key, Date.now()) : unsettleAgent(current, key)),
      { keys: [key], text: settled ? "Settled on your phone" : "Un-settled on your phone" },
    );
  });
}

// Another window of Codara changed the same prefs.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== AGENT_INBOX_STORAGE_KEY) return;
    prefs = read().prefs;
    emit();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAgentInboxPrefs(): AgentInboxPrefs {
  return prefs;
}

export function useAgentInboxPrefs(): AgentInboxPrefs {
  return useSyncExternalStore(subscribe, getAgentInboxPrefs);
}

/** The number one pin key holds, or null. A caller re-renders only when that number changes,
 *  not on every change to the Agents list settings: the rail has one caller per workspace row. */
export function useAgentInboxPin(key: string): number | null {
  return useSyncExternalStore(subscribe, () => prefs.pins[key] ?? null);
}

export function useAgentInboxNotice(): AgentInboxNotice | null {
  return useSyncExternalStore(subscribe, () => notice);
}

function showNotice(text: string): void {
  noticeSeq += 1;
  notice = { id: noticeSeq, text };
  if (noticeTimer !== null) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    noticeTimer = null;
    notice = null;
    emit();
  }, AGENT_INBOX_NOTICE_MS);
}

/**
 * Applies an action to the prefs. With `undoText`, the keys it touched can be
 * put back with undoAgentInbox and the footer says so for a few seconds.
 */
export function updateAgentInbox(
  change: (current: AgentInboxPrefs) => AgentInboxPrefs,
  undoable?: { keys: readonly string[]; text: string },
): void {
  const before = prefs;
  const next = change(before);
  if (next === before) return;
  if (undoable && undoable.keys.length > 0) {
    undo.push({ snapshots: snapshotAgentInbox(before, undoable.keys) });
    if (undo.length > UNDO_DEPTH) undo.shift();
    showNotice(undoable.text);
  }
  write(next);
  emit();
}

/** Takes back the latest undoable action; false when there is none. */
export function undoAgentInbox(): boolean {
  const entry = undo.pop();
  if (!entry) return false;
  write(restoreAgentInbox(prefs, entry.snapshots));
  if (noticeTimer !== null) window.clearTimeout(noticeTimer);
  noticeTimer = null;
  notice = null;
  emit();
  return true;
}

export function canUndoAgentInbox(): boolean {
  return undo.length > 0;
}
