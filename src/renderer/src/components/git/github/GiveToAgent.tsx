import React, { useEffect, useId, useState } from "react";
import { GIT_FIX_AGENT_RUNTIMES, type GitFixAgentRuntime } from "@shared/git-fix";
import { unwrapIpcError } from "../../../lib/ipc-error";
import { emitLocalToast } from "../../../notifications/local-toast";
import { fixAgentName, fixPromptWithNote } from "../fix/fix-targets";
import { Spinner } from "../git-ui";
import MadeBy from "../MadeBy";
import { agentStateWord, rememberGiven, type OpenAgent } from "./given-tasks";
import { useSourceAgents } from "./SourceAgents";
import "./github.css";

// The agents a piece of work can go to: the open ones, then a new one of each
// kind installed here. Picking one sends it; there is no second button.

/** Gives it to an open agent now, or as soon as that agent is free. */
export async function giveToOpenAgent(key: string, agent: Pick<OpenAgent, "paneId" | "name">, text: string): Promise<void> {
  const outcome = await window.spark.paneAgent.give(agent.paneId, text);
  const queued = outcome === "queued";
  rememberGiven(key, { paneId: agent.paneId, name: agent.name, queued, at: Date.now() });
  if (queued) emitLocalToast(`Given to ${agent.name}`, "It gets this as soon as it is free.");
}

export default function GiveToAgent({
  taskKey,
  text,
  start,
}: {
  /** What the row remembers it by. */
  taskKey: string;
  /** Read when an agent is picked. */
  text: (to: { newAgent: boolean }) => Promise<string>;
  /** Where a new agent works. */
  start: { workspace: string; place: string; worktree?: { base?: string; purpose: string } };
}): React.ReactElement {
  const { agents } = useSourceAgents();
  const [installed, setInstalled] = useState<readonly GitFixAgentRuntime[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const noteId = useId();

  useEffect(() => {
    let cancelled = false;
    window.spark.gitFix.agents().then(
      (found) => {
        if (!cancelled) setInstalled(GIT_FIX_AGENT_RUNTIMES.filter((runtime) => found[runtime]));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const pick = async (id: string, send: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(id);
    try {
      await send();
    } catch (cause) {
      emitLocalToast("Could not give it to the agent", unwrapIpcError(cause), "danger");
    } finally {
      setBusy(null);
    }
  };

  const begin = async (runtime: GitFixAgentRuntime): Promise<void> => {
    const brief = fixPromptWithNote(await text({ newAgent: true }), note);
    const session = await window.spark.review.startAgent({
      brief,
      runtime,
      workspace: start.workspace,
      ...(start.worktree ? { worktree: start.worktree } : {}),
    });
    rememberGiven(taskKey, { paneId: session.paneId, name: fixAgentName(runtime), queued: false, at: Date.now() });
  };

  return (
    <div className="gh-give" role="group" aria-label="Give it to an agent" data-testid="give-to-agent">
      {agents.map((agent) => (
        <button
          key={agent.paneId}
          type="button"
          className="gh-agent"
          data-give={agent.paneId}
          title={agent.task}
          disabled={busy !== null}
          onClick={() => void pick(agent.paneId, async () => giveToOpenAgent(taskKey, agent, fixPromptWithNote(await text({ newAgent: false }), note)))}
        >
          <span className="gh-dot" data-tone={agent.state === "working" ? "work" : undefined} aria-hidden />
          {agent.task === agent.name ? null : <span className="gh-agent-task">{agent.task}</span>}
          <MadeBy agent={agent.name} />
          <span className="gh-agent-state">{busy === agent.paneId ? <Spinner size={10} /> : agentStateWord(agent.state)}</span>
        </button>
      ))}
      {agents.length > 0 && installed.length > 0 ? <div role="separator" className="scm-menu-line" /> : null}
      {installed.map((runtime) => (
        <button
          key={runtime}
          type="button"
          className="gh-agent"
          data-give={`new:${runtime}`}
          disabled={busy !== null}
          title="Starts a new agent. Spends that agent's usage"
          onClick={() => void pick(runtime, () => begin(runtime))}
        >
          <span className="gh-agent-task">New {fixAgentName(runtime)}</span>
          <span className="gh-agent-state">{busy === runtime ? "starting…" : start.place}</span>
        </button>
      ))}
      <label htmlFor={noteId} className="spark-sr-only">
        A note for the agent
      </label>
      <input
        id={noteId}
        className="gh-note"
        value={note}
        maxLength={2_000}
        placeholder="Add a note (optional)"
        disabled={busy !== null}
        onChange={(event) => setNote(event.target.value)}
      />
    </div>
  );
}
