// What came while the user was away from a tab (DESIGN.md, "Catch-up
// panel"): "While you were away", at most five existing headlines, shown
// only after more than ten minutes out of focus, and where the "New since you
// looked" line goes in the thread. Times come from the stored exchanges and
// asks; when he last looked is kept per session in localStorage. No model.
// Kept apart from React so scripts/test-catch-up-thread.cjs runs it without
// the app.

import { catchUpListedQuestions, catchUpRoutine, questionKey, type CatchUpPane } from "@shared/catch-up";
import { catchUpIsFiller } from "@shared/catch-up-filler";
import { formatAgentSpan } from "@shared/agent-board";
import { catchUpAnswerState, catchUpBareText, catchUpVerdict, type CatchUpAnswerState, type CatchUpThread } from "./catch-up-thread";
import { catchUpAskLines } from "./catch-up-rows";

/** Out of focus for longer than this, the panel says what came meanwhile. */
export const CATCH_UP_AWAY_MS = 10 * 60_000;
export const CATCH_UP_AWAY_LINES = 5;

export interface CatchUpAwayLine {
  text: string;
  state: CatchUpAnswerState;
  at: number;
}

export interface CatchUpAway {
  /** "14 min", "2h". */
  span: string;
  lines: CatchUpAwayLine[];
}

/** Where "New since you looked" goes: before an exchange, or before one of its "+ New" lines. */
export interface CatchUpNewMark {
  key: string;
  /** The index of the first new "+ New" line when the answer itself is older; null: before the exchange. */
  update: number | null;
}

// An ask first (it waits on him), then a failure, then the rest, newest first.
const RANK: Record<CatchUpAnswerState, number> = { asked: 0, failed: 1, working: 2, done: 3, answered: 3 };

/**
 * What arrived after `since` and up to `until` (when he came back), at most
 * five headlines as the thread and the cards already word them. Null when he
 * was not away for more than ten minutes, or nothing came.
 */
export function catchUpAway(pane: CatchUpPane | null, since: number | null, until: number): CatchUpAway | null {
  if (!pane || since === null || until - since <= CATCH_UP_AWAY_MS) return null;
  const within = (at: number | undefined): at is number => at !== undefined && at > since && at <= until;
  const lines: CatchUpAwayLine[] = [];
  for (const question of catchUpListedQuestions(pane)) {
    if (!within(question.lastAt)) continue;
    lines.push({ text: headline(catchUpAskLines(question).head), state: "asked", at: question.lastAt });
  }
  for (const entry of pane.asked ?? []) {
    if (entry.state !== "waiting" && within(entry.doneAt) && (entry.answerLine ?? "").trim()) {
      const line = entry.answerLine ?? "";
      lines.push({ text: headline(line), state: catchUpAnswerState(line, false), at: entry.doneAt });
    }
    for (const update of entry.updates ?? []) {
      if (within(update.at) && !update.asks) lines.push({ text: headline(update.line), state: catchUpAnswerState(update.line, false), at: update.at });
    }
  }
  // What it reported mid-turn counts too, when it names a result: a long turn
  // may finish several things before its one answer.
  for (const update of pane.highlights ?? []) {
    if (update.kind !== "update" || !within(update.at)) continue;
    const state = catchUpAnswerState(update.text, false);
    if (state !== "answered" && !catchUpRoutine(update.text)) lines.push({ text: headline(update.text), state, at: update.at });
  }
  // An answer that only asked is worded as its ask, and a turn's last message
  // is also its answer: one line each.
  const once: CatchUpAwayLine[] = [];
  for (const line of lines) {
    const key = questionKey(line.text);
    if (key && !catchUpIsFiller(line.text) && !once.some((other) => questionKey(other.text) === key)) once.push(line);
  }
  if (!once.length) return null;
  once.sort((a, b) => RANK[a.state] - RANK[b.state] || b.at - a.at);
  return { span: awaySpan(until - since), lines: once.slice(0, CATCH_UP_AWAY_LINES) };
}

/** A line's first sentence, its words alone. */
function headline(markdown: string): string {
  return catchUpBareText(catchUpVerdict(markdown).verdict);
}

function awaySpan(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : formatAgentSpan(ms);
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
