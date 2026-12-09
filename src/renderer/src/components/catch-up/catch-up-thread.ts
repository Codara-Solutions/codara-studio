// What the Catch-up panel draws for one tab (DESIGN.md, "Catch-up panel"):
// the asks waiting on the user ("Your move"), then the thread, oldest first:
// what he typed on the right, the agent's one answer per exchange on the
// left with a state label and its first sentence as the verdict, and what
// still runs. Read from the stored exchanges (src/shared/catch-up-asked.ts),
// the open asks and the rail's live line; no model, no Markdown parsed here.
// Kept apart from React so scripts/test-catch-up-thread.cjs runs it without
// the app.

import { catchUpListedQuestions, catchUpPlainText, catchUpRoutine, catchUpRoutineRunning, type CatchUpAsked, type CatchUpAskedUpdate, type CatchUpLive, type CatchUpPane } from "@shared/catch-up";
import { catchUpSubjectState } from "@shared/catch-up-summary";
import { splitCatchUpMarkdown } from "@shared/catch-up-body";
import { formatAgentSpan } from "@shared/agent-board";
import { catchUpAskLines } from "./catch-up-rows";

export type CatchUpAnswerState = "done" | "answered" | "working" | "asked" | "failed";

export const CATCH_UP_STATE_LABELS: Record<CatchUpAnswerState, string> = {
  done: "Done",
  answered: "Answered",
  working: "Working",
  asked: "Asked you",
  failed: "Failed",
};

export interface CatchUpThreadAnswer {
  state: CatchUpAnswerState;
  /** "Done", or "Working · 6 min". */
  label: string;
  /** The first sentence, Markdown inline: drawn bold. */
  verdict: string;
  /** The rest of the opening paragraph, Markdown inline. */
  more: string;
  /** What follows the opening paragraph (lists, tables), Markdown. */
  body: string;
  /** Later wake-ups that said something new: one "+ New" line each. */
  updates: CatchUpAskedUpdate[];
  /** When its newest message came; null while the turn runs. */
  at: number | null;
}

export interface CatchUpThreadItem {
  key: string;
  /** What the user typed (several prompts joined), Markdown; null for an exchange the agent started. */
  prompt: string | null;
  at: number;
  answer: CatchUpThreadAnswer | null;
}

export interface CatchUpMove {
  key: string;
  /** The ask's first sentence. */
  title: string;
  /** The rest of the ask's own words, its options and the agent's pick, a line each. */
  lines: string[];
  pick: string | null;
  meta: string;
}

export interface CatchUpThread {
  moves: CatchUpMove[];
  items: CatchUpThreadItem[];
  /** What still runs in this tab: one thing by its words, or how many. */
  running: { text: string; since: number | null; count: number } | null;
  /** Wake-ups that said nothing new. */
  quiet: number;
}

// Finished work in the newest sentence: "Done", "Merged #41", "It's live".
const DONE_RE =
  /\b(?:done|fixed|merged|shipped|deployed|released|landed|live|ready|finished|passed|passes|pass|green|added|removed|renamed|updated|changed|created|wrote|written|built|moved|switched|installed|opened|closed|sorted|cleaned|set up|works|working again)\b/i;

/** A message's newest line says how the exchange stands. */
export function catchUpAnswerState(line: string, asks: boolean): Exclude<CatchUpAnswerState, "working"> {
  if (asks) return "asked";
  if (catchUpSubjectState(catchUpPlainText(line)) === "failed") return "failed";
  return DONE_RE.test(line) && !/\?\s*$/.test(line.trim()) ? "done" : "answered";
}

