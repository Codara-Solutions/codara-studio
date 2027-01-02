// codara_watch_pull_request: an agent asks to be woken when its pull request
// needs something, instead of keeping a command running that polls GitHub.
// github-ci-watch.ts follows the branch of every workspace and speaks up only
// when checks fail; this follows one pull request for the one agent that
// asked, and also tells it about passed checks, comments, reviews, conflicts
// and the end. A pull request followed here is left out of the other's lines.
//
// What people write on a pull request never reaches the line: it is given to
// an agent as Studio's own words, so it only says who wrote and how many.
//
// createPullRequestAgentWatch takes its effects as dependencies;
// github-ci-watch.ts wires GitHub and the panes.

import { cleanCheckName } from "@shared/pull-request-watch";

export const AGENT_WATCH_TICK_MS = 60_000;
/** Nothing new for an hour: every five minutes is enough. */
export const AGENT_WATCH_QUIET_AFTER_MS = 60 * 60_000;
export const AGENT_WATCH_QUIET_TICK_MS = 5 * 60_000;
/** A chat Studio did not reopen after a restart. */
export const AGENT_WATCH_ALONE_MS = 24 * 60 * 60_000;
export const AGENT_WATCH_MAX = 50;
const REMARKS_KEPT = 500;

export interface WatchedPullRequest {
  host: string;
  /** owner/name, lowercase. */
  repository: string;
  number: number;
}

export interface PullRequestRemark {
  /** "c12", "r12" or "i12": comment, review and inline comment ids overlap. */
  id: string;
  author: string;
  review?: "approved" | "changes";
}

export interface PullRequestLook {
  phase: "open" | "draft" | "merged" | "closed";
  headOid: string;
  failed: string[];
  pending: number;
  passed: number;
  /** Null while GitHub still works it out. */
  conflict: boolean | null;
  remarks: PullRequestRemark[];
}

export interface AgentWatch extends WatchedPullRequest {
  paneId: string;
  /** What the agent was last told about, or saw when it asked. */
  told: { checks: string; conflict: boolean; remarks: string[] };
  /** When it last had news, and since when its agent is gone (0 while it is there). */
  newsAt: number;
  aloneSince: number;
}

export interface AgentWatchDeps {
  look(pullRequest: WatchedPullRequest): Promise<PullRequestLook>;
  pane(paneId: string): "free" | "busy" | "gone";
  tell(paneId: string, line: string): Promise<boolean>;
  load(): Promise<AgentWatch[]>;
  save(watches: AgentWatch[]): Promise<void>;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  log(message: string): void;
}

