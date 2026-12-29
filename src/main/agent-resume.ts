// Starts an agent that rests (asleep to save memory, or restored asleep) for a
// message, in its own tab and out of sight. It resumes the same conversation
// and may go back to sleep under the usual rules.

export type ResumeOutcome = "ready" | "asks" | "starting" | { failed: string };

export interface AgentResumeDeps {
  /** Its terminal or chat has a process. */
  runs(paneId: string): boolean;
  /** Resolves to why it did not start, or null once its process does. */
  start(paneId: string): Promise<string | null>;
  /** It waits for the user: a sign-in, a trust question. */
  asks(paneId: string): boolean;
  /** Its CLI runs, whatever it does. */
  there(paneId: string): boolean;
  sleep?(ms: number): Promise<void>;
}

/** How long a caller is kept to hear how the start went. */
export const RESUME_WAIT_MS = 20_000;
const STEP_MS = 500;
const ENDED = "It stopped while it was starting.";

export function createAgentResumer(deps: AgentResumeDeps) {
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const starting = new Map<string, Promise<string | null>>();

  const start = (paneId: string): Promise<string | null> => {
    const current = starting.get(paneId);
    if (current) return current;
    if (deps.runs(paneId)) return Promise.resolve(null);
    const begun = deps.start(paneId)
      .catch((error: unknown) => (error instanceof Error && error.message) || "It did not start.")
      .finally(() => starting.delete(paneId));
    starting.set(paneId, begun);
    return begun;
  };

  /** One start per agent, however many ask for it. `ready` is asked until it says so or the wait is over. */
  return async (paneId: string, ready: () => boolean | Promise<boolean>): Promise<ResumeOutcome> => {
    const failed = await start(paneId);
    if (failed) return { failed };
    let ran = false;
    let asked = false;
    for (let waited = 0; waited < RESUME_WAIT_MS; waited += STEP_MS) {
      if (await ready()) return "ready";
      const runs = deps.runs(paneId);
      if (ran && !runs) return { failed: ENDED };
      ran = runs;
      // A CLI redraws while it starts, so one look can be wrong.
      const asks = deps.asks(paneId);
      if (asks && asked) return "asks";
      asked = asks;
      await sleep(STEP_MS);
    }
    return deps.there(paneId) ? "starting" : { failed: ENDED };
  };
}
