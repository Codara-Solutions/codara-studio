// The Catch-up panel (DESIGN.md, "Catch-up panel"): what each agent pane of
// a workspace asked and finished since the user last pressed Got it, read
// from the agent's own end-of-turn message. No model call: a report is
// parsed by its headings, and a question is the same question when its
// words are.
//
// Pure and shared: main applies reports as turns end and persists the
// result (src/main/catch-up.ts), the renderer applies Got it to what it
// shows, and scripts/test-catch-up.cjs runs both without the app.

import type { AgentLine } from "./agent-status";
import type { NavigationTarget } from "./types";

/** What one end-of-turn message says. */
export interface CatchUpReport {
  /** The message had at least one heading this parser knows. */
  structured: boolean;
  finished: string[];
  /** The whole list of open asks; null when the message has no such block. */
  needs: string[] | null;
  /** Asks that add to the open ones without closing any ("Still waiting:"). */
  asks: string[];
  /** What still runs; null when the message does not say. */
  running: string[] | null;
}

export interface CatchUpQuestion {
  key: string;
  text: string;
  asked: number;
  firstAt: number;
  lastAt: number;
  /** When the user pressed Got it with it on screen; null while unseen. */
  seenAt: number | null;
}

export interface CatchUpItem {
  key: string;
  text: string;
  at: number;
}

export interface CatchUpPane {
  paneId: string;
  workspaceId: string;
  tabId: string;
  /** The pane's tab, as the agent's name. */
  title: string;
  /** The agent session the last report came from, when its hooks say. */
  sessionId: string | null;
  questions: CatchUpQuestion[];
  finished: CatchUpItem[];
  running: CatchUpItem[];
  /** The user submitted in the pane since its last report. */
  answered: boolean;
  updatedAt: number;
  gotItAt: number | null;
}

/** What the panel had on screen when Got it was pressed, per pane. */
export interface CatchUpSeen {
  paneId: string;
  questions: string[];
  finished: string[];
}

const ITEM_MAX_CHARS = 280;
const FINISHED_MAX = 20;
const QUESTIONS_MAX = 20;
// A report can list any number of things as still running; the state file must stay small.
const RUNNING_MAX = 20;

type Block = "needs" | "finished" | "running" | "verified" | "other";

// Heading words, lower case with punctuation dropped. Several spellings of
// the same block, since agents vary the words between reports.
const HEADINGS: Record<string, Block> = {};
for (const [block, words] of [
  ["needs", ["need from you", "needs from you", "needs you", "need you", "needed from you", "questions", "question", "open questions", "questions for you", "decisions", "decision needed", "decisions needed", "waiting on you", "blocked on you", "action needed", "actions needed", "your call", "asks", "for you", "next from you"]],
  ["finished", ["changed", "what changed", "changes", "done", "summary", "result", "results", "shipped", "finished", "completed", "outcome", "what i did"]],
  ["running", ["still running", "running", "in progress", "background", "pending", "in flight"]],
  ["verified", ["verified", "verification", "evidence", "tests", "proof", "checks"]],
] as const) {
  for (const word of words) HEADINGS[word] = block;
}

const EMPTY_ITEM_RE = /^(?:nothing|none|n\/?a|no(?:thing)? (?:else|more|new)|nothing (?:else|new|more)|-|\u2014)[.!]?$/i;
// In a list of asks or of running work, "Nothing right now." and "None for
// now" say there is none; only a real question starting that way is kept.
// A longer line ("No rush: pick a name for the bucket.") is a real ask.
const EMPTY_ASK_RE = /^(?:nothing|none|no|n\/?a)\b[^?]{0,20}$/i;

