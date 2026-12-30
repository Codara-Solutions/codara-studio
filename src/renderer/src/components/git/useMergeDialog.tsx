import React, { useCallback, useState } from "react";
import type { GitHubMergeResult, GitHubPullRequestSummary } from "@shared/github";
import type { SourceLane } from "@shared/source-lanes";
import { unwrapIpcError } from "../../lib/ipc-error";
import { emitLocalToast } from "../../notifications/local-toast";
import { MergePullRequestDialog } from "./GitHubSection";

interface Ready {
  cwd: string;
  repository: string;
  pullRequest: GitHubPullRequestSummary;
}

// GitHub is read again first: the pull request the row shows may have moved
// on. The dialog then merges against the exact head commit it was shown.
async function readAgain(lane: SourceLane): Promise<Ready | null> {
  const watched = lane.pullRequest;
  if (!watched) return null;
  try {
    const status = await window.spark.github.status(lane.path, { refresh: true });
    if (status.kind !== "ready") {
      emitLocalToast("Could not reach GitHub", status.message, "danger");
      return null;
    }
    const pullRequest = status.pullRequest;
    const sameRepository = status.repository.nameWithOwner.toLowerCase() === watched.repository.toLowerCase();
    if (!sameRepository || !pullRequest || pullRequest.number !== watched.number || pullRequest.state !== "OPEN") {
      emitLocalToast(
        `#${watched.number} changed`,
        "Its branch no longer points at this open pull request. Nothing was merged.",
        "warning",
      );
      return null;
    }
    return { cwd: lane.path, repository: status.repository.nameWithOwner, pullRequest };
  } catch (cause) {
    emitLocalToast("Could not merge", unwrapIpcError(cause), "danger");
    return null;
  }
}

/** The panel's one merge dialog, for the tree and for the pull request list. */
export function useMergeDialog(onMerged: () => void): {
  mergeLane: (lane: SourceLane) => void;
  mergePullRequest: (ready: Ready) => void;
  dialog: React.ReactNode;
} {
  const [merge, setMerge] = useState<Ready | null>(null);
  const [result, setResult] = useState<GitHubMergeResult | null>(null);
  const mergePullRequest = useCallback((ready: Ready) => {
    setResult(null);
    setMerge(ready);
  }, []);
  const mergeLane = useCallback(
    (lane: SourceLane) => {
      void readAgain(lane).then((ready) => {
        if (ready) mergePullRequest(ready);
      });
    },
    [mergePullRequest],
  );
  const dialog = merge ? (
    <MergePullRequestDialog
      cwd={merge.cwd}
      repository={merge.repository}
      pullRequest={merge.pullRequest}
      previousResult={result}
      onResult={setResult}
      onClose={() => setMerge(null)}
      onMerged={() => {
        setMerge(null);
        onMerged();
      }}
    />
  ) : null;
  return { mergeLane, mergePullRequest, dialog };
}
