import { useEffect, useState } from "react";
import type { GitHubPullRequestDetails } from "@shared/github";
import type { PaneChatFile } from "@shared/pane-chat-files";
import { BranchIcon, CopyIcon, RefreshIcon } from "../git/git-ui";
import { ExternalLinkIcon, FileIcon } from "../icons";
import { useConversationLinks } from "./TerminalLinkMenu";
import "./chat-pull-request.css";

interface Props {
  cwd: string;
  files: PaneChatFile[];
  onShowEdit?: (path: string) => void;
  onOpenInStudio: () => void;
  onDraft?: (text: string) => void;
}

type Snapshot = { repository: string; details: GitHubPullRequestDetails } | { message: string };

const changed = { message: "The branch or pull request changed while loading. Refresh to check again." };
const normalized = (url: string) => url.replace(/\/+$/, "").toLowerCase();

export async function readChatPullRequest(
  cwd: string,
  { git, github }: Pick<typeof window.spark, "git" | "github"> = window.spark,
): Promise<Snapshot> {
  try {
    const [branch, status] = await Promise.all([
      git.currentBranch(cwd),
      github.status(cwd, { refresh: true }),
    ]);
    if (status.kind !== "ready") return { message: status.message };
    if (!branch) return { message: "No current Git branch found in this workspace." };
    const { repository, pullRequest: pr } = status;
    if (!pr) {
      if (branch !== await git.currentBranch(cwd)) return changed;
      return { message: `No pull request found for ${branch} in ${repository.nameWithOwner}.` };
    }

    // A fork can have a branch with the exact same name. The projection
    // identifies the head repository only for a same-repository PR.
    if (pr.isCrossRepository) return { message: "This pull request comes from a fork. Studio cannot verify its source branch here." };
    if (pr.isCrossRepository == null) return { message: "GitHub did not identify the source repository." };
    const remote = new URL(repository.url);
    const base = `${remote.origin}/${repository.nameWithOwner}`.toLowerCase();
    if (remote.protocol !== "https:" || normalized(repository.url) !== base) return changed;
    const expected = `${base}/pull/${pr.number}`;
    if (pr.headBranch !== branch || normalized(pr.url) !== expected) return changed;

    // Looking up a number resolves the remote again. Never mix a new
    // repository, target or revision into the earlier branch snapshot.
    const details = await github.pullRequestDetails(cwd, pr.number);
    const next = details.pullRequest;
    if (next.number !== pr.number || normalized(next.url) !== expected ||
        next.isCrossRepository !== false || next.headBranch !== branch ||
        next.baseBranch !== pr.baseBranch || next.headCommitOid !== pr.headCommitOid ||
        branch !== await git.currentBranch(cwd)) return changed;
    return { repository: repository.nameWithOwner, details };
  } catch {
    return { message: "Could not load the pull request. Refresh to try again." };
  }
}

function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="chat-change-count"><span>+{additions}</span><span>−{deletions}</span></span>;
}

function ChangedFiles({ details, files, cwd, onShowEdit }: Pick<Props, "files" | "cwd" | "onShowEdit"> & { details: GitHubPullRequestDetails }) {
  const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  const paths = new Map<string, string>();
  for (const { path, previousPath } of files) {
    for (const name of [path, previousPath]) {
      if (name) paths.set(name.startsWith(root) ? name.slice(root.length) : name, path);
    }
  }
  const matches = details.files.filter(file => paths.has(file.path)).length;
  return <>
    <div className="chat-pr-files">
      <strong>{details.changedFiles} changed {details.changedFiles === 1 ? "file" : "files"}</strong>
      <Counts {...details} />
    </div>
    <div className="chat-pr-note">
      {details.filesTruncated && `Showing ${details.files.length} of ${details.changedFiles} files. `}
      {matches === 1 ? "1 listed path also appears" : `${matches} listed paths also appear`} in this reply.
    </div>
    <ul className="chat-pr-list">
      {details.files.map(file => {
        const split = file.path.lastIndexOf("/") + 1;
        return <li key={file.path}>
          <FileIcon />
          <bdi><span>{file.path.slice(0, split)}</span>{file.path.slice(split)}</bdi>
          {paths.has(file.path) && <button type="button" className="chat-pr-match"
            onClick={() => onShowEdit?.(paths.get(file.path)!)}
            title="See the edits to this path in the reply. The PR may differ.">In this reply</button>}
          <Counts {...file} />
        </li>;
      })}
    </ul>
  </>;
}

