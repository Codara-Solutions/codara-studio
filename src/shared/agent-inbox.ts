// The Agents tab as an inbox, after T3 Code's thread sidebar
// (github.com/pingdotgg/t3code, MIT, by Theo / Ping Labs): every agent sits
// in one section, Needs you, Working, Done or Settled (AGENT_INBOX_SECTIONS).
// The behaviour follows T3 Code's (settle, a merged pull request settles
// itself); the code is Codara's own.
//
// Pure and shared so the sections, auto-settle and undo are testable without
// the app (scripts/test-agent-inbox.cjs). The board (agent-board.ts) says
// where each agent stands; this file adds what the user decided about it,
// which the renderer keeps in localStorage.

import { coraRunTarget, formatAgentSpan, type AgentBoardCard, type AgentBoardModel } from "./agent-board";
import { worktreeNoteKey } from "./agent-status";
import type { PullRequestWatchState } from "./pull-request-watch";
import type { NavigationTarget, RunState } from "./types";

/** Records older than this are dropped on load: the agent is long gone. */
export const AGENT_INBOX_RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 500;
const MAX_NAME = 120;

export interface AgentInboxSettle {
  at: number;
  /** "owner/name#42" when a merged pull request settled it. */
  auto?: string;
}

/** Pins are the numbers 1 to 9: Alt+N (Ctrl+N on macOS) opens pin N. */
export const AGENT_PIN_COUNT = 9;

/** What the user decided about each agent, by board card key. */
export interface AgentInboxPrefs {
  settled: Record<string, AgentInboxSettle>;
  /**
   * The number 1 to 9 each pinned session or workspace holds, each number
   * held once. A session's is kept under its conversation
   * ("session:claude:<id>") when Studio knows it, so a resumed or woken
   * session keeps its number in a new pane, and under its card key otherwise
   * (agentPinKey); a workspace's under "workspace:<id>" (workspacePinKey).
   */
  pins: Record<string, number>;
  names: Record<string, string>;
  unread: Record<string, number>;
  /**
   * The pull request each card was settled for once already. A card is never
   * auto-settled twice for one pull request, so undoing it, or new work after
   * the merge, keeps the card in view.
   */
  autoSettled: Record<string, string>;
}

