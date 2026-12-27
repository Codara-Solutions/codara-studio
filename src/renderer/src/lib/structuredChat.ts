import type { AppPreferences } from "@shared/types";

// The structuredChat preference for code outside React: launches read it when
// they happen, and the pane toolbar follows it. App keeps it current.
let on = false;
const listeners = new Set<() => void>();

export function structuredChatOn(): boolean {
  return on;
}

export function setStructuredChat(next: boolean): void {
  if (on === next) return;
  on = next;
  for (const listener of listeners) listener();
}

export function subscribeStructuredChat(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function structuredChatPreference(preferences: AppPreferences): boolean {
  return (preferences as AppPreferences & { structuredChat?: boolean }).structuredChat === true;
}
