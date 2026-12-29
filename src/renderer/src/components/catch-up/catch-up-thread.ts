// What the Catch-up panel draws for one tab (DESIGN.md, "Catch-up panel"):
// the asks waiting on the user ("Your move"), then the thread, oldest first:
// what he typed on the right, the agent's one answer per exchange on the
// left with a state label and its first sentence as the verdict. Read from the stored exchanges (src/shared/catch-up-asked.ts),
// the open asks and the rail's live line; no model, no Markdown parsed here.
// Kept apart from React so scripts/test-catch-up-thread.cjs runs it without
// the app.

import { catchUpIsTitle, catchUpListedQuestions, catchUpPlainText, catchUpRoutine, type CatchUpAsked, type CatchUpAskedUpdate, type CatchUpLive, type CatchUpPane } from "@shared/catch-up";
import { catchUpSubjectState } from "@shared/catch-up-summary";
import { splitCatchUpMarkdown } from "@shared/catch-up-body";
import { formatAgentSpan } from "@shared/agent-board";
import { catchUpAskLines } from "./catch-up-ask";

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
  /** The "+ New" line that turned the answer to Failed (drawn in the danger colour), else null. */
  failedBy: number | null;
  /** When its newest message came; null while the turn runs. */
  at: number | null;
  /** When its first message came (the answer, before any "+ New" line); null while the turn runs. */
  answeredAt: number | null;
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
}

export interface CatchUpThread {
  moves: CatchUpMove[];
  items: CatchUpThreadItem[];
}

// Finished work in the newest sentence: "Done", "Merged #41", "It's live".
const DONE_RE =
  /\b(?:done|fixed|merged|shipped|deployed|released|landed|live|ready|finished|passed|passes|pass|green|added|removed|renamed|updated|changed|created|wrote|written|built|moved|switched|installed|opened|closed|sorted|cleaned|set up|works|working again|deleted|improved|restored|replaced|published|hech[oa]s?|list[oa]s?|arreglad[oa]s?|corregid[oa]s?|fusionad[oa]s?|publicad[oa]s?|cread[oa]s?|a\u00f1adid[oa]s?|eliminad[oa]s?|borrad[oa]s?|quitad[oa]s?|cambiad[oa]s?|actualizad[oa]s?|terminad[oa]s?|funcionan?|pasan)\b/i;
const FALLO_RE = /(?<!\b(?:no|ningun[oa]?|nada|nunca)\s(?:\p{L}+\s)?)(?<!\p{L})(?:fall\u00f3|fallan?|fallaron|fallado)(?!\p{L})(?!.*\b(?:arreglad|corregid))/iu;

