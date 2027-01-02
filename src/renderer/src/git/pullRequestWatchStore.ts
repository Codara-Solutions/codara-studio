import { useSyncExternalStore } from "react";
import type { PullRequestWatchEntry, PullRequestWatchState } from "@shared/pull-request-watch";

// What the pull request watcher (src/main/github-ci-watch.ts) says about
// each workspace's branch: its pull request and checks, or that its
// repository is switched off. One subscription for the whole window; rail
// rows read it through the hook below.

let entries: Record<string, PullRequestWatchEntry> = {};
let started = false;
// The watcher forgets a pull request when its worktree goes, and a merge is
// final: what it saw merged is remembered, so a merged one never reads as
// unknown again.
const MERGED_KEY = "codara.pullRequests.merged:v1";
const MERGED_MAX = 200;
let known: ReadonlyMap<string, KnownPullRequest> | null = null;

export type KnownPullRequest = Pick<PullRequestWatchState, "phase" | "checks">;

function readMerged(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(MERGED_KEY) ?? "[]") as unknown;
    return Array.isArray(saved) ? saved.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

/** One address per pull request, whatever tab or letter case a link names. */
export function pullRequestKey(url: string): string | null {
  const match = /^https:\/\/(?:www\.)?([^/]+\/[^/]+\/[^/]+\/pull\/\d+)(?:[/?#]|$)/i.exec(url);
  return match ? match[1].toLowerCase() : null;
}

function knownPullRequests(): ReadonlyMap<string, KnownPullRequest> {
  if (known) return known;
  const merged = readMerged();
  const next = new Map<string, KnownPullRequest>(merged.map((key) => [key, { phase: "merged", checks: "none" }]));
  const before = merged.length;
  for (const entry of Object.values(entries)) {
    const key = entry.watching ? pullRequestKey(entry.pullRequest.url) : null;
    if (!key || !entry.watching || next.get(key)?.phase === "merged") continue;
    next.set(key, entry.pullRequest);
    if (entry.pullRequest.phase === "merged") merged.push(key);
  }
  if (merged.length > before) {
    try {
      localStorage.setItem(MERGED_KEY, JSON.stringify(merged.slice(-MERGED_MAX)));
    } catch {
      // Storage full or off: the state then lasts as long as the watch does.
    }
  }
  known = next;
  return next;
}

function changed(): void {
  known = null;
  knownPullRequests();
  for (const listener of listeners) listener();
}
const listeners = new Set<() => void>();

function put(workspaceId: string, entry: PullRequestWatchEntry | null): void {
  const next = { ...entries };
  if (entry) next[workspaceId] = entry;
  else delete next[workspaceId];
  entries = next;
  changed();
}

function start(): void {
  if (started) return;
  started = true;
  const api = window.spark?.pullRequestWatch;
  if (!api) return;
  // A change that lands while the first list is in flight is newer than it.
  const changedDuringLoad = new Set<string>();
  let loaded = false;
  api.onChanged(({ workspaceId, entry }) => {
    if (!loaded) changedDuringLoad.add(workspaceId);
    put(workspaceId, entry);
  });
  void api
    .list()
    .then((listed) => {
      const next: Record<string, PullRequestWatchEntry> = {};
      for (const entry of listed) next[entry.workspaceId] = entry;
      for (const id of changedDuringLoad) {
        if (entries[id]) next[id] = entries[id];
        else delete next[id];
      }
      entries = next;
      changed();
    })
    .catch(() => undefined)
    .finally(() => {
      loaded = true;
    });
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A workspace's pull request watch, or null when its branch has none. */
export function usePullRequestWatch(workspaceId: string | null | undefined): PullRequestWatchEntry | null {
  return useSyncExternalStore(subscribe, () => (workspaceId ? entries[workspaceId] ?? null : null));
}

/** Every workspace's pull request watch, by workspace id. */
export function usePullRequestWatches(): Readonly<Record<string, PullRequestWatchEntry>> {
  return useSyncExternalStore(subscribe, () => entries);
}

/** The pull requests whose state Studio knows, by pullRequestKey: any workspace's, and those it saw merged. */
export function useKnownPullRequests(): ReadonlyMap<string, KnownPullRequest> {
  return useSyncExternalStore(subscribe, knownPullRequests);
}

/** Switches the watcher on or off for a repository ("owner/name"). */
export function setRepositoryWatched(repository: string, watched: boolean): Promise<boolean> {
  return window.spark.pullRequestWatch.setRepositoryWatched(repository, watched);
}