// A sentence ends at ". ", "! " or "? " outside code and a link's brackets,
// past any bold or quote mark that closes with it.
const END_RE = /[.!?](?:\*\*|__|["'’”)])*(?=\s|$)/g;

/** A paragraph as its first sentence and the rest, Markdown inline kept. */
export function catchUpVerdict(paragraph: string): { verdict: string; more: string } {
  const text = paragraph.trim();
  for (const match of text.matchAll(END_RE)) {
    const end = (match.index ?? 0) + match[0].length;
    const before = text.slice(0, end);
    const open = (before.match(/`/g)?.length ?? 0) % 2 === 1 || before.lastIndexOf("[") > before.lastIndexOf(")");
    if (open || end < 4) continue;
    // A bold verdict keeps its marks whole: "**Yes. Fixed.** More" ends after the bold.
    const bold = (before.match(/\*\*/g)?.length ?? 0) % 2 === 1;
    if (bold) continue;
    return { verdict: before.trim(), more: text.slice(end).trim() };
  }
  return { verdict: text, more: "" };
}

function ago(at: number, now: number): string {
  const span = formatAgentSpan(now - at);
  return span === "<1m" ? "just now" : `${span} ago`;
}

function answerOf(entry: CatchUpAsked, newest: boolean, working: CatchUpLive | null, now: number): CatchUpThreadAnswer | null {
  const updates = entry.updates ?? [];
  const waiting = entry.state === "waiting";
  const markdown = entry.answer ?? entry.answerLine ?? "";
  if (waiting || !markdown.trim()) {
    // No answer yet: a bubble only while the agent works on it.
    if (!(waiting && newest && working)) return null;
    return { state: "working", label: `Working · ${formatAgentSpan(now - working.since)}`, verdict: "", more: "", body: "", updates: [], at: null };
  }
  const { head, rest } = splitCatchUpMarkdown(markdown);
  const { verdict, more } = catchUpVerdict(head ?? entry.answerLine ?? "");
  const last = updates[updates.length - 1];
  const line = last?.line ?? entry.answerLine ?? catchUpPlainText(verdict);
  let state: CatchUpAnswerState = catchUpAnswerState(line, last ? last.asks === true : entry.askedBack === true);
  // The newest exchange still runs: its agent works, or its newest word is that work started or goes on.
  if (newest && state !== "asked" && state !== "failed" && (working || catchUpRoutine(line))) state = "working";
  const since = working?.since ?? last?.at ?? entry.doneAt ?? entry.at;
  const label = state === "working" ? `Working · ${formatAgentSpan(now - since)}` : CATCH_UP_STATE_LABELS[state];
  return { state, label, verdict, more, body: rest, updates, at: last?.at ?? entry.doneAt ?? entry.at };
}

/** The tab's thread: its asks, its exchanges oldest first, what still runs and the quiet updates. */
export function catchUpThread(pane: CatchUpPane | null, live: readonly CatchUpLive[], now: number): CatchUpThread {
  const working = live.find((entry) => entry.kind === "running") ?? null;
  const moves: CatchUpMove[] = [];
  for (const entry of live) {
    if (entry.kind !== "asking") continue;
    moves.push({ key: `live:${entry.key}`, title: entry.text, lines: [], pick: null, meta: "waiting now" });
  }
  const exchanges = pane?.asked ?? [];
  if (pane) {
    for (const question of catchUpListedQuestions(pane)) {
      const ask = catchUpAskLines(question);
      const { verdict, more } = catchUpVerdict(ask.head);
      const asked = question.asked > 1 ? `asked ${question.asked} times since ${ago(question.firstAt, now)}` : `asked ${ago(question.lastAt, now)}`;
      moves.push({
        key: `q:${question.key}`,
        title: catchUpPlainText(verdict),
        lines: [...(more ? [catchUpPlainText(more)] : []), ...ask.options, ...(ask.more > 0 ? [`+${ask.more} more`] : [])],
        pick: ask.pick,
        meta: asked,
      });
    }
  }
  const items = exchanges.map((entry, index): CatchUpThreadItem => ({
    key: entry.key,
    prompt: entry.prompts > 0 && entry.text.trim() ? entry.text : null,
    at: entry.at,
    answer: answerOf(entry, index === exchanges.length - 1, working, now),
  }));
  const quiet = exchanges.reduce((sum, entry) => sum + (entry.quiet ?? 0), 0);
  const listed = (pane?.running ?? []).filter((item) => !catchUpRoutineRunning(item.text));
  const running = working
    ? { text: working.text, since: working.since, count: 1 }
    : listed.length === 1
      ? { text: catchUpPlainText(listed[0].text), since: null, count: 1 }
      : listed.length > 1
        ? { text: `${listed.length} things running in this tab`, since: null, count: listed.length }
        : null;
  return { moves, items, running, quiet };
}
