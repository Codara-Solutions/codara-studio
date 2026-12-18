import type { TerminalAgentStatePayload } from "@shared/types";

type Listener = (state: TerminalAgentStatePayload) => void;

// Each bridge callback gets its own copy of an event. Subscribe once for
// all mounted terminals and route within this window. A pane may also have
// a read-only mirror attached to the same session.
const listeners = new Map<string, Set<Listener>>();
let unsubscribe: (() => void) | undefined;

export function subscribeTerminalAgentState(paneId: string, listener: Listener): () => void {
  const group = listeners.get(paneId) ?? new Set<Listener>();
  group.add(listener);
  listeners.set(paneId, group);
  unsubscribe ??= window.spark.terminalNotify?.onState?.((state) => {
    const targets = listeners.get(state.paneId);
    if (targets) for (const target of [...targets]) target(state);
  });
  return () => {
    if (!group.delete(listener)) return;
    if (group.size === 0) listeners.delete(paneId);
    if (listeners.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
}
