import type { GitHubPullRequestDetails, GitHubPullRequestSummary } from "@shared/github";

// An opened row and the review it leads to ask for the same pull request
// seconds apart: one read serves both. Short, because checks move on.
const FRESH_MS = 30_000;
const reads = new Map<string, { at: number; read: Promise<GitHubPullRequestDetails> }>();

export function readPullRequestDetails(cwd: string, pullRequest: GitHubPullRequestSummary): Promise<GitHubPullRequestDetails> {
  const key = `${cwd}\0${pullRequest.url}\0${pullRequest.headCommitOid ?? ""}`;
  const now = Date.now();
  for (const [old, entry] of reads) if (now - entry.at > FRESH_MS) reads.delete(old);
  const known = reads.get(key);
  if (known) return known.read;
  const read = window.spark.github.pullRequestDetails(cwd, pullRequest.number);
  reads.set(key, { at: now, read });
  read.catch(() => {
    if (reads.get(key)?.read === read) reads.delete(key);
  });
  return read;
}

const normalizedUrl = (url: string): string => url.replace(/\/+$/u, "").toLowerCase();

// Source Control can be in a different repository from the workspace the list
// belongs to, and a number names a pull request only within one repository.
export function isSamePullRequest(details: GitHubPullRequestDetails, repositoryUrl: string, pullRequest: GitHubPullRequestSummary): boolean {
  const expected = `${normalizedUrl(repositoryUrl)}/pull/${pullRequest.number}`;
  return (
    details.pullRequest.number === pullRequest.number &&
    normalizedUrl(details.pullRequest.url) === expected &&
    normalizedUrl(pullRequest.url) === expected
  );
}
