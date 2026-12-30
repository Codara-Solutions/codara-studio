import React, { useEffect, useState } from "react";
import type { GitHubPullRequestSummary } from "@shared/github";
import { DiffNumbers } from "../ChangeRow";
import FixWithAgentButton from "../fix/FixWithAgentButton";
import MadeBy from "../MadeBy";
import { pullRequestStep } from "../tree/branch-state";
import { pullRequestTip, type BranchSources } from "../tree/branch-tips";
import AskToFix from "./AskToFix";
import { openAgent } from "./given-tasks";
import { isSamePullRequest, readPullRequestDetails } from "./pull-request-details";
import { Facts, ListRow, OpenOnGitHub, shortAge } from "./RowParts";
import { useSourceAgents } from "./SourceAgents";

/** What only the pull request of the branch checked out here can do. */
export interface OwnPullRequest {
  repository: string;
  repositoryUrl: string;
  pullRequest: GitHubPullRequestSummary;
  markingReady: boolean;
  readyError: string | null;
  onMarkReady: () => void;
}

export default function PullRequestRow({
  cwd,
  repository,
  repositoryUrl,
  pullRequest,
  own,
  sources,
  open,
  onToggle,
  onSeeChanges,
  onMerge,
}: {
  cwd: string;
  repository: string;
  repositoryUrl: string;
  pullRequest: GitHubPullRequestSummary;
  own: OwnPullRequest | null;
  sources: BranchSources;
  open: boolean;
  onToggle: () => void;
  onSeeChanges: (() => void) | null;
  onMerge: (repository: string, pullRequest: GitHubPullRequestSummary) => void;
}): React.ReactElement {
  const { lane, pr, state, agent } = pullRequestTip(pullRequest, repository, sources);
  const closed = pullRequest.state !== "OPEN";
  const says = closed ? (pullRequest.state === "MERGED" ? "Merged" : "Closed") : state.text;
  return (
    <ListRow
      testId="pull-request-row"
      title={pullRequest.title}
      open={open}
      onToggle={onToggle}
      sub={
        <>
          <span className="gh-dot" data-tone={closed ? undefined : state.tone} aria-hidden />
          <span className="scm-truncate">{[says, shortAge(pullRequest.createdAt ?? pullRequest.updatedAt)].filter(Boolean).join(" · ")}</span>
        </>
      }
    >
      {() => (
        <PullRequestBody
          cwd={cwd}
          repository={repository}
          repositoryUrl={repositoryUrl}
          pullRequest={pullRequest}
          own={own}
          lane={lane}
          pr={pr!}
          agent={agent}
          mergeable={state.action === "merge"}
          onSeeChanges={onSeeChanges}
          onMerge={onMerge}
        />
      )}
    </ListRow>
  );
}