function emptyItem(block: Block | "asks", text: string): boolean {
  if (EMPTY_ITEM_RE.test(text)) return true;
  return (block === "needs" || block === "running" || block === "asks") && EMPTY_ASK_RE.test(text);
}
const STILL_WAITING_RE = /^\s*(?:[-*]\s+)?(?:\*\*|__)?still waiting(?:\s+on you)?\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i;
const ITEM_RE = /^\s*(?:\d{1,2}[.)]|[-*•])\s+(.*)$/;
const BOLD_HEADING_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)([^*_]{1,48}?)\s*:?\s*(?:\*\*|__)\s*:?\s*(.*)$/;
const HASH_HEADING_RE = /^\s*#{1,6}\s+(.{1,48}?)\s*:?\s*$/;
const PLAIN_HEADING_RE = /^\s*([A-Za-z][A-Za-z ]{1,30}):\s*(.*)$/;

function headingWord(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
}

function cleanText(raw: string): string {
  const text = raw
    .replace(/\*\*|__|`/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > ITEM_MAX_CHARS ? `${text.slice(0, ITEM_MAX_CHARS - 1).trimEnd()}…` : text;
}

interface Heading {
  block: Block;
  rest: string;
  /**
   * A bold or # heading, or a plain "Word:" alone on its line opening a
   * list. A plain "Tests: all 40 pass." is a sentence: it does not make the
   * message a structured report.
   */
  strong: boolean;
  /** An unknown bold label with text after it ("**Why:** ..."). */
  label: boolean;
}

function heading(line: string): Heading | null {
  const bold = BOLD_HEADING_RE.exec(line);
  if (bold) {
    // A bold phrase opening a sentence is emphasis, not a heading, unless
    // its words are a known heading.
    const block = HEADINGS[headingWord(bold[1])];
    if (block) return { block, rest: bold[2], strong: true, label: false };
    if (!bold[2].trim() || /^\s*#/.test(line)) return { block: "other", rest: bold[2], strong: true, label: false };
    if (/^\s*(?:\*\*|__)/.test(line) || /:\s*(?:\*\*|__)|(?:\*\*|__)\s*:/.test(line)) {
      return { block: "other", rest: bold[2], strong: true, label: true };
    }
    return null;
  }
  const hash = HASH_HEADING_RE.exec(line);
  if (hash) return { block: HEADINGS[headingWord(hash[1])] ?? "other", rest: "", strong: true, label: false };
  const plain = PLAIN_HEADING_RE.exec(line);
  if (plain) {
    const block = HEADINGS[headingWord(plain[1])];
    if (block) return { block, rest: plain[2], strong: !plain[2].trim(), label: false };
  }
  return null;
}

function firstSentence(message: string): string {
  const line = message.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry && !/^[#>|`-]{1,3}$/.test(entry)) ?? "";
  const text = cleanText(line.replace(/^#+\s*/, ""));
  const end = text.search(/[.!?](?:\s|$)/);
  return end > 20 ? text.slice(0, end + 1) : text;
}

function lastQuestion(message: string): string | null {
  const lines = message.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last || !/\?\s*(?:\*\*|_)?\s*$/.test(last)) return null;
  const text = cleanText(last.replace(ITEM_RE, "$1"));
  // The question is the last sentence of the line.
  const sentences = text.match(/[^.!?]+[.!?]+/g);
  return (sentences ? sentences[sentences.length - 1] : text).trim() || null;
}

/**
 * Reads the common end-of-turn report: bold headings (Changed, Verified,
 * Still running, Need from you) with numbered or bulleted items, and single
 * "Still waiting:" lines. A message with no such heading still yields its
 * first sentence as finished and a closing question as an ask.
 */
