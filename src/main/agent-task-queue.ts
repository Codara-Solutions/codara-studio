// What the user hands an open agent from a list, such as a GitHub issue. It
// goes in when the agent waits at an empty prompt, and is kept until then:
// typed into a turn or a half-written message it would be lost in it. Kept in
// memory, as long as the agent's tab.

import { createInboxWaker, type InboxWakerDeps } from "./inbox-waker";
import type { InboxPane } from "./session-inbox";

export type GivenTask = "sent" | "queued";

export interface AgentTaskQueueDeps extends Pick<InboxWakerDeps, "activity" | "pane" | "later"> {
  /** Resolves to why it did not go in, or null. */
  send(pane: InboxPane, text: string): Promise<string | null>;
}

export function createAgentTaskQueue(deps: AgentTaskQueueDeps) {
  const tasks = new Map<string, { runtime: string; text: string }[]>();
  const sending = new Set<string>();

  const next = async (pane: InboxPane): Promise<string | null> => {
    const { paneId } = pane;
    if (sending.has(paneId)) return "One is on its way.";
    sending.add(paneId);
    try {
      const waiting = tasks.get(paneId);
      if (!waiting?.length) return null;
      // Another agent took over the tab: this was not meant for it.
      if (waiting[0].runtime !== pane.runtime) {
        tasks.delete(paneId);
        return null;
      }
      const refused = await deps.send(pane, waiting[0].text);
      if (refused !== null) return refused;
      waiting.shift();
      if (waiting.length === 0) tasks.delete(paneId);
      return null;
    } finally {
      sending.delete(paneId);
    }
  };

  const waker = createInboxWaker({
    inbox: () => (tasks.size ? { owed: () => [...tasks.keys()], key: (pane) => pane.paneId } : null),
    activity: deps.activity,
    // The send looks at the prompt itself, so a turn the user stopped is no reason to wait.
    settled: () => true,
    pane: deps.pane,
    wake: next,
    ...(deps.later ? { later: deps.later } : {}),
  });

  return {
    async give(paneId: string, text: string): Promise<GivenTask> {
      const pane = await deps.pane(paneId);
      if (!pane) throw new Error("This agent is not open any more.");
      const task = { runtime: pane.runtime, text };
      const waiting = tasks.get(paneId) ?? [];
      tasks.set(paneId, [...waiting, task]);
      if (waiting.length > 0) return "queued";
      if (await next(pane).catch(() => "It could not be sent yet.") === null) return "sent";
      waker.refused(paneId);
      return "queued";
    },
    /** Some agent's state moved. */
    changed: () => waker.changed(),
    /** Its tab closed. */
    remove(paneId: string): void {
      tasks.delete(paneId);
    },
  };
}
