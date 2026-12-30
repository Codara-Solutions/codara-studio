import type { GitHubPullRequestSummary } from "@shared/github";
import type { PullRequestChecks, PullRequestWatchState } from "@shared/pull-request-watch";
import type { SourceLane } from "@shared/source-lanes";

// What one open branch says about itself: the words of its second line, the
// colour of its dot, and the one button it offers. The tree and the Pull
// requests list both read it here, so they never disagree. Pure
// (scripts/test-source-branch-state.cjs).

/** bad: failed or conflicts. ok: ready to merge. work: an agent is at it. wait: asks the user. */
export type BranchTone = "bad" | "ok" | "work" | "wait" | "quiet";
export type BranchAction = "fix-checks" | "fix-conflicts" | "merge" | "open-agent";

export interface BranchPullRequest {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  checks: PullRequestChecks;
  failed: number;
  /** GitHub cannot merge it into its base. */
  conflicts: boolean;
  /** Why it cannot merge although its checks allow it; null when nothing is known against it. */
  held: string | null;
  base: string | null;
  repository: string;
  /** GitHub's own answer, when the list or this branch's read brought one. */
  summary: GitHubPullRequestSummary | null;
}

export interface BranchState {
  tone: BranchTone;
  text: string;
  /** An agent is at work right now. */
  live: boolean;
  action: BranchAction | null;
  /** Lowest first; undefined when nothing is asked of the user. */
  need?: number;
}

export function pullRequestFromSummary(summary: GitHubPullRequestSummary, repository: string): BranchPullRequest {
  const { checks } = summary;
  return {
    number: summary.number,
    title: summary.title,
    url: summary.url,
    draft: summary.isDraft,
    checks: checks.failed > 0 ? "failing" : checks.pending > 0 ? "pending" : checks.total > 0 ? "passing" : "none",
    failed: checks.failed,
    conflicts: summary.mergeStateStatus === "DIRTY",
    held: heldBy(summary),
    base: summary.baseBranch,
    repository,
    summary,
  };
}

export function pullRequestFromWatch(watch: PullRequestWatchState): BranchPullRequest | null {
  if (watch.phase !== "open" && watch.phase !== "draft") return null;
  return {
    number: watch.number,
    title: watch.title,
    url: watch.url,
    draft: watch.phase === "draft",
    checks: watch.checks,
    failed: watch.failed.length,
    conflicts: false,
    held: null,
    base: null,
    repository: watch.repository,
    summary: null,
  };
}

function heldBy(summary: GitHubPullRequestSummary): string | null {
  if (summary.reviewDecision === "CHANGES_REQUESTED") return "A reviewer asked for changes";
  if (summary.reviewDecision === "REVIEW_REQUIRED") return "Waiting for a review";
  switch (summary.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
      return null;
    case "BEHIND":
      return `Needs the latest ${summary.baseBranch}`;
    case "BLOCKED":
      return "GitHub does not allow the merge yet";
    default:
      return "GitHub is still checking it";
  }
}

/** The one step an open pull request asks for, whatever its agent is doing. */
export function pullRequestStep(pr: BranchPullRequest, checkedOut: boolean): BranchAction | null {
  // A fix is read and made in the branch's own folder.
  if (pr.checks === "failing") return checkedOut ? "fix-checks" : null;
  if (pr.conflicts) return checkedOut ? "fix-conflicts" : null;
  return pr.checks === "pending" || pr.draft || pr.held ? null : "merge";
}

const files = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;

/** "Claude Code · api" is Claude Code. */
export function agentName(lane: Pick<SourceLane, "agents"> | null): string | null {
  const name = lane?.agents[0]?.name.split(" · ")[0].trim();
  return name || null;
}

export interface BranchPlace {
  /** This computer has the branch. */
  local: boolean;
  /** A remote has it. */
  pushed: boolean;
  /** GitHub's open pull requests were read, so "none" is a fact. */
  listed: boolean;
  /** Files not committed in this checkout, which the panel knows before the lane is read again. */
  unsaved?: number;
}

export function branchState(
  lane: SourceLane | null,
  pr: BranchPullRequest | null,
  place: BranchPlace,
): BranchState {
  const agent = lane?.agents[0];
  const changed = Math.max(lane?.changes?.fileCount ?? 0, place.unsaved ?? 0);
  if (lane?.missing) return { tone: "quiet", text: "Its folder is missing", live: false, action: null };
  if (agent?.state === "needs-you") {
    return { tone: "wait", text: "Needs you", live: false, action: agent.target ? "open-agent" : null, need: 0 };
  }
  if (lane?.agents.some((line) => line.state === "needs-you")) return { tone: "wait", text: "Needs you", live: false, action: null, need: 0 };
  if (lane?.agents.some((line) => line.state === "working")) {
    return { tone: "work", text: changed > 0 ? `Working, ${files(changed)} so far` : "Working", live: true, action: null, need: 3 };
  }
  if (pr) {
    const action = pullRequestStep(pr, lane !== null);
    if (pr.checks === "failing") {
      return { tone: "bad", text: pr.failed > 1 ? `${pr.failed} checks failed` : "A check failed", live: false, action, need: 1 };
    }
    if (pr.conflicts) return { tone: "bad", text: `Conflicts with ${pr.base ?? "main"}`, live: false, action, need: 1 };
    if (pr.checks === "pending") return { tone: "quiet", text: "Checks are running", live: false, action: null, need: 4 };
    if (pr.draft) return { tone: "quiet", text: "Draft", live: false, action: null, need: 5 };
    if (pr.held) return { tone: "quiet", text: pr.held, live: false, action: null, need: 5 };
    return { tone: "ok", text: "Ready to merge", live: false, action, need: 2 };
  }
  if (agent) {
    const text = changed > 0 ? `${files(changed)} changed` : "Nothing changed yet";
    return { tone: "quiet", text: agent.state === "done" ? `Done, ${text.toLowerCase()}` : text, live: false, action: null, need: 6 };
  }
  if (lane) return { tone: "quiet", text: changed > 0 ? `${files(changed)} changed` : "Nothing changed yet", live: false, action: null };
  if (!place.local) return { tone: "quiet", text: "Not on this computer", live: false, action: null };
  const text = !place.pushed ? "Only on this computer" : place.listed ? "No pull request" : "Pushed";
  return { tone: "quiet", text, live: false, action: null };
}