export function parseCatchUpReport(message: string): CatchUpReport {
  const items: Record<Block, string[]> = { needs: [], finished: [], running: [], verified: [], other: [] };
  const seen = new Set<Block>();
  const asks: string[] = [];
  let block: Block | null = null;
  let open: string | null = null;
  let openIndent = 0;
  let subs: string[] = [];
  const flush = () => {
    if (block && open !== null) {
      const text = cleanText(subs.length ? `${open} (${subs.map(cleanText).join(", ")})` : open);
      if (text && !emptyItem(block, text)) items[block].push(text);
    }
    open = null;
    subs = [];
  };
  const weak = new Set<Block>();
  // Whether the block has text yet, the line before was blank, and the
  // last line outside any block (a closing question after the report).
  let filled = false;
  let blank = false;
  let outside: string | null = null;
  let fenced = false;
  for (const line of message.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const waiting = STILL_WAITING_RE.exec(line);
    if (waiting) {
      flush();
      const text = cleanText(waiting[1]);
      if (text && !emptyItem("asks", text)) asks.push(text);
      continue;
    }
    const head = heading(line);
    // "**Why:** ..." inside a list explains its item; it does not end the list.
    if (head?.label && block && block !== "other" && block !== "verified") {
      if (open !== null) open = `${open} ${head.rest}`;
      continue;
    }
    if (head) {
      flush();
      block = head.block;
      filled = Boolean(head.rest.trim());
      blank = false;
      outside = null;
      if (head.strong) seen.add(block);
      else weak.add(block);
      if (head.rest.trim()) {
        open = head.rest;
        openIndent = 0;
      }
      continue;
    }
    if (!line.trim()) {
      flush();
      blank = true;
      continue;
    }
    const item = ITEM_RE.exec(line);
    const indent = line.length - line.trimStart().length;
    // After a blank line, an unindented sentence that is not an item ends
    // the block: "Let me know if you want anything else." is no question.
    if (block && blank && !item && indent === 0 && filled) block = null;
    blank = false;
    if (!block) {
      outside = line;
      continue;
    }
    outside = null;
    filled = true;
    if (item && open !== null && indent > openIndent) {
      // An indented bullet under an item is part of it (its options, say).
      subs.push(item[1]);
    } else if (item) {
      flush();
      open = item[1];
      openIndent = indent;
    } else {
      open = open === null ? line : `${open} ${line}`;
    }
  }
  flush();
  const structured = seen.has("needs") || seen.has("finished") || seen.has("running") || seen.has("verified");
  if (!structured) {
    // Plain "Questions: ..." or "Still running: ..." lines still count.
    if (weak.has("needs")) asks.push(...items.needs);
    const question = lastQuestion(message);
    if (question && !asks.some((entry) => questionKey(entry) === questionKey(question))) asks.push(question);
    const summary = firstSentence(message);
    const finished = summary && !(question && questionKey(summary) === questionKey(question)) && !asks.length ? [summary] : [];
    return { structured: false, finished, needs: null, asks, running: weak.has("running") ? items.running : null };
  }
  const closing = outside ? lastQuestion(outside) : null;
  if (closing && !asks.some((entry) => questionKey(entry) === questionKey(closing))) asks.push(closing);
  return {
    structured: true,
    finished: items.finished,
    needs: seen.has("needs") ? items.needs : null,
    asks,
    running: seen.has("running") ? items.running : null,
  };
}

/** The words of a question, for matching it across reports. */
export function questionKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\s*(?:\d{1,2}[.)]|[-*•])\s+/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const STOP_WORDS = new Set(["the", "a", "an", "to", "of", "or", "and", "on", "for", "in", "is", "it", "this", "that", "your", "you", "me", "i", "we", "do", "should", "can", "please", "still", "waiting"]);

function words(key: string): Set<string> {
  return new Set(key.split(" ").filter((word) => word.length > 1 && !STOP_WORDS.has(word)));
}

/** Two asks are the same when most of their words are. */
export function sameQuestion(a: string, b: string): boolean {
  if (a === b) return true;
  const short = a.length < b.length ? a : b;
  const long = a.length < b.length ? b : a;
  if (short.length >= 16 && long.includes(short)) return true;
  // "pull request 358" and "pull request 359" are two questions.
  const na = a.match(/\d+/g)?.join(" ") ?? "";
  const nb = b.match(/\d+/g)?.join(" ") ?? "";
  if (na !== nb) return false;
  const wa = words(a);
  const wb = words(b);
  if (wa.size < 3 || wb.size < 3) return false;
  let common = 0;
  for (const word of wa) if (wb.has(word)) common += 1;
  // One wording may add words to the other; when each has words the other
  // lacks ("delete the bucket" and "keep the bucket") they are two questions.
  if (common !== wa.size && common !== wb.size) return false;
  return common / (wa.size + wb.size - common) >= 0.6;
}

