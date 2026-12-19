import type { Tab } from "./types";

type Listener = (workspaceId: string, tab: Tab) => void;
const listeners = new Set<Listener>();

// Explicit picks only. Restoring a layout, hovering during a drag or an
// agent bringing a page to the front is not evidence the user visited it.
export function tabPicked(workspaceId: string | null, tab: Tab): void {
  if (workspaceId) for (const listener of listeners) listener(workspaceId, tab);
}

export function onTabPick(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
