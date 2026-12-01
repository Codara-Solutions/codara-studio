// The user's own questions to an agent session, and its answers, for the
// Catch-up panel (DESIGN.md, "Catch-up panel", "You asked"). Studio-side
// only: nothing is typed or sent for it, and no agent reads it. Plain rules,
// no model call. Pure, so scripts/test-catch-up-asked.cjs runs it without
// the app.
//
// The rules, in order:
// - A prompt is a question when the user typed and sent it from the keyboard
//   in that pane (Studio's own lines, another agent's session message, a
//   brief on the command line and a mailbox wake are not) and its text, code
//   and web addresses aside, has a question mark that ends a sentence. A
//   slash command or a shell line ("/", "!") is none. A long message with
//   several questions is one row: its first question is the headline, the
//   whole message is what opens.
// - One turn, one answer: a prompt that comes while a question waits (typed
//   during the turn, or after one the user stopped without Esc) joins that
//   row, and the next final message answers both.
// - Esc or Ctrl+C in the pane after the question's last prompt and before an
//   answer: Claude Code reports nothing for a stopped turn, so the row says it
//   was stopped when the next prompt comes (that prompt starts afresh) or a
//   turn no prompt started ends (its message is an ordinary report).
// - A prompt of a later session in the pane (after /clear, a restart, a
//   crash) closes a question an earlier one left waiting, as ended.
// - The final message is the answer, without what it asks back (Needs you
//   lists that). A message that only asks back leaves no answer: the row
//   goes, and the ask under Needs you is the reply. A turn that answered a
//   question adds no Finished row, unless its message is a work report with
//   Finished lines (the caller keeps those).
// - A waiting row taken with its own Got it: the answer, when it comes, is an
//   ordinary report under Finished.
// - A turn that ends with no message, or a session that ends, closes the row
//   with a line saying so. A runtime that reports no prompt text (Codex) has
//   no rows.

import { catchUpAnswerMarkdown, catchUpHeadline, catchUpPlainText, type CatchUpAsked, type CatchUpPane } from "./catch-up";
import { studioTypedMessage } from "./studio-message";

/** At most this many questions per session; the oldest go first. */
export const CATCH_UP_ASKED_MAX = 10;
/** A closed question older than this goes, as a pane does. */
export const CATCH_UP_ASKED_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
const QUESTION_MAX_CHARS = 2_000;
const ANSWER_MAX_CHARS = 6_000;
const HEADLINE_MAX_CHARS = 140;

/** A prompt as the hooks report it, with what Studio saw in the pane before it. */
export interface CatchUpPromptEvent {
  prompt: string;
  at: number;
  sessionId: string | null;
  /** Sent with Enter from the keyboard in that pane, not injected. */
  typed: boolean;
  /** The pane's last Esc or Ctrl+C. */
  interruptAt?: number;
}

// "?" ending a sentence: at the end, before a space, a closing mark or emphasis.
const QUESTION_MARK_RE = /[?？](?=$|[\s)\]"'”’»*_])/;

/** What a prompt says in words: no code, no web address (a "?" there asks nothing). */
function prose(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
}

/** The prompt without the lines Studio typed into it (a queued line rides along). */
function ownText(prompt: string): string {
  return prompt
    .split(/\r?\n/)
    .filter((line) => studioTypedMessage(line) === null)
    .join("\n")
    .trim();
}

/** Whether a prompt the user sent is a question (see the rules above). */
export function catchUpIsQuestion(prompt: string): boolean {
  const text = ownText(prompt);
  if (!text || /^[/!]/.test(text)) return false;
  return QUESTION_MARK_RE.test(prose(text));
}

