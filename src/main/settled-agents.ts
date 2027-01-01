import type { ChatEvent, ChatEventEnvelope } from "@shared/chat-engine";

// The agents the user settled in the Agents view, for the phone. The window
// keeps them with the rest of that view's choices (agentInboxStore.ts) and
// tells main. Main brings a chat back when it has something new: a hidden
// window does not look, and that is when the phone is used.

export interface SettledChange {
  paneId: string;
  settled: boolean;
  /** The agent did something new; the user did not ask for it. */
  news?: true;
}

let settled = new Set<string>();
const listeners = new Set<() => void>();

/** The pane ids the window has as settled now. */
export function rememberSettled(paneIds: unknown): void {
  if (!Array.isArray(paneIds)) return;
  const next = new Set(paneIds.filter((id): id is string => typeof id === "string"));
  if (next.size === settled.size && [...next].every((id) => settled.has(id))) return;
  settled = next;
  for (const listener of listeners) listener();
}

export const settledPanes = (): readonly string[] => [...settled];

export function onSettledChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

// As agentActedSince in shared/agent-inbox.ts: new work, a new question, or a turn that ended by itself.
const isNews = (event: ChatEvent): boolean =>
  event.type === "turn-started" || event.type === "request" || (event.type === "turn-ended" && event.status !== "stopped");

/** Returns how the phone settles a chat: false when no window is there to keep it. */
export function followSettled(deps: {
  events(listener: (envelope: ChatEventEnvelope) => void): unknown;
  paneOf(chatId: string): string | null;
  /** False: no window took it. */
  tell(change: SettledChange): Promise<boolean>;
}): (paneId: string, settled: boolean) => Promise<boolean> {
  const mark = (paneId: string, on: boolean) => rememberSettled([...settledPanes().filter((id) => id !== paneId), ...(on ? [paneId] : [])]);
  deps.events(({ id, event }) => {
    if (!settled.size || !isNews(event)) return;
    const paneId = deps.paneOf(id);
    if (!paneId || !settled.has(paneId)) return;
    mark(paneId, false);
    void deps.tell({ paneId, settled: false, news: true });
  });
  return async (paneId, on) => {
    if (!(await deps.tell({ paneId, settled: on }))) return false;
    // The phone asks for the list at once, before the window has answered.
    mark(paneId, on);
    return true;
  };
}
