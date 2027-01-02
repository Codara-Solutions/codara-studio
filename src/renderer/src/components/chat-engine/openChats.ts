import { useSyncExternalStore } from "react";
import type { ChatItem } from "@shared/chat-engine";
import type { ChatRowContext } from "./chatContext";

// The chats on screen, by pane, for the panel that shows a subagent of theirs.
// It reads the same items the chat holds: no second copy and no process.

export interface OpenChatView {
  items: ChatItem[];
  /** The conversation has older turns that are not loaded. */
  earlier: boolean;
  ready: boolean;
  rows: ChatRowContext;
}

const chats = new Map<string, OpenChatView>();
const listeners = new Set<() => void>();

export function publishChat(paneId: string, view: OpenChatView | null): void {
  if (view) chats.set(paneId, view);
  else chats.delete(paneId);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useOpenChat(paneId: string | null): OpenChatView | null {
  return useSyncExternalStore(subscribe, () => (paneId ? chats.get(paneId) ?? null : null));
}
