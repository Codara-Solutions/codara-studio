import type { GitHubPullRequestSummary, GitHubWorkQueueItem } from "@shared/github";
import type { PullRequestWatchEntry } from "@shared/pull-request-watch";
import type { SourceLane } from "@shared/source-lanes";
import { shortenRelative } from "../git-ui";
import {
  agentName,
  branchState,
  pullRequestFromSummary,
  pullRequestFromWatch,
  type BranchPlace,
  type BranchPullRequest,
  type BranchState,
} from "./branch-state";
import type { TreeTip } from "./tree-layout";

// Joins what the panel already read (its lanes, this branch's pull request,
// the open pull requests and the watcher) into one answer per branch. Pure.

export interface BranchTip {
  lane: SourceLane | null;
  pr: BranchPullRequest | null;
  agent: string | null;
  state: BranchState;
}

export interface BranchSources {
  /** Every checkout of the project. */
  lanes: readonly SourceLane[];
  watches: Readonly<Record<string, PullRequestWatchEntry>>;
  /** owner/name of the repository shown, once GitHub answered. */
  repository: string | null;
  /** This branch's own pull request, from the panel's status read. */
  own: GitHubPullRequestSummary | null;
  items: readonly GitHubWorkQueueItem[];
  /** By a checkout's path: which open branch its files would conflict with. */
  clashes?: Readonly<Record<string, string>>;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export function pullRequestOf(branch: string, lane: SourceLane | null, sources: BranchSources): BranchPullRequest | null {
  const { repository, own } = sources;
  const entry = lane?.workspaceId ? sources.watches[lane.workspaceId] : undefined;
  const watched = entry?.watching ? entry.pullRequest : null;
  const listed = repository
    ? sources.items.find(
        // A fork's branch can carry the same name as one here.
        (item) => item.kind === "pull-request" && same(item.repository, repository) && item.pullRequest.headBranch === branch && !item.pullRequest.isCrossRepository,
      )
    : undefined;
  const summary =
    repository && own?.state === "OPEN" && own.headBranch === branch ? own : listed?.kind === "pull-request" ? listed.pullRequest : null;
  if (!summary || !repository) return watched ? pullRequestFromWatch(watched) : null;
  if (!watched || watched.number !== summary.number) return pullRequestFromSummary(summary, repository);
  // The watcher reads more often than the list, so its word on checks wins.
  const fresh = pullRequestFromWatch(watched);
  if (!fresh) return null;
  const known = pullRequestFromSummary(summary, repository);
  return { ...known, title: fresh.title, draft: fresh.draft, checks: fresh.checks, failed: fresh.failed || (fresh.checks === "failing" ? known.failed : 0) };
}

export function branchTip(
  branch: string | null,
  lane: SourceLane | null,
  place: BranchPlace,
  sources: BranchSources,
): BranchTip {
  const pr = branch ? pullRequestOf(branch, lane, sources) : null;
  const state = branchState(lane, pr, place);
  const clash = lane ? sources.clashes?.[lane.path] : undefined;
  return {
    lane,
    pr,
    agent: agentName(lane),
    // Two open branches that would conflict: said on the row unless it has something nearer to say.
    state: clash && state.tone === "quiet" ? { ...state, tone: "bad", text: clash.replace(/ if both merge\.$/, "") } : state,
  };
}

/** The same answer for a row of the pull request list, whose branch may be a fork's or not on this computer. */
export function pullRequestTip(summary: GitHubPullRequestSummary, repository: string, sources: BranchSources): BranchTip {
  const here = sources.repository !== null && same(repository, sources.repository) && !summary.isCrossRepository;
  const lane = here ? (sources.lanes.find((item) => item.branch === summary.headBranch) ?? null) : null;
  const known = here ? pullRequestOf(summary.headBranch, lane, sources) : null;
  const pr = known?.number === summary.number ? known : pullRequestFromSummary(summary, repository);
  return { lane, pr, agent: agentName(lane), state: branchState(lane, pr, { local: true, pushed: true, listed: true }) };
}

/** How much each branch needs the user, for the tree's choice of which to draw. */
export function branchNeeds(sources: BranchSources): Map<string, number> {
  const lanes = new Map(sources.lanes.flatMap((lane) => (lane.branch ? [[lane.branch, lane] as const] : [])));
  const names = new Set([
    ...lanes.keys(),
    ...sources.items.flatMap((item) => (item.kind === "pull-request" ? [item.pullRequest.headBranch] : [])),
    ...(sources.own ? [sources.own.headBranch] : []),
  ]);
  const needs = new Map<string, number>();
  for (const name of names) {
    const { need } = branchTip(name, lanes.get(name) ?? null, { local: true, pushed: true, listed: true }, sources).state;
    if (need !== undefined) needs.set(name, need);
  }
  return needs;
}

/** What the row is called: what the work is about, before the branch's own name. */
export function tipTitle(tip: TreeTip, info: BranchTip, subject: string | undefined): string {
  const agent = info.lane?.agents[0];
  // A default name ("Claude Code") says nothing about the work.
  const task = agent?.taskSource === "default" || agent?.taskSource === "tab-shared" ? null : agent?.task;
  return info.pr?.title ?? task ?? (tip.hash ? subject : null) ?? tip.branch ?? "Not on a branch";
}

/** Without an agent or a pull request the branch's name is the only way to know which one it is. */
export function tipLine(tip: TreeTip, info: BranchTip, age: string | undefined, title: string): string {
  const who = info.agent ?? (info.pr || title === tip.branch ? null : (tip.remote ?? tip.branch));
  const when = info.agent || info.pr || !age ? null : shortenRelative(age);
  return [who, info.state.text, when].filter(Boolean).join(" · ");
}
