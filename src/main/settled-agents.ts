import type { ChatEvent, ChatEventEnvelope } from "@shared/chat-engine";

// The agents the user settled in the Agents view, for the phone. The window
// keeps them with the rest of that view's choices (agentInboxStore.ts), tells
// main, and decides when one comes back. A hidden window does not look, and
// that is when the phone is used: so main notes which of them had something
// new since, and the phone does not see those as settled.

let settled: ReadonlySet<string> = new Set();
let woken: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

const same = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id));

function update(nextSettled: ReadonlySet<string>, nextWoken: ReadonlySet<string>): void {
  const changed = !same(settled, nextSettled) || !same(woken, nextWoken);
  settled = nextSettled;
  woken = nextWoken;
  if (changed) for (const listener of listeners) listener();
}

/** The pane ids the window has as settled now. One it settles anew has nothing new yet. */
export function rememberSettled(paneIds: unknown): void {
  if (!Array.isArray(paneIds)) return;
  const next = new Set(paneIds.filter((id): id is string => typeof id === "string"));
  update(next, new Set([...woken].filter((id) => next.has(id) && settled.has(id))));
}

export const settledPanes = (): readonly string[] => [...settled].filter((id) => !woken.has(id));

export function onSettledChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** New work, a new question, a failure, or a turn that ended by itself. */
const isNews = (event: ChatEvent): boolean =>
  event.type === "turn-started" || event.type === "request" || (event.type === "turn-ended" && event.status !== "stopped")
  || (event.type === "patch" && event.patch.state === "failed");

/** Returns how the phone settles a chat: false when no window is there to keep it. */
export function followSettled(deps: {
  events(listener: (envelope: ChatEventEnvelope) => void): unknown;
  paneOf(chatId: string): string | null;
  /** False: no window took it. */
  tell(paneId: string, settled: boolean): Promise<boolean>;
}): (paneId: string, settled: boolean) => Promise<boolean> {
  deps.events(({ id, event }) => {
    if (!settled.size || !isNews(event)) return;
    const paneId = deps.paneOf(id);
    if (paneId && settled.has(paneId)) update(settled, new Set([...woken, paneId]));
  });
  return async (paneId, on) => {
    if (!(await deps.tell(paneId, on))) return false;
    // The phone asks for the list at once, before the window has answered.
    const without = (ids: ReadonlySet<string>) => [...ids].filter((id) => id !== paneId);
    update(new Set([...without(settled), ...(on ? [paneId] : [])]), new Set(without(woken)));
    return true;
  };
}
