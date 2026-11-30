// Sessions the person deleted in Codara. Keep sessions the agent removed is
// about transcripts an agent tool deleted on its own; a session deleted here
// must leave the index at once, never stay as a kept copy. This module has no
// imports, so the delete paths can tell the index without loading it.

type Listener = (agent: string, sessionId: string) => void;

let listener: Listener | null = null;
const early: Array<[string, string]> = [];

/** Called once a delete in Codara removed a session's transcript. */
export function noteSessionDeleted(agent: string, sessionId: string): void {
  if (listener) listener(agent, sessionId);
  else if (early.length < 500) early.push([agent, sessionId]);
}

/** The index service listens; deletes from before it started are replayed. */
export function onSessionDeleted(next: Listener): void {
  listener = next;
  for (const [agent, sessionId] of early.splice(0)) next(agent, sessionId);
}
