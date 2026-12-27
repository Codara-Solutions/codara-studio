import type { SessionInbox } from "./session-inbox";

type Inbox = Pick<SessionInbox, "key" | "deferNotice" | "result" | "resultRead">;
type Pane = Parameters<Inbox["key"]>[0];

export interface ChatChildResultsDeps {
  /** Null until the first inbox call made one. */
  inbox(): Inbox | null;
  inChat(paneId: string): boolean;
  pane(paneId: string): Promise<Pane | undefined>;
  turnActive(paneId: string): boolean;
  /** Resolves to why the agent was not woken, or null. */
  wake(pane: Pane, address: string): Promise<string | null>;
}

/** How a chat hears of the sessions its agent started. */
export function createChatChildResults(deps: ChatChildResultsDeps) {
  // A terminal stays asleep: its prompt may hold a draft.
  const wakeParent = async (paneId: string, address: string): Promise<void> => {
    const inbox = deps.inbox();
    if (!inbox || !deps.inChat(paneId)) return;
    try {
      const pane = await deps.pane(paneId);
      if (!pane || inbox.key(pane) !== address) return;
      if (!deps.turnActive(paneId) && await deps.wake(pane, address) === null) return;
      inbox.deferNotice(pane, address);
    } catch { /* Keep the note available for the next inbox read. */ }
  };
  return {
    /** A child's answer goes to its parent's inbox, and an idle chat hears of it. */
    async answered(paneId: string, address: string, result: Parameters<Inbox["result"]>[1]): Promise<void> {
      if (deps.inbox()?.result(address, result)) await wakeParent(paneId, address);
    },
    /** A result the chat's agent has just been handed needs no notice of its own. */
    read(paneId: string | null, views: readonly { id: string; status: string }[]): void {
      if (!paneId || !deps.inChat(paneId)) return;
      for (const { id, status } of views) if (status === "finished" || status === "failed") deps.inbox()?.resultRead(paneId, id);
    },
  };
}
