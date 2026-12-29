// Agents that could not be woken for a note right away (busy, starting, a
// draft at the prompt, asleep) are tried again when their own state moves.
// Nothing polls: with no note waiting, a change costs one empty check.

import type { InboxPane, SessionInbox } from "./session-inbox";

/** States an agent can take a message in. A resumed one says "launching" until its first turn. */
const READY = new Set(["idle", "done", "background", "launching"]);

/** Its screen or its session file can settle a moment after the state does. */
export const INBOX_WAKE_RETRY_MS = [2_000, 10_000, 30_000];

export interface InboxWakerDeps {
  /** Null until the first note. */
  inbox(): Pick<SessionInbox, "owed" | "key"> | null;
  activity(): readonly { paneId: string; state: string; stateSince: number }[];
  /** False after a turn the user stopped or that failed: only a new turn may bring the next notice. */
  settled(paneId: string): boolean;
  pane(paneId: string): Promise<InboxPane | undefined>;
  /** Resolves to why the agent was not woken, or null. */
  wake(pane: InboxPane, address: string): Promise<string | null>;
  later?(run: () => void, ms: number): void;
}

export function createInboxWaker(deps: InboxWakerDeps) {
  const later = deps.later ?? ((run, ms) => { setTimeout(run, ms).unref(); });
  /** The state each pane was last tried in. */
  const tried = new Map<string, string>();
  const stateOf = (paneId: string): string | null => {
    const entry = deps.activity().find((row) => row.paneId === paneId);
    return entry && READY.has(entry.state) ? `${entry.state}:${entry.stateSince}` : null;
  };

  const attempt = async (paneId: string): Promise<boolean> => {
    const inbox = deps.inbox();
    if (!inbox?.owed().includes(paneId)) return true;
    try {
      const pane = await deps.pane(paneId);
      const address = pane && inbox.key(pane);
      return !!address && await deps.wake(pane, address) === null;
    } catch {
      return false;
    }
  };

  const again = (paneId: string, state: string, retries: readonly number[]): void => {
    if (!retries.length) return;
    later(async () => {
      if (tried.get(paneId) !== state || stateOf(paneId) !== state || !deps.settled(paneId)) return;
      if (!await attempt(paneId)) again(paneId, state, retries.slice(1));
    }, retries[0]);
  };

  return {
    /** Some agent's state moved. */
    changed(): void {
      const owed = deps.inbox()?.owed() ?? [];
      if (!owed.length) return tried.clear();
      for (const paneId of owed) {
        const state = stateOf(paneId);
        if (state === null) tried.delete(paneId);
        else if (tried.get(paneId) !== state && deps.settled(paneId)) {
          tried.set(paneId, state);
          void attempt(paneId).then((done) => { if (!done) again(paneId, state, INBOX_WAKE_RETRY_MS); });
        }
      }
    },
    /** A send just failed to wake it. An idle agent may never move by itself, so nothing else would try again. */
    refused(paneId: string): void {
      const state = stateOf(paneId);
      if (state === null || !deps.settled(paneId)) return;
      tried.set(paneId, state);
      again(paneId, state, INBOX_WAKE_RETRY_MS);
    },
    /** For an agent whose state the board does not follow. */
    async turnEnded(paneId: string): Promise<void> {
      await attempt(paneId);
    },
  };
}
