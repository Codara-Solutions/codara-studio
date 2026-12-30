import React, { useState } from "react";
import type { GitHubWorkQueueItem } from "@shared/github";
import GiveToAgent from "./GiveToAgent";
import { givenLine, issueTask, useGiven } from "./given-tasks";
import { Facts, ListRow, OpenOnGitHub, shortAge } from "./RowParts";
import { useSourceAgents } from "./SourceAgents";

type IssueItem = Extract<GitHubWorkQueueItem, { kind: "issue" }>;

export default function IssueRow({
  item,
  base,
  open,
  busy,
  onToggle,
  onOpenItem,
}: {
  item: IssueItem;
  /** Where a new agent's branch starts; undefined leaves it to the project's own default. */
  base: string | undefined;
  open: boolean;
  busy: boolean;
  onToggle: () => void;
  /** Its worktree or run when it has one, else a draft in Chat. */
  onOpenItem: () => void;
}): React.ReactElement {
  const { issue, link } = item;
  const { agents, workspaceId, onOpenChat } = useSourceAgents();
  const given = useGiven(item.key, agents);
  // Which hand-over the user wants to replace, by its time.
  const [replaced, setReplaced] = useState<number | null>(null);
  const count = issue.comments ?? 0;
  const comments = count === 0 ? null : `${count === 100 ? "100+" : count} comment${count === 1 ? "" : "s"}`;
  const facts = [issue.author, shortAge(issue.createdAt ?? issue.updatedAt), comments].filter(Boolean).join(" · ");
  const linked = link?.run || link?.matchCount === 1 ? link : null;
  const choosing = workspaceId !== null && (replaced === (given?.at ?? 0) || (!given && !linked));
  return (
    <ListRow
      testId="issue-row"
      title={issue.title}
      open={open}
      onToggle={onToggle}
      sub={
        given || linked ? (
          <span className="scm-truncate">{given ? givenLine(given) : `In ${linked!.workspaceName}`}</span>
        ) : (
          <>
            <span className="scm-truncate" style={{ flex: "0 1 auto" }}>{facts || `#${issue.number}`}</span>
            {issue.labels[0] ? <span className="tree-tag" title={issue.labels.join(", ")}>{issue.labels[0]}</span> : null}
          </>
        )
      }
    >
      {() => (
        <>
          {issue.excerpt ? (
            <p className="gh-text">
              {issue.excerpt}
              {issue.excerptTruncated ? "…" : ""}
            </p>
          ) : null}
          <Facts
            rows={[
              ["Assigned", issue.assignees?.length ? <span className="scm-truncate">{issue.assignees.join(", ")}</span> : "Nobody yet"],
              ["Number", `#${issue.number}`],
            ]}
          />
          {choosing ? (
            <>
              <div className="gh-give-label">Give it to</div>
              <GiveToAgent
                taskKey={item.key}
                text={async ({ newAgent }) => issueTask(item.repository, issue.number, issue.url, newAgent)}
                start={{ workspace: workspaceId!, place: "own worktree", worktree: { ...(base ? { base } : {}), purpose: `issue ${issue.number} ${issue.title}`.slice(0, 120) } }}
              />
            </>
          ) : null}
          <div className="tree-actions">
            {given ? (
              <button type="button" className="tree-do is-main" onClick={() => onOpenChat(given.paneId)}>
                Open its chat
              </button>
            ) : null}
            {linked ? (
              <button type="button" className="tree-do is-main" disabled={busy} onClick={onOpenItem}>
                {linked.run ? "Open run" : "Open worktree"}
              </button>
            ) : null}
            {!choosing && workspaceId ? (
              <button type="button" className="tree-do" onClick={() => setReplaced(given?.at ?? 0)}>
                Give it to another agent
              </button>
            ) : null}
            {!link ? (
              <button type="button" className="tree-do" disabled={busy} title="Pick an agent and read the message before it goes" onClick={onOpenItem}>
                Draft in Chat…
              </button>
            ) : null}
            <OpenOnGitHub url={issue.url} />
          </div>
        </>
      )}
    </ListRow>
  );
}