export function emptyCatchUpPane(paneId: string, workspaceId: string, tabId: string, title: string, at: number): CatchUpPane {
  return { paneId, workspaceId, tabId, title, sessionId: null, questions: [], finished: [], running: [], answered: false, updatedAt: at, gotItAt: null };
}

function ask(questions: CatchUpQuestion[], text: string, at: number): CatchUpQuestion {
  const key = questionKey(text);
  const before = questions.find((question) => sameQuestion(question.key, key));
  // The newest wording is shown; the key stays, so what the user saw keeps matching.
  if (before) return { ...before, text, asked: before.asked + 1, lastAt: at };
  return { key, text, asked: 1, firstAt: at, lastAt: at, seenAt: null };
}

/**
 * One end-of-turn report applied to its pane. A list of open asks replaces
 * the open ones (an ask it drops is closed); "Still waiting" and a closing
 * question add to them; a report that says nothing about asks keeps them.
 * A user prompt in the pane since the last report answered what was open.
 */
export function applyCatchUpReport(pane: CatchUpPane, report: CatchUpReport, at: number): CatchUpPane {
  const before = pane.answered ? [] : pane.questions;
  // Each open question matches at most one ask of this report, and two asks
  // of this report are never folded into one.
  const used = new Set<string>();
  const take = (text: string): CatchUpQuestion | null => {
    const entry = ask(before.filter((question) => !used.has(question.key)), text, at);
    if (used.has(entry.key)) return null;
    used.add(entry.key);
    return entry;
  };
  let questions: CatchUpQuestion[] = before;
  if (report.needs) {
    questions = [];
    for (const text of report.needs) {
      const entry = take(text);
      if (entry) questions.push(entry);
    }
  }
  for (const text of report.asks) {
    // A "Still waiting" line repeating an ask of this report's own list.
    const key = questionKey(text);
    if (report.needs && questions.some((question) => used.has(question.key) && sameQuestion(question.key, key))) continue;
    const entry = take(text);
    if (!entry) continue;
    const index = questions.findIndex((question) => question.key === entry.key);
    questions = index >= 0 ? questions.map((question, i) => (i === index ? entry : question)) : [...questions, entry];
  }
  let finished = pane.finished;
  for (const text of report.finished) {
    const key = questionKey(text);
    finished = [...finished.filter((item) => item.key !== key), { key, text, at }];
  }
  // What runs is what the latest report says runs: a wake-up saying the
  // build finished, with no Still running of its own, clears it.
  const running = (report.running ?? []).slice(0, RUNNING_MAX).map((text) => ({ key: questionKey(text), text, at }));
  return {
    ...pane,
    questions: questions.slice(-QUESTIONS_MAX),
    finished: finished.slice(-FINISHED_MAX),
    running,
    answered: false,
    updatedAt: at,
  };
}

/** The user submitted something in the pane. */
export function applyCatchUpPrompt(pane: CatchUpPane): CatchUpPane {
  return pane.answered || pane.questions.length === 0 ? pane : { ...pane, answered: true };
}

/**
 * Got it: what was on screen is read. Finished items shown go, questions
 * shown stay as seen. Anything that arrived after the screen was drawn is
 * left as it was.
 */
export function applyCatchUpGotIt(pane: CatchUpPane, seen: CatchUpSeen, at: number): CatchUpPane {
  const questions = new Set(seen.questions);
  const finished = new Set(seen.finished);
  return {
    ...pane,
    questions: pane.questions.map((question) =>
      questions.has(question.key) && question.seenAt === null ? { ...question, seenAt: at } : question,
    ),
    finished: pane.finished.filter((item) => !finished.has(item.key)),
    gotItAt: at,
  };
}