function cutAtWord(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space >= head.length / 2 ? head.slice(0, space) : head).replace(/[\s,;:]+$/u, "")}…`;
}

function bounded(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

// A short word that ends with a full stop but not a sentence.
const ABBREVIATION_RE = /(?:^|\s)(?:e\.g|i\.e|etc|vs|cf|approx|no|Mr|Ms|Mrs|Dr|St)\.$/i;

/** The prompt's sentences: a stop ends one only before a space or the end, so paths, versions and addresses stay whole. */
function sentencesOf(flat: string): string[] {
  const out: string[] = [];
  for (const piece of flat.split(/(?<=[.!?？])\s+/)) {
    const last = out.length - 1;
    if (last >= 0 && ABBREVIATION_RE.test(out[last])) out[last] = `${out[last]} ${piece}`;
    else out.push(piece);
  }
  return out;
}

/** The row's headline: the prompt's first sentence with a question mark, one plain line, its code and addresses kept as words. */
export function catchUpAskedHeadline(prompt: string): string {
  // Inline code is held aside as a token while sentences are found, so a "?"
  // or ". " inside it neither ends a sentence nor makes one a question.
  const codes: string[] = [];
  const masked = ownText(prompt)
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`([^`\n]*)`/g, (_, code: string) => `${codes.push(code) - 1}`);
  const flat = catchUpPlainText(masked)
    .replace(/\*\*|__/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = sentencesOf(flat);
  const question = sentences.find((sentence) => QUESTION_MARK_RE.test(prose(sentence))) ?? sentences[0] ?? flat;
  const words = (question.trim() || flat).replace(/(\d+)/g, (_, index: string) => codes[Number(index)] ?? "");
  return cutAtWord(words, HEADLINE_MAX_CHARS);
}

function withAsked(pane: CatchUpPane, asked: CatchUpAsked[]): CatchUpPane {
  return { ...pane, asked };
}

function swap(list: CatchUpAsked[], from: CatchUpAsked, to: CatchUpAsked): CatchUpAsked[] {
  return list.map((entry) => (entry === from ? to : entry));
}

/** The question waiting for its answer, if any: at most one per session. */
export function catchUpWaitingAsk(pane: CatchUpPane): CatchUpAsked | null {
  return pane.asked?.find((entry) => entry.state === "waiting") ?? null;
}

function fresh(list: readonly CatchUpAsked[], now: number): CatchUpAsked[] {
  return list.filter((entry) => entry.state === "waiting" || now - (entry.doneAt ?? entry.at) <= CATCH_UP_ASKED_MAX_AGE_MS);
}

/** The pane without its closed questions past their age (the same pane when none are). */
export function applyCatchUpAskedExpiry(pane: CatchUpPane, now: number): CatchUpPane {
  const asked = fresh(pane.asked ?? [], now);
  return asked.length === (pane.asked ?? []).length ? pane : withAsked(pane, asked);
}

/** When the user last asked this pane's session something: a pane is as recent as that. */
export function catchUpAskedAt(pane: CatchUpPane): number {
  return (pane.asked ?? []).reduce((latest, entry) => Math.max(latest, entry.lastAt), 0);
}

/** A prompt the session received: a new question, one joining the waiting one, or nothing. */
export function applyCatchUpAsk(pane: CatchUpPane, event: CatchUpPromptEvent): CatchUpPane {
  let asked = fresh(pane.asked ?? [], event.at);
  let waiting = asked.find((entry) => entry.state === "waiting") ?? null;
  if (waiting && event.interruptAt !== undefined && event.interruptAt >= waiting.lastAt) {
    asked = swap(asked, waiting, { ...waiting, state: "stopped", doneAt: event.at });
    waiting = null;
  }
  // A question an earlier session left waiting (it died with no end) is not this one's to join.
  if (waiting && event.sessionId && waiting.sessionId && waiting.sessionId !== event.sessionId) {
    asked = swap(asked, waiting, { ...waiting, state: "ended", doneAt: event.at });
    waiting = null;
  }
  const text = event.typed ? ownText(event.prompt) : "";
  if (waiting && text) {
    asked = swap(asked, waiting, { ...waiting, text: bounded(`${waiting.text}\n\n${text}`, QUESTION_MAX_CHARS), lastAt: event.at, prompts: waiting.prompts + 1 });
  } else if (!waiting && text && catchUpIsQuestion(text)) {
    const entry: CatchUpAsked = {
      key: `ask@${event.at}`,
      text: bounded(text, QUESTION_MAX_CHARS),
      headline: catchUpAskedHeadline(text),
      at: event.at,
      lastAt: event.at,
      prompts: 1,
      state: "waiting",
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    };
    asked = [...asked, entry].slice(-CATCH_UP_ASKED_MAX);
  }
  const same = asked.length === (pane.asked ?? []).length && asked.every((entry, index) => entry === pane.asked?.[index]);
  return same ? pane : withAsked(pane, asked);
}

/**
 * The turn ended with `message` (null: with none). Returns the pane and
 * whether the message answered a question. `interruptAt` is the pane's last
 * Esc or Ctrl+C: one after the question means its turn was stopped, so this
 * turn (a background task's follow-up) answers something else.
 */
export function applyCatchUpAnswer(
  pane: CatchUpPane,
  message: string | null,
  sessionId: string | null,
  at: number,
  interruptAt?: number,
): { pane: CatchUpPane; answered: boolean } {
  const waiting = catchUpWaitingAsk(pane);
  // A nested session in the same pane (a `claude -p` run) answers nothing.
  if (!waiting || (sessionId && waiting.sessionId && sessionId !== waiting.sessionId)) return { pane, answered: false };
  const asked = pane.asked ?? [];
  if (interruptAt !== undefined && interruptAt >= waiting.lastAt) return { pane: withAsked(pane, swap(asked, waiting, { ...waiting, state: "stopped", doneAt: at })), answered: false };
  if (!message || !message.trim()) return { pane: withAsked(pane, swap(asked, waiting, { ...waiting, state: "silent", doneAt: at })), answered: true };
  const answer = catchUpAnswerMarkdown(message);
  // It only asked back: that ask is the reply, under Needs you.
  if (!answer) return { pane: withAsked(pane, asked.filter((entry) => entry !== waiting)), answered: true };
  const done: CatchUpAsked = {
    ...waiting,
    state: "answered",
    answer: bounded(answer, ANSWER_MAX_CHARS),
    answerLine: catchUpHeadline(answer),
    doneAt: at,
  };
  return { pane: withAsked(pane, swap(asked, waiting, done)), answered: true };
}

/** The session ended: a question still waiting gets no answer. */
export function applyCatchUpAskEnded(pane: CatchUpPane, at: number): CatchUpPane {
  const waiting = catchUpWaitingAsk(pane);
  return waiting ? withAsked(pane, swap(pane.asked ?? [], waiting, { ...waiting, state: "ended", doneAt: at })) : pane;
}

/** The quiet line a closed row shows under the question. */
export function catchUpAskedLine(entry: CatchUpAsked): string {
  switch (entry.state) {
    case "answered":
      return entry.answerLine ?? "";
    case "stopped":
      return "Stopped before it answered";
    case "ended":
      return "The session ended before it answered";
    case "silent":
      return "The turn ended with no written answer";
    default:
      return "";
  }
}

const STATES = new Set<CatchUpAsked["state"]>(["waiting", "answered", "stopped", "ended", "silent"]);

/** A question read back from the state file, or null when it is malformed. */
export function validCatchUpAsked(value: unknown): value is CatchUpAsked {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<CatchUpAsked>;
  const time = (field: unknown) => typeof field === "number" && Number.isFinite(field);
  return (
    typeof entry.key === "string" &&
    typeof entry.text === "string" &&
    typeof entry.headline === "string" &&
    time(entry.at) &&
    time(entry.lastAt) &&
    time(entry.prompts) &&
    STATES.has(entry.state as CatchUpAsked["state"]) &&
    (entry.answer === undefined || typeof entry.answer === "string") &&
    (entry.answerLine === undefined || typeof entry.answerLine === "string") &&
    (entry.sessionId === undefined || typeof entry.sessionId === "string") &&
    (entry.doneAt === undefined || time(entry.doneAt))
  );
}
