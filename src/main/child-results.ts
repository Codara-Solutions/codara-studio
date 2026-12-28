import type { AgentSessionRecord } from "@shared/agent-sessions";
import type { SessionInbox } from "./session-inbox";

type Inbox = Pick<SessionInbox, "key" | "result" | "resultRead">;
type Pane = Parameters<Inbox["key"]>[0];

export interface ChildResultsDeps {
  /** Null until the first inbox call made one. */
  inbox(): Inbox | null;
  pane(paneId: string): Promise<Pane | undefined>;
  /** Resolves to why the agent was not woken, or null. One that was not is tried again when its turn ends. */
  wake(pane: Pane, address: string): Promise<string | null>;
  /** What a session waits for the user with, or null. */
  question(record: AgentSessionRecord): string | null;
}

/** How an agent hears of the sessions it started, in Terminal and in Chat. */
export function createChildResults(deps: ChildResultsDeps) {
  const watched = new Map<string, { paneId: string; address: string; record: AgentSessionRecord; asking: boolean }>();
  /** Sessions a caller waits for right now: the wait itself hands it the answer. */
  const waiting = new Map<string, number>();

  const tell = async (paneId: string, address: string, record: AgentSessionRecord, question?: string): Promise<void> => {
    const inbox = deps.inbox();
    if (!inbox) return;
    try {
      const pane = await deps.pane(paneId);
      const now = pane && inbox.key(pane);
      if (!inbox.result(address, record, question) || !now || waiting.has(record.id)) return;
      await deps.wake(pane, now);
    } catch { /* Keep the note available for the next inbox read. */ }
  };

  return {
    /** Follows one session for the agent that started it. */
    follow(paneId: string, address: string, record: AgentSessionRecord): (result: AgentSessionRecord) => void {
      watched.set(record.id, { paneId, address, record, asking: false });
      return (result) => void tell(paneId, address, result);
    },
    /** Some session's state moved: one that now waits for the user tells its parent, once. */
    changed(): void {
      for (const [id, child] of watched) {
        if (child.record.closedAt !== null) {
          watched.delete(id);
          continue;
        }
        const question = deps.question(child.record);
        if (question === null) child.asking = false;
        else if (!child.asking) {
          child.asking = true;
          void tell(child.paneId, child.address, child.record, question);
        }
      }
    },
    /** Marks the sessions as waited for until the returned call. */
    wait(ids: readonly string[]): () => void {
      for (const id of ids) waiting.set(id, (waiting.get(id) ?? 0) + 1);
      return () => {
        for (const id of ids) {
          const left = waiting.get(id)! - 1;
          if (left) waiting.set(id, left);
          else waiting.delete(id);
        }
      };
    },
    /** A result the agent has just been handed needs no notice of its own. */
    read(paneId: string | null, views: readonly { id: string; status: string }[]): void {
      if (!paneId) return;
      for (const { id, status } of views) {
        if (status === "finished" || status === "failed" || status === "needs_you") deps.inbox()?.resultRead(paneId, id);
      }
    },
  };
}