export function emptyAgentInboxPrefs(): AgentInboxPrefs {
  return { settled: {}, pins: {}, names: {}, unread: {}, autoSettled: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validKey(key: string): boolean {
  return /^(?:pane|run|worktree):[\w.:-]{1,200}$/.test(key);
}

function validPinKey(key: string): boolean {
  return validKey(key) || /^(?:session:[a-z]{1,20}:[\w.-]{1,200}|workspace:[\w.:-]{1,200})$/.test(key);
}

/**
 * A workspace's pin key. The nine numbers are one set: each holds a session
 * (its conversation or card key) or a workspace, and every rule (swap,
 * unpin, at most nine) is the same for both kinds.
 */
export function workspacePinKey(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

export function isAgentPinNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= AGENT_PIN_COUNT;
}

/**
 * The key a conversation's pin is kept under, or null when the id is not one
 * the CLIs mint (then the pin stays on the pane).
 */
export function agentConversationKey(runtime: string, sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  const key = `session:${runtime}:${sessionId}`;
  return validPinKey(key) ? key : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

// Newest first, capped, so a long-lived install never grows without bound.
function capped<T>(entries: [string, T][], at: (value: T) => number): Record<string, T> {
  entries.sort((a, b) => at(b[1]) - at(a[1]));
  return Object.fromEntries(entries.slice(0, MAX_RECORDS));
}

/**
 * Stored prefs, with anything malformed or older than the TTL left out. Keys
 * this version no longer keeps (`snoozed`, from before snooze was removed)
 * are ignored, so the next save drops them. Pins from before numbers
 * (`pinned`, a time per card) become numbers once: the nine most recent
 * stay pinned, the earliest of them takes 1, and any older are unpinned.
 */
export function parseAgentInboxPrefs(raw: unknown, now: number): AgentInboxPrefs {
  const prefs = emptyAgentInboxPrefs();
  if (!isRecord(raw)) return prefs;
  const fresh = (at: number) => now - at <= AGENT_INBOX_RECORD_TTL_MS;
  const settled: [string, AgentInboxSettle][] = [];
  for (const [key, value] of Object.entries(isRecord(raw.settled) ? raw.settled : {})) {
    if (!validKey(key) || !isRecord(value)) continue;
    const at = finite(value.at);
    if (at === null || !fresh(at)) continue;
    settled.push([key, typeof value.auto === "string" ? { at, auto: value.auto.slice(0, 300) } : { at }]);
  }
  prefs.settled = capped(settled, (value) => value.at);
  const stamps = (field: unknown): Record<string, number> => {
    const out: [string, number][] = [];
    for (const [key, value] of Object.entries(isRecord(field) ? field : {})) {
      const at = finite(value);
      if (validKey(key) && at !== null && fresh(at)) out.push([key, at]);
    }
    return capped(out, (value) => value);
  };
  prefs.pins = isRecord(raw.pins) ? parsePins(raw.pins) : convertPinned(stamps(raw.pinned));
  prefs.unread = stamps(raw.unread);
  for (const [key, value] of Object.entries(isRecord(raw.names) ? raw.names : {})) {
    const name = typeof value === "string" ? cleanAgentInboxName(value) : null;
    if (validKey(key) && name) prefs.names[key] = name;
  }
  for (const [key, value] of Object.entries(isRecord(raw.autoSettled) ? raw.autoSettled : {})) {
    if (validKey(key) && typeof value === "string" && value) prefs.autoSettled[key] = value.slice(0, 300);
  }
  return prefs;
}

/** Whether stored prefs still carry pins from before numbers, which parseAgentInboxPrefs converts. */
export function hasOldAgentPins(raw: unknown): boolean {
  return isRecord(raw) && !isRecord(raw.pins) && isRecord(raw.pinned);
}

// A number held twice keeps its first holder, so a hand-edited or merged
// store never shows two rows with one number.
function parsePins(raw: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  const taken = new Set<number>();
  for (const [key, value] of Object.entries(raw)) {
    if (!validPinKey(key) || !isAgentPinNumber(value) || taken.has(value)) continue;
    taken.add(value);
    out[key] = value;
  }
  return out;
}

// Old pins were never removed when their pane closed, so the oldest are the
// likeliest dead: the nine newest are kept, then numbered oldest first.
function convertPinned(pinned: Record<string, number>): Record<string, number> {
  const order = Object.entries(pinned).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  return Object.fromEntries(order.slice(-AGENT_PIN_COUNT).map(([key], index) => [key, index + 1]));
}

/** A name typed for a row: one line, trimmed; null clears it. */
export function cleanAgentInboxName(value: string): string | null {
  const name = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
  return name || null;
}

/** "owner/name#42": one pull request, whatever workspace shows it. */
export function pullRequestRef(pr: Pick<PullRequestWatchState, "repository" | "number">): string {
  return `${pr.repository}#${pr.number}`;
}

/** Merge PR is offered only for an open, non-draft pull request whose checks pass. */
export function isMergeReady(pr: PullRequestWatchState | null | undefined): boolean {
  return Boolean(pr && pr.phase === "open" && pr.checks === "passing");
}

/**
 * Merging into the repository's main line asks first: it is what ships. Any
 * other base (a release or integration branch) merges on the menu click,
 * after main re-checks the pull request.
 */
export function mergeNeedsConfirmation(baseBranch: string, defaultBranch?: string | null): boolean {
  const base = baseBranch.trim();
  if (!base) return true;
  if (defaultBranch && base === defaultBranch.trim()) return true;
  return base === "main" || base === "master";
}

// ---------------------------------------------------------------------------
// Reconcile: what the agents did since the user's last decision
// ---------------------------------------------------------------------------

export interface AgentInboxContext {
  now: number;
  /** The watched pull request of each workspace's branch, by workspace id. */
  pullRequests: Readonly<Record<string, PullRequestWatchState | undefined>>;
  /** Each workspace's current branch, by workspace id. */
  branches?: Readonly<Record<string, string | null | undefined>>;
  /** The conversation each card runs, by card key, where Studio knows it (agentConversationKey). */
  conversations?: Readonly<Record<string, string>>;
}

function allCards(model: AgentBoardModel): AgentBoardCard[] {
  return [...model.needsYou, ...model.working, ...model.done];
}

/**
 * Whether the agent did something new since `at`: a settled agent comes back
 * when it starts working again, asks something new, or finishes a new turn
 * the user has not seen. A state it was already in when settled does not
 * count, and neither does a quiet move between ready and idle.
 */
export function agentActedSince(card: AgentBoardCard, at: number): boolean {
  if (!(card.since > at)) return false;
  if (card.bucket !== "done") return true;
  return card.unseen || card.tone === "danger";
}

/**
 * agentActedSince for a subagent on its parent's row: a working one that
 * shows new signs of work (a note, a commit) counts too, since its `since`
 * stays at the start of its work.
 */
function subagentActedSince(card: AgentBoardCard, at: number): boolean {
  if (card.bucket === "working" && (card.activeAt ?? 0) > at) return true;
  return agentActedSince(card, at);
}

export interface AgentInboxReconcile {
  prefs: AgentInboxPrefs;
  changed: boolean;
  /** Cards a merged pull request settled just now, for the undo line. */
  autoSettled: { key: string; ref: string; number: number }[];
}

/**
 * Applies what happened since the last look: brings back settled agents
 * that acted, and settles finished agents whose pull request merged.
 * Returns the same prefs object when nothing changed.
 */
export function reconcileAgentInbox(
  model: AgentBoardModel,
  prefs: AgentInboxPrefs,
  context: AgentInboxContext,
): AgentInboxReconcile {
  let next: AgentInboxPrefs | null = null;
  const edit = (): AgentInboxPrefs => {
    next ??= {
      ...prefs,
      settled: { ...prefs.settled },
      pins: { ...prefs.pins },
      autoSettled: { ...prefs.autoSettled },
    };
    return next;
  };
  const autoSettled: AgentInboxReconcile["autoSettled"] = [];
  // A subagent sits on its parent's row, so a settled coordinator comes back
  // when one of its subagents starts or shows new work. One that waits on the
  // user does not wake it: it is a row of its own (groupAgentInboxCards).
  const { children } = groupAgentInboxCards(model, prefs);
  for (const card of allCards(model)) {
    // A pin made before Studio knew the conversation moves onto it, so the
    // number follows the conversation into its next pane. When that
    // conversation already held a number (from an older pane), the choice
    // made on this pane is the newer one and wins; the old number frees.
    const conversation = context.conversations?.[card.key];
    const panePin = prefs.pins[card.key];
    if (conversation && panePin !== undefined) {
      const target = edit();
      delete target.pins[card.key];
      target.pins[conversation] = panePin;
    }
    const kids = children.get(card.key) ?? [];
    const pr = context.pullRequests[card.workspaceId];
    const settle = prefs.settled[card.key];
    if (settle && (agentActedSince(card, settle.at) || kids.some((kid) => subagentActedSince(kid, settle.at)))) {
      const target = edit();
      delete target.settled[card.key];
      // New work after the merge is news: the same merge never hides it again.
      if (pr?.phase === "merged") target.autoSettled[card.key] = pullRequestRef(pr);
    }
    if (!pr || pr.phase !== "merged" || !settlesOnMerge(card)) continue;
    const ref = pullRequestRef(pr);
    const current = next ?? prefs;
    if (current.settled[card.key] || agentPinOf(current, card.key, context.conversations) !== null) continue;
    if (current.autoSettled[card.key] === ref) continue;
    const target = edit();
    target.settled[card.key] = { at: context.now, auto: ref };
    target.autoSettled[card.key] = ref;
    autoSettled.push({ key: card.key, ref, number: pr.number });
  }
  return { prefs: next ?? prefs, changed: next !== null, autoSettled };
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export type AgentInboxStatus = "input" | "failed" | "done" | "working" | "age";

export interface AgentInboxRow {
  key: string;
  card: AgentBoardCard;
  /** The user's name for it, else the agent's own title. */
  title: string;
  renamed: boolean;
  status: AgentInboxStatus;
  /** "Input", "Failed", "Done", "Working"; null when the slot shows the age. */
  statusWord: string | null;
  /** "18m", "3h", "now": the live timer while working, the age otherwise. */
  time: string;
  /** Seen and nothing new: the title is dimmed. */
  read: boolean;
  /** The number 1 to 9 it is pinned as; null when not pinned. */
  pin: number | null;
  /** Where its pin is kept: its conversation when known, else `key`. */
  pinKey: string;
  branch: string | null;
  pullRequest: PullRequestWatchState | null;
  /** +/- line counts belong only to a finished agent's pull request. */
  showDiff: boolean;
  mergeReady: boolean;
  settledAt: number | null;
  /**
   * Background agents this agent started, listed behind a chip on its row
   * instead of as rows of their own; empty for most rows.
   */
  subagents: AgentInboxRow[];
}

export type AgentInboxSectionId = "needs" | "working" | "done" | "settled";

/**
 * The view's sections, top to bottom. Everything that lists or walks them
 * (the list, its arrow keys, counts) follows this order.
 */
export const AGENT_INBOX_SECTIONS: readonly { id: AgentInboxSectionId; label: string }[] = [
  { id: "needs", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "done", label: "Done" },
  { id: "settled", label: "Settled" },
];

export interface AgentInboxView {
  /** Asking for input or stopped, pinned first: the Needs you section. */
  needs: AgentInboxRow[];
  working: AgentInboxRow[];
  /** Finished and not yet settled, in pin order before grouping by workspace. */
  done: AgentInboxRow[];
  settled: AgentInboxRow[];
  /** Rows that wait on the user: the switch's badge and the Needs you count. */
  needsYou: number;
  /** Main agents only: a subagent behind its parent's chip is not counted. */
  total: number;
}

interface AgentInboxWorkspaceGroup {
  workspaceId: string;
  label: string;
  rows: AgentInboxRow[];
}

/** The first row from a workspace sets its position. Each group keeps the shelf's row order. */
export function groupInboxByWorkspace(rows: readonly AgentInboxRow[]): AgentInboxWorkspaceGroup[] {
  const groups = new Map<string, AgentInboxWorkspaceGroup>();
  const names = new Set<string>();
  const repeated = new Set<string>();
  for (const row of rows) {
    const { workspaceId, workspaceName } = row.card;
    const group = groups.get(workspaceId);
    if (group) group.rows.push(row);
    else {
      if (names.has(workspaceName)) repeated.add(workspaceName);
      names.add(workspaceName);
      groups.set(workspaceId, { workspaceId, label: workspaceName, rows: [row] });
    }
  }
  for (const group of groups.values()) {
    const branch = group.rows[0].branch;
    if (repeated.has(group.label) && branch) group.label += ` · ${branch}`;
  }
  return [...groups.values()];
}

function statusOf(card: AgentBoardCard, unread: boolean): { status: AgentInboxStatus; word: string | null } {
  if (card.bucket === "working") return { status: "working", word: "Working" };
  if (card.tone === "danger") return { status: "failed", word: "Failed" };
  if (card.bucket === "needs-you") return { status: "input", word: "Input" };
  if ((card.unseen || unread) && card.tone === "ok") return { status: "done", word: "Done" };
  return { status: "age", word: null };
}

/** The short time in a row's top right: "now", "18m", "3h". */
export function agentInboxSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "now";
  return formatAgentSpan(ms).replace(/ \d+m$/, "");
}

/** Which list a row is drawn in: the lanes above Settled are all "inbox", Working excepted. */
export type AgentInboxRowShelf = "inbox" | "working" | "settled";

/**
 * A row's state in words, for its spoken name: the lane says it on screen,
 * so a seen row in Done still says "done" (or "asleep") before its age.
 */
export function agentInboxSpokenStatus(row: AgentInboxRow, shelf: AgentInboxRowShelf): string {
  if (shelf === "settled") return "settled";
  if (row.card.sleeping && (row.status === "age" || !row.statusWord)) return row.time ? `asleep ${row.time}` : "asleep";
  if (row.status === "working") return `working ${row.time}`;
  if (row.statusWord) return row.statusWord === "Input" ? "needs your input" : row.statusWord.toLowerCase();
  const age = row.time ? `${row.time} ago` : "";
  if (shelf === "inbox" && row.card.bucket === "done") return age ? `done ${age}` : "done";
  return age;
}

/**
 * What a folded row (Done, Settled: one line, no line for what it said)
 * keeps out of sight, as its tooltip and spoken name: the tool or detail
 * its second line showed when it said nothing.
 */
export function agentInboxFoldedExtra(row: AgentInboxRow): string | null {
  if (row.card.says) return null;
  return row.card.tool ?? row.card.detail ?? null;
}

/**
 * A row's tooltip. A two-line row shows what it said, so the tip is its
 * message (and the branch when the line shows what it said, not the
 * branch). A folded row has no such line: the tip leads with its last
 * report, then a sleeper's or a question's own message when it differs, the
 * tool or detail when it said nothing, and the branch.
 */
export function agentInboxRowTip(row: AgentInboxRow, folded: boolean): string {
  const says = row.card.says ?? null;
  const message = row.card.message ?? null;
  if (!folded) {
    const lead = message ?? row.title;
    return says && row.branch ? `${lead}\nBranch: ${row.branch}` : lead;
  }
  const lead = says?.text ?? message ?? row.title;
  const lines = [lead];
  if (says && message && message !== lead) lines.push(message);
  const extra = agentInboxFoldedExtra(row);
  if (extra && !lines.includes(extra)) lines.push(extra);
  if (row.branch) lines.push(`Branch: ${row.branch}`);
  return lines.join("\n");
}

function row(card: AgentBoardCard, prefs: AgentInboxPrefs, context: AgentInboxContext): AgentInboxRow {
  const unread = prefs.unread[card.key] !== undefined;
  const { status, word } = statusOf(card, unread);
  const pr = context.pullRequests[card.workspaceId] ?? null;
  const name = prefs.names[card.key];
  const span = card.since > 0 ? Math.max(0, context.now - card.since) : Number.NaN;
  return {
    key: card.key,
    card,
    title: name ?? card.title,
    renamed: Boolean(name),
    status,
    statusWord: word,
    time: card.since > 0 ? agentInboxSpan(span) : "",
    read: card.bucket === "done" && !card.unseen && !unread,
    pin: agentPinOf(prefs, card.key, context.conversations),
    pinKey: agentPinKey(card.key, context.conversations),
    branch: context.branches?.[card.workspaceId] ?? null,
    pullRequest: pr,
    showDiff: Boolean(pr) && card.bucket === "done" && card.tone !== "danger",
    mergeReady: isMergeReady(pr),
    settledAt: prefs.settled[card.key]?.at ?? null,
    subagents: [],
  };
}

/**
 * The board split into the agents the user talks to and, by parent key, the
 * background agents each one started. A subagent whose parent is not on the
 * board (its session closed) stays a main agent, and so does one whose parent
 * is itself listed under another card; the list then leaves it out. A subagent
 * waiting on the user under a settled parent stays a row too: the user may
 * put the parent away while it waits, and the question must still show.
 */
export function groupAgentInboxCards(
  model: AgentBoardModel,
  prefs?: Pick<AgentInboxPrefs, "settled">,
): {
  main: AgentBoardCard[];
  children: Map<string, AgentBoardCard[]>;
} {
  const cards = allCards(model);
  const roots = new Set(cards.filter((card) => !card.parentKey).map((card) => card.key));
  const away = (key: string): boolean => Boolean(prefs?.settled[key]);
  const main: AgentBoardCard[] = [];
  const children = new Map<string, AgentBoardCard[]>();
  for (const card of cards) {
    const parent = card.parentKey;
    if (
      parent &&
      parent !== card.key &&
      roots.has(parent) &&
      !(card.bucket === "needs-you" && away(parent))
    ) {
      const list = children.get(parent);
      if (list) list.push(card);
      else children.set(parent, [card]);
    } else {
      main.push(card);
    }
  }
  return { main, children };
}

export type AgentInboxChipTone = "warn" | "info" | null;

export interface AgentInboxSubagentChip {
  /** "1 subagent", "3 subagents". */
  label: string;
  /** `--warn` while one waits on the user, else `--info` while one works, else no dot. */
  tone: AgentInboxChipTone;
  /** What the dot stands for, in words: "3 subagents, 1 waiting for you, 2 working". */
  spoken: string;
}

/** The chip on a parent's row; null when it started no subagent. */
export function agentInboxSubagentChip(subagents: readonly AgentInboxRow[]): AgentInboxSubagentChip | null {
  if (subagents.length === 0) return null;
  const label = `${subagents.length} subagent${subagents.length === 1 ? "" : "s"}`;
  const waiting = subagents.filter((entry) => entry.card.bucket === "needs-you").length;
  const working = subagents.filter((entry) => entry.card.bucket === "working").length;
  const spoken = [label, waiting > 0 ? `${waiting} waiting for you` : null, working > 0 ? `${working} working` : null]
    .filter(Boolean)
    .join(", ");
  return { label, tone: waiting > 0 ? "warn" : working > 0 ? "info" : null, spoken };
}

/**
 * Sorts every open agent into its section. Expects prefs already reconciled
 * (reconcileAgentInbox).
 */
export function buildAgentInbox(
  model: AgentBoardModel,
  prefs: AgentInboxPrefs,
  context: AgentInboxContext,
): AgentInboxView {
  const needs: AgentInboxRow[] = [];
  const working: AgentInboxRow[] = [];
  const done: AgentInboxRow[] = [];
  const settled: AgentInboxRow[] = [];
  const { main, children } = groupAgentInboxCards(model, prefs);
  let total = 0;
  for (const card of main) {
    // Only agents that are open. One asleep stays in its workspace's tabs, and
    // a worktree whose agent has no session here stays under Workspaces. A
    // question of a subagent still shows: on its sleeping parent, or as a row
    // when the user put that parent away.
    const kids = (children.get(card.key) ?? []).filter((kid) => !kid.sleeping);
    const waiting = kids.some((kid) => kid.bucket === "needs-you");
    if (card.sleeping && !waiting) continue;
    if (card.source === "background" && !(card.parentKey && prefs.settled[card.parentKey])) continue;
    total += 1;
    const entry = row(card, prefs, context);
    // A subagent follows its parent to whichever section it is in; what the
    // user decided about the subagent itself does not move it. One that
    // waits on the user lifts its parent into Needs you.
    entry.subagents = kids.map((kid) => row(kid, prefs, context));
    if (prefs.settled[card.key]) settled.push(entry);
    else if (card.bucket === "needs-you" || waiting) needs.push(entry);
    else if (card.bucket === "working") working.push(entry);
    else done.push(entry);
  }
  // Pin order also determines which workspaces appear first in Done.
  const pinnedOrder = (entry: AgentInboxRow) => entry.pin ?? Number.POSITIVE_INFINITY;
  const byPin = (a: AgentInboxRow, b: AgentInboxRow) => {
    const pa = pinnedOrder(a);
    const pb = pinnedOrder(b);
    return pa === pb ? 0 : pa < pb ? -1 : 1;
  };
  needs.sort(byPin);
  working.sort(byPin);
  done.sort(byPin);
  settled.sort((a, b) => (b.settledAt ?? 0) - (a.settledAt ?? 0));
  return {
    needs,
    working,
    done,
    settled,
    needsYou: needs.length,
    total,
  };
}

// ---------------------------------------------------------------------------
// Actions, each with what undo needs
// ---------------------------------------------------------------------------

/**
 * What one key held before an action, for undo. Pins are not in it: no
 * undoable action changes one, and putting a number back could hand it to a
 * second row.
 */
export interface AgentInboxSnapshot {
  key: string;
  settled?: AgentInboxSettle;
  names?: string;
  unread?: number;
}

export function snapshotAgentInbox(prefs: AgentInboxPrefs, keys: readonly string[]): AgentInboxSnapshot[] {
  return keys.map((key) => ({
    key,
    ...(prefs.settled[key] ? { settled: prefs.settled[key] } : {}),
    ...(prefs.names[key] !== undefined ? { names: prefs.names[key] } : {}),
    ...(prefs.unread[key] !== undefined ? { unread: prefs.unread[key] } : {}),
  }));
}

/**
 * Puts each key back as it was. The auto-settle memory is left alone, so an
 * undone auto-settle does not settle the card again for the same merge.
 */
export function restoreAgentInbox(prefs: AgentInboxPrefs, snapshots: readonly AgentInboxSnapshot[]): AgentInboxPrefs {
  const next = clone(prefs);
  for (const snap of snapshots) {
    for (const field of ["settled", "names", "unread"] as const) {
      const value = snap[field];
      const map = next[field] as Record<string, unknown>;
      if (value === undefined) delete map[snap.key];
      else map[snap.key] = value;
    }
  }
  return next;
}

function clone(prefs: AgentInboxPrefs): AgentInboxPrefs {
  return {
    settled: { ...prefs.settled },
    pins: { ...prefs.pins },
    names: { ...prefs.names },
    unread: { ...prefs.unread },
    autoSettled: { ...prefs.autoSettled },
  };
}

export function settleAgent(prefs: AgentInboxPrefs, key: string, now: number): AgentInboxPrefs {
  const next = clone(prefs);
  next.settled[key] = { at: now };
  delete next.unread[key];
  return next;
}

/**
 * Whether a merged pull request may settle this card: only a finished agent.
 * A failure stays in view whatever happened to the pull request, and so does
 * an agent that is working or asking for input again. A sleeping agent whose
 * question is still open sits with the finished ones while it sleeps, but its
 * question is not answered by a merge: it stays, so it is there when it wakes.
 */
export function settlesOnMerge(card: AgentBoardCard): boolean {
  if (card.sleeping && card.fromOpenQuestion) return false;
  return card.bucket === "done" && card.tone !== "danger";
}

/**
 * Settles a row whose pull request the user just merged from the inbox. It
 * counts as that merge's auto-settle, so undoing it is never followed by the
 * watcher settling it again for the same merge. When the watcher saw the
 * merge first it already settled the row (or the user already undid that),
 * so this changes nothing and leaves no second undo step behind.
 */
export function settleMergedAgent(prefs: AgentInboxPrefs, key: string, ref: string, now: number): AgentInboxPrefs {
  if (prefs.autoSettled[key] === ref) return prefs;
  const next = clone(prefs);
  next.settled[key] = { at: now, auto: ref };
  next.autoSettled[key] = ref;
  delete next.unread[key];
  return next;
}

export function unsettleAgent(prefs: AgentInboxPrefs, key: string): AgentInboxPrefs {
  const next = clone(prefs);
  delete next.settled[key];
  return next;
}

// ---------------------------------------------------------------------------
// Numbered pins
// ---------------------------------------------------------------------------

/** Where a card's pin is kept: its conversation when Studio knows it, else the card key. */
export function agentPinKey(key: string, conversations?: Readonly<Record<string, string>>): string {
  return conversations?.[key] ?? key;
}

/** The number a card is pinned as, kept under its conversation or its own key; null when none. */
export function agentPinOf(
  prefs: Pick<AgentInboxPrefs, "pins">,
  key: string,
  conversations?: Readonly<Record<string, string>>,
): number | null {
  const conversation = conversations?.[key];
  const pin = (conversation ? prefs.pins[conversation] : undefined) ?? prefs.pins[key];
  return isAgentPinNumber(pin) ? pin : null;
}

/** The key that holds `number`, or null. */
export function agentPinHolder(prefs: Pick<AgentInboxPrefs, "pins">, number: number): string | null {
  for (const [key, pin] of Object.entries(prefs.pins)) if (pin === number) return key;
  return null;
}

export interface AgentPinOptions {
  conversations?: Readonly<Record<string, string>>;
  /**
   * Whether a holder is on the board now. One that is not (its pane closed)
   * gives its number up instead of taking the chooser's old one, so no
   * number hides behind a session nobody sees. Everyone is by default.
   */
  onBoard?: (pinKey: string) => boolean;
}

/**
 * Pins the card as `number`. A number someone else holds swaps: they take the
 * chooser's old number, or lose theirs when the chooser had none. The numbers
 * stay unique, so there are never more than nine pins.
 */
export function pinAgentAs(
  prefs: AgentInboxPrefs,
  key: string,
  number: number,
  options: AgentPinOptions = {},
): AgentInboxPrefs {
  if (!isAgentPinNumber(number)) return prefs;
  const own = agentPinKey(key, options.conversations);
  const before = agentPinOf(prefs, key, options.conversations);
  if (before === number && prefs.pins[own] === number) return prefs;
  const next = clone(prefs);
  delete next.pins[key];
  delete next.pins[own];
  const holder = agentPinHolder(next, number);
  if (holder !== null) {
    delete next.pins[holder];
    if (before !== null && (options.onBoard?.(holder) ?? true)) next.pins[holder] = before;
  }
  next.pins[own] = number;
  return next;
}

export function unpinAgent(
  prefs: AgentInboxPrefs,
  key: string,
  conversations?: Readonly<Record<string, string>>,
): AgentInboxPrefs {
  const own = agentPinKey(key, conversations);
  if (prefs.pins[key] === undefined && prefs.pins[own] === undefined) return prefs;
  const next = clone(prefs);
  delete next.pins[key];
  delete next.pins[own];
  return next;
}

/** Somewhere a pin can lead: a card on the board, or a pane in the layouts. */
export interface AgentPinPlace {
  key: string;
  conversation?: string | null;
  target: NavigationTarget;
}

/**
 * The places that stand whether the board is on screen or not: every
 * workspace (selected as a click on its row does), every Cora chat (opened
 * as its row does) and every worktree's background agent (its worktree
 * selected). Listed after the board's own places, which win: a background
 * agent's row opens where it came from.
 */
export function standingPinPlaces(
  workspaces: readonly { id: string }[],
  runs: readonly RunState[],
): AgentPinPlace[] {
  return [
    ...workspaces.flatMap((workspace): AgentPinPlace[] => [
      { key: workspacePinKey(workspace.id), target: { type: "workspace", workspaceId: workspace.id } },
      { key: worktreeNoteKey(workspace.id), target: { type: "workspace", workspaceId: workspace.id } },
    ]),
    ...runs.map((run) => ({ key: `run:${run.id}`, target: coraRunTarget(run) })),
  ];
}

/**
 * Where pin `number` opens, or null when nobody on screen holds it. The
 * first place that matches wins, so callers list the board's cards before
 * the bare panes. A sleeping agent opens on its sleeping card: the jump never
 * wakes it, only the user's own Resume does.
 */
export function agentPinTarget(
  prefs: Pick<AgentInboxPrefs, "pins">,
  number: number,
  places: readonly AgentPinPlace[],
): NavigationTarget | null {
  const holder = agentPinHolder(prefs, number);
  if (holder === null) return null;
  const place = places.find((entry) => entry.key === holder || (entry.conversation ?? null) === holder);
  if (!place) return null;
  if (place.target.type === "terminal" && place.target.resume) {
    const { resume: _resume, ...rest } = place.target;
    return rest;
  }
  return place.target;
}

export function renameAgent(prefs: AgentInboxPrefs, key: string, name: string): AgentInboxPrefs {
  const next = clone(prefs);
  const clean = cleanAgentInboxName(name);
  if (clean) next.names[key] = clean;
  else delete next.names[key];
  return next;
}

export function setAgentUnread(prefs: AgentInboxPrefs, key: string, unread: boolean, now: number): AgentInboxPrefs {
  if (!unread && prefs.unread[key] === undefined) return prefs;
  const next = clone(prefs);
  if (unread) next.unread[key] = now;
  else delete next.unread[key];
  return next;
}
