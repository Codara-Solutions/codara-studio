import { useSyncExternalStore } from "react";
import type { AgentSessionRuntime } from "@shared/agent-sessions";
import type { ComputersState } from "@shared/computers";

// The other computers as main last told, and which of their chats is on
// screen. That chat lies over the workspace's tabs and belongs to none.

export const NO_COMPUTERS: ComputersState = { host: { state: "off", addresses: [] }, guests: [], linked: [] };

export interface ShownChat {
  computerId: string;
  workspaceId: string;
  runtime: AgentSessionRuntime;
  /** Null for a new chat, until its agent has started there. */
  key: string | null;
  /** One view: opening the same chat again must not throw away what it shows. */
  view: string;
}

let state = NO_COMPUTERS;
let shown: ShownChat | null = null;
let adding = false;
let connected = false;
/** Drafts that hold a message which may have arrived. */
const unsure = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!connected) {
    connected = true;
    const take = (next: ComputersState) => {
      state = next;
      if (shown && !next.linked.some(({ id }) => id === shown!.computerId)) shown = null;
      changed();
    };
    // In dev the window can be newer than its preload.
    window.spark.computers?.onState(take);
    void window.spark.computers?.state().then(take, () => undefined);
  }
  return () => { listeners.delete(listener); };
}

export const useComputers = (): ComputersState => useSyncExternalStore(subscribe, () => state);
export const useShownChat = (): ShownChat | null => useSyncExternalStore(subscribe, () => shown);

export const useUnsure = (draftKey: string): boolean => useSyncExternalStore(subscribe, () => unsure.has(draftKey));

export function setUnsure(draftKey: string, is: boolean): void {
  if (is) unsure.add(draftKey);
  else unsure.delete(draftKey);
  changed();
}

export function showComputerChat(chat: Omit<ShownChat, "view">): void {
  if (chat.key && shown?.key === chat.key && shown.computerId === chat.computerId) return;
  shown = { ...chat, view: crypto.randomUUID() };
  changed();
}

/** The new chat has its agent, and with it a place in the list. */
export function nameShownChat(view: string, key: string): void {
  if (shown?.view !== view || shown.key === key) return;
  shown = { ...shown, key };
  changed();
}

/** True when there was one to close. */
export function closeComputerChat(): boolean {
  if (!shown) return false;
  shown = null;
  changed();
  return true;
}

/** Settings, Machines: the one place where computers are added, changed and removed. */
export function openComputersSettings(add = false): void {
  adding = add;
  window.dispatchEvent(new CustomEvent("spark:open-settings", { detail: { section: "machines", anchor: "Other computers" } }));
}

/** Whether the page was opened to add one. Asked once. */
export function takeAdding(): boolean {
  const was = adding;
  adding = false;
  return was;
}