/** Open questions of these panes the user has not marked as read. */
export function unseenQuestionCount(panes: readonly CatchUpPane[]): number {
  let count = 0;
  for (const pane of panes) for (const question of pane.questions) if (question.seenAt === null) count += 1;
  return count;
}

/** Items in `next` the screen showing `shown` does not have yet. */
export function newerCatchUpCount(shown: readonly CatchUpPane[], next: readonly CatchUpPane[]): number {
  const byPane = new Map(shown.map((pane) => [pane.paneId, pane]));
  let count = 0;
  for (const pane of next) {
    const before = byPane.get(pane.paneId);
    const questions = new Set(before?.questions.map((question) => `${question.key}\u0000${question.asked}`));
    const finished = new Set(before?.finished.map((item) => `${item.key}\u0000${item.at}`));
    for (const question of pane.questions) if (!questions.has(`${question.key}\u0000${question.asked}`)) count += 1;
    for (const item of pane.finished) if (!finished.has(`${item.key}\u0000${item.at}`)) count += 1;
  }
  return count;
}

/** Whether a pane has anything for the panel. */
export function catchUpPaneHasItems(pane: CatchUpPane): boolean {
  return pane.questions.length > 0 || pane.finished.length > 0 || pane.running.length > 0;
}

// ── While a turn runs ─────────────────────────────────────────────────────
// What an agent is doing or waiting on right now, from what Studio already
// holds (the agent's own rail note, its state and timer, a prompt it raised
// mid-turn), never from its screen and never from a model.

/** How often one agent's live line may change on screen. */
export const CATCH_UP_LIVE_MIN_MS = 60_000;

export interface CatchUpLive {
  key: string;
  kind: "running" | "asking";
  name: string;
  text: string;
  since: number;
  /** Where a click goes, kept with the line so it outlives the agent's state. */
  target?: NavigationTarget;
}

export interface CatchUpLiveShown {
  entry: CatchUpLive | null;
  /** When this agent's line last changed on screen. */
  at: number;
}

export type CatchUpLiveMemo = Readonly<Record<string, CatchUpLiveShown>>;

/**
 * The live lines the panel wants from the rail's agent lines: one per agent
 * mid-turn or waiting on the user. An agent that needs you only because its
 * last report left a question open has none: the panel lists that question
 * in its own row already, whatever words its rail line shows.
 */
export function catchUpLiveLines(lines: readonly AgentLine[]): CatchUpLive[] {
  const wanted: CatchUpLive[] = [];
  for (const line of lines) {
    if ((line.state !== "working" && line.state !== "needs-you") || !line.target) continue;
    if (line.state === "needs-you" && line.fromOpenQuestion) continue;
    wanted.push(
      line.state === "working"
        ? // Its own note, else the task it was given: never the last turn's message, which is old news.
          { key: line.key, kind: "running", name: line.name, text: (line.fromNote ? line.text : line.task) || "Working", since: line.since, target: line.target }
        : { key: line.key, kind: "asking", name: line.name, text: line.text || "Waiting for you in its pane", since: line.since, target: line.target },
    );
  }
  return wanted;
}

function sameLive(a: CatchUpLive | null, b: CatchUpLive | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.text === b.text && a.name === b.name;
}

/**
 * The live lines to show, each agent's changing at most once a minute: an
 * agent's first line shows at once, a later change (new text, a new kind,
 * or the line going) waits until a minute after the last one. `wakeAt` is
 * when a held change may show, or null when nothing waits.
 */