/** A message's newest line says how the exchange stands. */
export function catchUpAnswerState(line: string, asks: boolean): Exclude<CatchUpAnswerState, "working"> {
  if (asks) return "asked";
  if (catchUpSubjectState(catchUpPlainText(line)) === "failed" || FALLO_RE.test(line)) return "failed";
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

/** Inline Markdown as the words alone: no bold, code or link marks. */
export function catchUpBareText(markdown: string): string {
  return catchUpPlainText(markdown)
    .replace(/\*\*|__|`/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const LIST_MARK_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;

/**
 * An answer that opens with section titles ("**Changed**", "## Summary"):
 * its first list item or paragraph under them, and what follows that.
 * Null when it opens with a sentence.
 */
export function catchUpTitledOpening(markdown: string): { lead: string; after: string } | null {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length && (!lines[index].trim() || catchUpIsTitle(lines[index]))) index += 1;
  if (index >= lines.length || !lines.slice(0, index).some((line) => line.trim())) return null;
  let end = index + 1;
  if (!LIST_MARK_RE.test(lines[index])) while (end < lines.length && lines[end].trim() && !LIST_MARK_RE.test(lines[end])) end += 1;
  return {
    lead: lines.slice(index, end).map((line) => line.trim()).join(" ").replace(LIST_MARK_RE, ""),
    after: lines.slice(end).join("\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd(),
  };
}

function answerOf(entry: CatchUpAsked, newest: boolean, asksOpen: boolean, working: CatchUpLive | null, now: number): CatchUpThreadAnswer | null {
  const updates = entry.updates ?? [];
  const waiting = entry.state === "waiting";
  const markdown = entry.answer ?? entry.answerLine ?? "";
  // A turn that ended with no message (silent, ended) still shows the wake-ups that came after it.
  if (waiting || (!markdown.trim() && updates.length === 0)) {
    // No answer yet: a bubble only while the agent works on it.
    if (!(waiting && newest && working)) return null;
    return { state: "working", label: workingLabel(working.since, now), verdict: "", more: "", body: "", updates: [], failedBy: null, at: null, answeredAt: null };
  }
  const opening = catchUpTitledOpening(markdown);
  const { head, rest } = opening ? { head: opening.lead, rest: opening.after } : splitCatchUpMarkdown(markdown);
  const { verdict, more } = catchUpVerdict(head ?? entry.answerLine ?? "");
  const last = updates[updates.length - 1];
  const line = last?.line ?? entry.answerLine ?? catchUpPlainText(verdict);
  // "Asked you" while its ask is open: once he answered, it reads as what it said.
  const asks = newest && asksOpen && (last ? last.asks === true : entry.askedBack === true);
  let state: CatchUpAnswerState = catchUpAnswerState(line, asks);
  // The newest exchange still runs: its agent works, or its newest word is that work started or goes on.
  if (newest && state !== "asked" && state !== "failed" && (working || catchUpRoutine(line))) state = "working";
  const since = working?.since ?? last?.at ?? entry.doneAt ?? entry.at;
  const label = state === "working" ? workingLabel(since, now) : CATCH_UP_STATE_LABELS[state];
  // The state is read from the newest line: when that is a "+ New" line, it is what failed.
  const failedBy = state === "failed" && last ? updates.length - 1 : null;
  return { state, label, verdict, more, body: rest, updates, failedBy, at: settledAt(entry), answeredAt: entry.doneAt ?? entry.at };
}

/** An unknown start (0) shows no age rather than one counted from 1970. */
function workingLabel(since: number, now: number): string {
  return since > 0 ? `Working · ${formatAgentSpan(now - since)}` : "Working";
}

/** When an exchange's newest word arrived. */
function settledAt(entry: CatchUpAsked): number {
  const updates = entry.updates ?? [];
  return updates[updates.length - 1]?.at ?? entry.doneAt ?? entry.at;
}

/**
 * The agent's working line, unless it began before the newest answer came:
 * that is the turn the answer ended, its line held on screen for a minute
 * by throttleCatchUpLive.
 */
function workingNow(live: readonly CatchUpLive[], exchanges: readonly CatchUpAsked[]): CatchUpLive | null {
  const working = live.find((entry) => entry.kind === "running") ?? null;
  const newest = exchanges[exchanges.length - 1];
  if (!working || !newest || newest.state === "waiting") return working;
  return working.since > settledAt(newest) ? working : null;
}

/** The tab's thread: its asks, and its exchanges oldest first. */
export function catchUpThread(pane: CatchUpPane | null, live: readonly CatchUpLive[], now: number): CatchUpThread {
  const exchanges = pane?.asked ?? [];
  const working = workingNow(live, exchanges);
  const moves: CatchUpMove[] = [];
  for (const entry of live) {
    if (entry.kind !== "asking") continue;
    moves.push({ key: `live:${entry.key}`, title: entry.text, lines: [], pick: null });
  }
  if (pane) {
    for (const question of catchUpListedQuestions(pane)) {
      const ask = catchUpAskLines(question);
      const { verdict, more } = catchUpVerdict(ask.head);
      moves.push({
        key: `q:${question.key}`,
        title: catchUpPlainText(verdict),
        lines: [...(more ? [catchUpPlainText(more)] : []), ...ask.options, ...(ask.more > 0 ? [`+${ask.more} more`] : [])],
        pick: ask.pick,
      });
    }
  }
  const items = exchanges.map((entry, index): CatchUpThreadItem => ({
    key: entry.key,
    prompt: entry.prompts > 0 && entry.text.trim() ? entry.text : null,
    at: entry.at,
    answer: answerOf(entry, index === exchanges.length - 1, moves.length > 0, working, now),
  }));
  return { moves, items };
}

/** Where "New since you looked" goes: before an exchange, or before one of its "+ New" lines. */
export interface CatchUpNewMark {
  key: string;
  /** The index of the first new "+ New" line when the answer itself is older; null: before the exchange. */
  update: number | null;
}

/**
 * The first thing in the thread that arrived after he last looked at the
 * tab: an answer, or a "+ New" line on an older answer. His own prompts are
 * not news. Null when nothing did, or when he never looked yet.
 */
export function catchUpNewMark(thread: CatchUpThread, since: number | null): CatchUpNewMark | null {
  if (since === null) return null;
  for (const item of thread.items) {
    const answer = item.answer;
    if (!answer) continue;
    if (answer.answeredAt !== null && answer.answeredAt > since) return { key: item.key, update: null };
    const first = answer.updates.findIndex((update) => update.at > since);
    if (first >= 0) return { key: item.key, update: first };
  }
  return null;
}
