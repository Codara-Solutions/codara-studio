import React, { useState } from "react";
import type { GitFixKind } from "@shared/git-fix";
import type { SourceLane } from "@shared/source-lanes";
import { unwrapIpcError } from "../../../lib/ipc-error";
import { emitLocalToast } from "../../../notifications/local-toast";
import FixWithAgentButton from "../fix/FixWithAgentButton";
import type { BranchPullRequest } from "../tree/branch-state";
import GiveToAgent, { giveToOpenAgent } from "./GiveToAgent";
import { givenLine, openAgent, useGiven } from "./given-tasks";
import { useSourceAgents } from "./SourceAgents";

/**
 * A failed check or a conflict, for the agent that works on the branch. With
 * none there, the user picks one. A new commit is a new question.
 */
export default function AskToFix({
  lane,
  pr,
  kind,
}: {
  lane: SourceLane;
  pr: BranchPullRequest;
  kind: Extract<GitFixKind, "checks" | "behind">;
}): React.ReactElement {
  const { agents } = useSourceAgents();
  const key = `${pr.url}@${pr.summary?.headCommitOid ?? ""}:${kind}`;
  const given = useGiven(key, agents);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { workspaceId } = lane;
  if (!workspaceId) {
    return (
      <FixWithAgentButton
        cwd={lane.path}
        kind={kind}
        label="Ask an agent to fix it"
        title="Pick an agent for this"
        className="tree-do is-main"
      />
    );
  }
  if (given) return <div className="tree-note">{givenLine(given)}</div>;

  const owner = lane.agents.map(openAgent).find((agent) => agent !== null) ?? null;
  const prompt = async (): Promise<string> => {
    const result = await window.spark.gitFix.prepare({ cwd: lane.path, kind });
    if (!result.ok) throw new Error(result.error);
    return owner ? result.request.prompt : `${result.request.prompt}\n\nThe branch is checked out in ${lane.path}. Work there.`;
  };
  const ask = async (): Promise<void> => {
    if (!owner) {
      setOpen((value) => !value);
      return;
    }
    setBusy(true);
    try {
      await giveToOpenAgent(key, owner, await prompt());
    } catch (cause) {
      emitLocalToast(`Could not ask ${owner.name}`, unwrapIpcError(cause), "danger");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className="tree-do is-main"
        data-git-fix={kind}
        aria-expanded={owner ? undefined : open}
        disabled={busy}
        title={kind === "checks" ? "The agent gets the failed checks and their logs" : "The agent brings in the latest changes and solves the conflicts"}
        onClick={() => void ask()}
      >
        {busy ? "Reading what failed…" : `Ask ${owner?.name ?? "an agent"} to fix it`}
      </button>
      {open && !owner ? <GiveToAgent taskKey={key} text={prompt} start={{ workspace: workspaceId, place: "in this branch" }} /> : null}
    </>
  );
}