export function throttleCatchUpLive(
  memo: CatchUpLiveMemo,
  next: readonly CatchUpLive[],
  now: number,
  minMs = CATCH_UP_LIVE_MIN_MS,
): { memo: Record<string, CatchUpLiveShown>; shown: CatchUpLive[]; wakeAt: number | null } {
  const out: Record<string, CatchUpLiveShown> = {};
  let wakeAt: number | null = null;
  const wanted = new Map(next.map((entry) => [entry.key, entry]));
  for (const key of new Set([...Object.keys(memo), ...wanted.keys()])) {
    const before = memo[key];
    const want = wanted.get(key) ?? null;
    if (!before) {
      if (want) out[key] = { entry: want, at: now };
      continue;
    }
    if (sameLive(before.entry, want)) {
      // The same words with a newer timer: the line itself has not changed.
      out[key] = want ? { entry: { ...want, since: before.entry?.since ?? want.since }, at: before.at } : before;
    } else if (now - before.at >= minMs) {
      out[key] = { entry: want, at: now };
    } else {
      out[key] = before;
      const at = before.at + minMs;
      wakeAt = wakeAt === null ? at : Math.min(wakeAt, at);
    }
    // A line gone for a minute is forgotten, so it shows at once if it returns.
    if (out[key].entry === null && now - out[key].at >= minMs) delete out[key];
  }
  const shown = Object.values(out)
    .map((value) => value.entry)
    .filter((entry): entry is CatchUpLive => entry !== null);
  return { memo: out, shown, wakeAt };
}

/** Live lines in `next` the screen showing `shown` does not have yet. */
export function newerCatchUpLiveCount(shown: readonly CatchUpLive[], next: readonly CatchUpLive[]): number {
  const before = new Map(shown.map((entry) => [entry.key, entry]));
  let count = 0;
  for (const entry of next) if (!sameLive(before.get(entry.key) ?? null, entry)) count += 1;
  return count;
}

// ── For the Agents tab and the rail ───────────────────────────────────────

/**
 * Panes whose last report left a question open, by pane id, with the
 * question an agent card shows: the newest unseen one, else the newest.
 * With the setting on, such an agent reads "Needs you" rather than "Done".
 */
export function catchUpOpenQuestions(panes: readonly CatchUpPane[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pane of panes) {
    // Answered in the pane: it no longer waits on the user.
    if (pane.questions.length === 0 || pane.answered) continue;
    const newest = [...pane.questions].sort((a, b) => Number(a.seenAt !== null) - Number(b.seenAt !== null) || b.lastAt - a.lastAt);
    out[pane.paneId] = newest[0].text;
  }
  return out;
}

// ── The Got it record ─────────────────────────────────────────────────────
// What the user marked as read, per agent session, in
// <codara home>/workspace-data/<workspace>/catch-up/<session id>.json, so an
// agent can tell what its user has seen. Documented in
// docs/on-your-machine.md ("The Got it record").

export const CATCH_UP_RECORD_VERSION = 1;

export interface CatchUpGotItRecord {
  version: typeof CATCH_UP_RECORD_VERSION;
  sessionId: string;
  paneId: string;
  workspaceId: string;
  /** When Got it was last pressed (ms since 1970). */
  gotItAt: number;
  /** The open questions the user has seen, with when (ms). */
  seen: { text: string; asked: number; seenAt: number }[];
  /** Open questions the user has not seen yet. */
  unseen: { text: string; asked: number }[];
  /** The results the user cleared with this Got it. */
  finished: string[];
}

/** A session id safe as a file name, or null. */
export function catchUpRecordName(sessionId: string | null | undefined): string | null {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) return null;
  return `${sessionId}.json`;
}

/** The record for a pane after Got it: `before` is the pane as it was, `after` as it is now. */
export function catchUpGotItRecord(before: CatchUpPane, after: CatchUpPane, at: number): CatchUpGotItRecord | null {
  if (!catchUpRecordName(after.sessionId)) return null;
  const kept = new Set(after.finished.map((item) => item.key));
  return {
    version: CATCH_UP_RECORD_VERSION,
    sessionId: after.sessionId as string,
    paneId: after.paneId,
    workspaceId: after.workspaceId,
    gotItAt: at,
    seen: after.questions
      .filter((question) => question.seenAt !== null)
      .map((question) => ({ text: question.text, asked: question.asked, seenAt: question.seenAt as number })),
    unseen: after.questions.filter((question) => question.seenAt === null).map((question) => ({ text: question.text, asked: question.asked })),
    finished: before.finished.filter((item) => !kept.has(item.key)).map((item) => item.text),
  };
}