function PullRequestBody({
  cwd,
  repository,
  repositoryUrl,
  pullRequest,
  own,
  lane,
  pr,
  agent,
  mergeable,
  onSeeChanges,
  onMerge,
}: Pick<Parameters<typeof PullRequestRow>[0], "cwd" | "repository" | "repositoryUrl" | "pullRequest" | "own" | "onSeeChanges" | "onMerge"> & {
  lane: ReturnType<typeof pullRequestTip>["lane"];
  pr: NonNullable<ReturnType<typeof pullRequestTip>["pr"]>;
  agent: string | null;
  /** False while an agent works on the branch or asks something. */
  mergeable: boolean;
}): React.ReactElement {
  const { onOpenChat, onOpenWorktree } = useSourceAgents();
  // Read only now that the row is open, and again when its commit changes.
  const text = useDescription(cwd, repositoryUrl, pullRequest);
  const isOpen = pullRequest.state === "OPEN";
  const step = isOpen ? pullRequestStep(pr, lane !== null || own !== null) : null;
  const { checks } = pullRequest;
  const rows = checks.failed + checks.pending > 0 ? checks.rows : undefined;
  const chat = lane?.agents.map(openAgent).find((entry) => entry !== null);
  const fixKind = step === "fix-checks" ? "checks" : step === "fix-conflicts" ? "behind" : null;
  return (
    <>
      {text ? <p className="gh-text">{text}</p> : null}
      <Facts
        rows={[
          agent || pullRequest.author ? ["Made by", <MadeBy key="by" agent={agent} person={pullRequest.author} />] : null,
          pullRequest.changedFiles === undefined
            ? null
            : [
                "Changed",
                <React.Fragment key="changed">
                  <span>{pullRequest.changedFiles === 1 ? "1 file" : `${pullRequest.changedFiles} files`}</span>
                  <DiffNumbers stat={{ additions: pullRequest.additions ?? 0, deletions: pullRequest.deletions ?? 0, binary: false }} />
                  <span className="spark-sr-only">
                    {pullRequest.additions} lines added, {pullRequest.deletions} removed
                  </span>
                </React.Fragment>,
              ],
          ["Checks", checks.total === 0 ? "None" : `${checks.successful} of ${checks.total} passed`],
          isOpen && pr.checks !== "failing" && (pr.conflicts || pr.held) ? ["Merge", pr.conflicts ? `Conflicts with ${pullRequest.baseBranch}` : pr.held] : null,
          ["Branch", <span key="branch" className="tree-branch" title={`${pullRequest.headBranch} into ${pullRequest.baseBranch}`}>{pullRequest.headBranch}</span>],
          ["Number", `#${pullRequest.number}`],
        ]}
      />
      {rows?.length ? (
        <div className="scm-checks" role="list" aria-label="Pull request checks">
          {rows.map((row, index) => (
            <div key={index} role="listitem" className="scm-check">
              <span className="scm-truncate" title={row.name}>{row.name}</span>
              <span data-check={row.state}>{row.state}</span>
            </div>
          ))}
          {checks.total > rows.length ? <div className="tree-note">GitHub has all {checks.total} checks.</div> : null}
        </div>
      ) : null}
      {own?.readyError ? <div role="alert" className="tree-note is-bad">{own.readyError}</div> : null}
      <div className="tree-actions">
        {fixKind && lane ? (
          <AskToFix lane={lane} pr={pr} kind={fixKind} />
        ) : fixKind ? (
          <FixWithAgentButton cwd={cwd} kind={fixKind} label="Ask an agent to fix it" title="Pick an agent for this" className="tree-do is-main" />
        ) : null}
        {step === "merge" && mergeable ? (
          <button type="button" className="tree-do is-main" title="Asks once more before it merges" onClick={() => onMerge(repository, pullRequest)}>
            Merge into {pullRequest.baseBranch}
          </button>
        ) : null}
        {own && isOpen && pullRequest.isDraft ? (
          <button
            type="button"
            className="tree-do is-main"
            title="Tells reviewers it is ready"
            disabled={own.markingReady || !pullRequest.headCommitOid}
            onClick={own.onMarkReady}
          >
            {own.markingReady ? "Marking ready…" : "Mark ready"}
          </button>
        ) : null}
        {onSeeChanges ? (
          <button type="button" className="tree-do" aria-haspopup="dialog" onClick={onSeeChanges}>
            See the changes
          </button>
        ) : null}
        {own && isOpen ? (
          <FixWithAgentButton cwd={cwd} kind="review" label="Address review comments" title="Send the open review comments to an agent" className="tree-do" />
        ) : null}
        {chat ? (
          <button type="button" className="tree-do" onClick={() => onOpenChat(chat.paneId)}>
            Open its chat
          </button>
        ) : null}
        {lane && !lane.own && !lane.missing ? (
          <button type="button" className="tree-do" onClick={() => onOpenWorktree(lane)}>
            Open worktree
          </button>
        ) : null}
        <OpenOnGitHub url={pullRequest.url} />
      </div>
    </>
  );
}

function useDescription(cwd: string, repositoryUrl: string, pullRequest: GitHubPullRequestSummary): string | null {
  const { headCommitOid, url } = pullRequest;
  const key = `${cwd}\0${url}\0${headCommitOid ?? ""}`;
  const [read, setRead] = useState<{ key: string; text: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    readPullRequestDetails(cwd, pullRequest).then(
      (details) => {
        // Without it the row still has every fact the list brought.
        if (!cancelled && isSamePullRequest(details, repositoryUrl, pullRequest)) setRead({ key, text: details.body });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
    // The key says which pull request, and which commit of it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return read?.key === key && read.text ? read.text : null;
}