export function parsePullRequestUrl(value: unknown): WatchedPullRequest | null {
  const match = typeof value === "string" ? /^https:\/\/([a-z0-9.-]+)\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d{0,9})(?:[/?#]|$)/i.exec(value.trim()) : null;
  return match ? { host: match[1].toLowerCase(), repository: match[2].toLowerCase(), number: Number(match[3]) } : null;
}

function checksKey(look: PullRequestLook): string {
  if (look.failed.length) return `${look.headOid} failed`;
  return !look.pending && look.passed ? `${look.headOid} passed` : "";
}

const people = (remarks: PullRequestRemark[]): string => {
  const names = [...new Set(remarks.map((remark) => remark.author.replace(/[^\w.[\]-]/g, "").slice(0, 40) || "someone"))];
  return names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
};

/** What is new since the agent was last told, in words, and what it then knows. */
export function pullRequestNews(look: PullRequestLook, told: AgentWatch["told"]): { news: string[]; told: AgentWatch["told"]; over: boolean } {
  const news: string[] = [];
  if (look.phase === "merged" || look.phase === "closed") {
    return { news: [look.phase === "merged" ? "it was merged" : "it was closed without merging"], told, over: true };
  }
  const checks = checksKey(look);
  if (checks && checks !== told.checks) {
    const names = look.failed.map(cleanCheckName).filter(Boolean);
    const more = names.length > 4 ? ` and ${names.length - 4} more` : "";
    news.push(look.failed.length ? `checks failed: ${names.slice(0, 4).map((name) => `"${name}"`).join(", ") || "one"}${more}` : "all checks passed");
  }
  // While GitHub works it out after a push, the last answer stands.
  const conflict = look.conflict ?? told.conflict;
  if (conflict && !told.conflict) news.push("it conflicts with its base branch");
  const fresh = look.remarks.filter((remark) => !told.remarks.includes(remark.id));
  const approved = fresh.filter((remark) => remark.review === "approved");
  const changes = fresh.filter((remark) => remark.review === "changes");
  const comments = fresh.filter((remark) => !remark.review);
  if (changes.length) news.push(`changes requested by ${people(changes)}`);
  if (approved.length) news.push(`approved by ${people(approved)}`);
  if (comments.length) news.push(`${comments.length} new comment${comments.length === 1 ? "" : "s"} from ${people(comments)}`);
  return {
    news,
    // Running again: the same commit's next result is news.
    told: { checks: checks || (look.pending ? "" : told.checks), conflict, remarks: [...new Set([...told.remarks, ...look.remarks.map((remark) => remark.id)])].slice(-REMARKS_KEPT) },
    over: false,
  };
}

const keyOf = (watch: WatchedPullRequest) => `${watch.host}/${watch.repository}#${watch.number}`;

export interface PullRequestAgentWatch {
  start(): Promise<void>;
  /** Resolves to what the pull request looks like now: the agent hears only what changes after it. */
  watch(paneId: string, pullRequest: WatchedPullRequest): Promise<PullRequestLook>;
  unwatch(paneId: string, pullRequest: WatchedPullRequest): Promise<boolean>;
  /** An agent is told about this one here, so nothing else needs to. */
  covers(repository: string, number: number): boolean;
  stop(): void;
}

export function createPullRequestAgentWatch(deps: AgentWatchDeps): PullRequestAgentWatch {
  let watches: AgentWatch[] = [];
  let timer: unknown = null;
  let stopped = false;
  const lookedAt = new Map<AgentWatch, number>();
  const busyAt = new Map<AgentWatch, number>();
  const passed = new Map<AgentWatch, string>();

  const save = () => deps.save(watches).catch((error: unknown) => deps.log(`not saved: ${error instanceof Error ? error.message : String(error)}`));
  const drop = (watch: AgentWatch) => {
    watches = watches.filter((other) => other !== watch);
    for (const map of [lookedAt, busyAt, passed]) map.delete(watch);
  };

  async function check(watch: AgentWatch): Promise<void> {
    const now = deps.now();
    const place = deps.pane(watch.paneId);
    if (place === "gone") {
      watch.aloneSince ||= now;
      if (now - watch.aloneSince >= AGENT_WATCH_ALONE_MS) drop(watch);
      return;
    }
    watch.aloneSince = 0;
    // It hears everything at once when its turn ends.
    if (place === "busy") {
      busyAt.set(watch, now);
      return;
    }
    const quiet = now - watch.newsAt >= AGENT_WATCH_QUIET_AFTER_MS;
    if (quiet && now - (lookedAt.get(watch) ?? 0) < AGENT_WATCH_QUIET_TICK_MS) return;
    lookedAt.set(watch, now);
    const look = await deps.look(watch);
    // A quick check can pass before the slow ones are even listed.
    const key = checksKey(look);
    const settled = passed.get(watch) === key;
    passed.set(watch, key);
    const { news, told, over } = pullRequestNews(!settled && key.endsWith("passed") ? { ...look, pending: 1 } : look, watch.told);
    // It merged or closed it itself in the turn it just ended.
    if (over && now - (busyAt.get(watch) ?? -Infinity) <= 2 * AGENT_WATCH_TICK_MS) return drop(watch);
    if (!news.length) {
      watch.told = told;
      return;
    }
    // Stopped, or the user wrote to the agent, while GitHub answered.
    if (!watches.includes(watch) || deps.pane(watch.paneId) !== "free") return;
    const line = `PR #${watch.number} (${watch.repository}): ${news.join("; ")}.${over ? " You are no longer watching it." : " You are still watching it."}`;
    if (!(await deps.tell(watch.paneId, line))) return;
    watch.told = told;
    watch.newsAt = deps.now();
    if (over) drop(watch);
  }

  function schedule(): void {
    if (stopped || timer !== null || !watches.length) return;
    timer = deps.setTimeout(() => void tick(), AGENT_WATCH_TICK_MS);
  }

  async function tick(): Promise<void> {
    const before = JSON.stringify(watches);
    for (const watch of [...watches]) {
      if (stopped) return;
      await check(watch).catch((error: unknown) => deps.log(`${keyOf(watch)}: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (JSON.stringify(watches) !== before) await save();
    timer = null;
    schedule();
  }

  return {
    async start() {
      const saved = await deps.load();
      watches = [...saved, ...watches];
      schedule();
    },
    async watch(paneId, pullRequest) {
      const look = await deps.look(pullRequest);
      if (look.phase === "merged" || look.phase === "closed") return look;
      const { told } = pullRequestNews(look, { checks: "", conflict: false, remarks: [] });
      const mine = watches.filter((watch) => watch.paneId === paneId && keyOf(watch) === keyOf(pullRequest));
      mine.forEach(drop);
      if (watches.length >= AGENT_WATCH_MAX) throw new Error(`Agents already watch ${AGENT_WATCH_MAX} pull requests. Stop one first.`);
      const { host, repository, number } = pullRequest;
      watches.push({ host, repository, number, paneId, told, newsAt: deps.now(), aloneSince: 0 });
      await save();
      schedule();
      return look;
    },
    async unwatch(paneId, pullRequest) {
      const mine = watches.filter((watch) => watch.paneId === paneId && keyOf(watch) === keyOf(pullRequest));
      mine.forEach(drop);
      if (mine.length) await save();
      return mine.length > 0;
    },
    covers: (repository, number) => watches.some((watch) => watch.repository === repository.toLowerCase() && watch.number === number && !watch.aloneSince),
    stop() {
      stopped = true;
      if (timer !== null) deps.clearTimeout(timer);
      timer = null;
    },
  };
}

type Reader = { get(path: string, options?: { jq?: string }): Promise<{ value: unknown }> };
type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter((row): row is Row => !!row && typeof row === "object") : [];
const PAGE = 100;

/** The newest page of a list GitHub only gives oldest first. */
async function lastPage(reader: Reader, path: string, total?: number): Promise<Row[]> {
  let page = total ? Math.ceil(total / PAGE) : 1;
  for (;;) {
    const found = rows((await reader.get(`${path}?per_page=${PAGE}&page=${page}`)).value);
    if (found.length < PAGE || total) return found;
    page++;
  }
}

/**
 * Comments and reviews of a pull request. `me` is the account the agents use
 * too: its own comments and replies would wake the agent that wrote them, so
 * of these only a new inline remark counts, which is the user reviewing.
 */
export async function readRemarks(reader: Reader, base: string, number: number, comments: number, me: string): Promise<PullRequestRemark[]> {
  const author = (row: Row) => String((row.user as Row | null)?.login ?? "");
  const [talk, reviews, inline] = await Promise.all([
    comments ? lastPage(reader, `${base}/issues/${number}/comments`, comments) : [],
    lastPage(reader, `${base}/pulls/${number}/reviews`),
    reader.get(`${base}/pulls/${number}/comments?sort=created&direction=desc&per_page=${PAGE}`).then((read) => rows(read.value)),
  ]);
  return [
    ...talk.filter((row) => author(row) !== me).map((row) => ({ id: `c${row.id}`, author: author(row) })),
    // A review that only carries inline comments is told through them.
    ...reviews.flatMap((row): PullRequestRemark[] => {
      const state = String(row.state).toUpperCase();
      const entry = { id: `r${row.id}`, author: author(row) };
      if (state === "APPROVED") return [{ ...entry, review: "approved" }];
      if (state === "CHANGES_REQUESTED") return [{ ...entry, review: "changes" }];
      return state === "COMMENTED" && String(row.body ?? "").trim() && author(row) !== me ? [entry] : [];
    }),
    ...inline.filter((row) => author(row) !== me || !row.in_reply_to_id).map((row) => ({ id: `i${row.id}`, author: author(row) })),
  ];
}