function review(decision?: string) {
  if (decision === "APPROVED") return "Approved";
  if (decision === "CHANGES_REQUESTED") return "Changes requested";
  if (decision === "REVIEW_REQUIRED") return "Review required";
  return "No decision";
}

export function PullRequestOverview({ snapshot, refresh, ...props }: Props & { snapshot: Snapshot | null; refresh(): void }) {
  const [notice, setNotice] = useState("");
  const links = useConversationLinks(action => { if (action === "codara") props.onOpenInStudio(); });
  const refreshButton = <button type="button" onClick={refresh}><RefreshIcon /> Refresh</button>;
  if (!snapshot || "message" in snapshot) {
    return <div className="chat-pr-empty">
      <BranchIcon />
      <div role="status">{snapshot?.message ?? "Looking up the current branch on GitHub…"}</div>
      {snapshot && refreshButton}
    </div>;
  }
  const { repository, details } = snapshot;
  const { pullRequest: pr } = details;
  const { checks } = pr;
  const state = pr.state === "MERGED" ? "Merged" : pr.state === "CLOSED" ? "Closed" : pr.isDraft ? "Draft" : "Open";
  const url = pr.url.replace(/\/+$/, "");
  const copy = () => {
    void window.spark.clipboard.writeText(url).then(
      () => setNotice("Link copied"),
      () => setNotice("Could not copy the link."),
    );
  };
  const draft = () => {
    const revision = pr.headCommitOid ? ` at commit ${pr.headCommitOid}` : "";
    props.onDraft?.(`Review ${url}${revision}. Report bugs, regressions and missing tests with file and line references. Leave the code and GitHub unchanged.`);
  };

  return <div className="chat-pr-overview">
    <div className="chat-pr-repo">
      <span data-state={state}>{state}</span>
      <bdi>{repository} #{pr.number}</bdi>
      {refreshButton}
    </div>
    <h2 dir="auto">{pr.title}</h2>
    <div className="chat-pr-branches">
      <BranchIcon /> Current branch <code>{pr.headBranch}</code> → <code>{pr.baseBranch}</code>
      {pr.headCommitOid && <code title={pr.headCommitOid}>PR head {pr.headCommitOid.slice(0, 7)}</code>}
      {details.author && <bdi>by @{details.author}</bdi>}
    </div>
    <div className="chat-pr-actions">
      <button type="button" aria-haspopup="menu" onClick={event => links.onLink(event, url)}><ExternalLinkIcon /> Open on GitHub</button>
      <button type="button" onClick={copy} onBlur={() => setNotice("")}>
        <CopyIcon /> {notice === "Link copied" ? notice : "Copy link"}
      </button>
      {props.onDraft && <button type="button" onClick={draft}>Draft review request</button>}
      {notice && notice !== "Link copied" && <span role="status">{notice}</span>}
    </div>
    <div className="chat-pr-status">
      <div><strong>Review</strong><span data-state={pr.reviewDecision}>{review(pr.reviewDecision)}</span></div>
      <div>
        <strong>Checks</strong>
        {checks.total === 0 && "No checks reported"}
        {checks.failed > 0 && <span data-state="failed">{checks.failed} failed</span>}
        {checks.pending > 0 && <span data-state="pending">{checks.pending} pending</span>}
        {checks.successful > 0 && <span data-state="passed">{checks.successful} passed</span>}
        <button type="button" aria-haspopup="menu" onClick={event => links.onLink(event, url + "/checks")}>View checks <ExternalLinkIcon size={12} /></button>
      </div>
    </div>
    <ChangedFiles onShowEdit={props.onShowEdit} cwd={props.cwd} files={props.files} details={details} />
    {links.menuNode}
  </div>;
}

function BranchSnapshot(props: Props & { refresh(): void }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  useEffect(() => {
    let active = true;
    // Strict Mode can tear down the first mount before a GitHub read starts.
    queueMicrotask(async () => {
      if (!active) return;
      const next = await readChatPullRequest(props.cwd);
      if (active) setSnapshot(next);
    });
    return () => { active = false; };
  }, [props.cwd]);
  return <PullRequestOverview {...props} snapshot={snapshot} />;
}

export default function ChatPullRequest(props: Props) {
  const [version, setVersion] = useState(0);
  return <div className="chat-pr">
    <BranchSnapshot key={`${version}:${props.cwd}`} {...props} refresh={() => setVersion(v => v + 1)} />
  </div>;
}
