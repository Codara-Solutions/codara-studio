// The thread of an agent session for the Catch-up panel (DESIGN.md,
// "Catch-up panel"): what the user typed to it and what it answered.
// Studio-side only: nothing is typed or sent for it, and no agent reads it.
// Plain rules, no model call. Pure, so scripts/test-catch-up-asked.cjs runs
// it without the app.
//
// The rules, in order:
// - A prompt opens an exchange when the user typed and sent it from the
//   keyboard in that pane (Studio's own lines, another agent's session
//   message, a brief on the command line and a mailbox wake are not). A
//   slash command or a shell line ("/", "!") is none. Its headline is its
//   first question, else its first sentence.
// - One answer per exchange: a prompt that comes before the answer (typed
//   during the turn, or after Esc or Ctrl+C stopped it) joins that exchange,
//   and the next final message answers both. Claude Code reports nothing for
//   a stopped turn, so no "stopped" row is made.
// - A prompt of a later session in the pane (after /clear, a restart, a
//   crash) closes an exchange an earlier one left waiting, as ended.
// - The final message is the answer, without what it asks back (the panel's
//   Your move lists that). A message that only asks back is kept as the ask
//   ("Asked you"). A turn that answered a question of his (a "?" ending a
//   sentence) adds no Finished row, unless its message is a work report with
//   Finished lines (the caller keeps those).
// - A final message when nothing waits (a wake-up after background work) is
//   no second answer: its first sentence goes on the newest exchange as an
//   update, and one that says nothing new only counts as a quiet update.
//   With no exchange yet it starts one with no prompt.
// - A turn that ends with no message, or a session that ends, closes the
//   exchange with a line saying so. A runtime that reports no prompt text
//   (Codex) has only exchanges the agent started.

import {
  catchUpAnswerMarkdown,
  catchUpHeadline,
  catchUpLeadSentence,
  catchUpPlainText,
  catchUpRoutine,
  parseCatchUpReport,
  type CatchUpAsked,
  type CatchUpAskedUpdate,
  type CatchUpPane,
} from "./catch-up";
import { studioTypedMessage } from "./studio-message";

/** At most this many exchanges per session; the oldest go first. */
export const CATCH_UP_ASKED_MAX = 20;
/** At most this many updates on one answer; the oldest go first. */
export const CATCH_UP_UPDATES_MAX = 5;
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

/** Whether a prompt the user sent is a question: a "?" that ends a sentence, outside code and addresses. */
export function catchUpIsQuestion(prompt: string): boolean {
  const text = ownText(prompt);
  if (!catchUpIsOwnPrompt(text)) return false;
  return QUESTION_MARK_RE.test(prose(text));
}

/** Whether a prompt the user sent opens an exchange: words of his, no slash command or shell line. */
export function catchUpIsOwnPrompt(prompt: string): boolean {
  const text = ownText(prompt);
  return Boolean(text) && !/^[/!]/.test(text);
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

/** A prompt the session received: a new exchange, one joining the waiting one, or nothing. */
export function applyCatchUpAsk(pane: CatchUpPane, event: CatchUpPromptEvent): CatchUpPane {
  let asked = fresh(pane.asked ?? [], event.at);
  let waiting = asked.find((entry) => entry.state === "waiting") ?? null;
  // An exchange an earlier session left waiting (it died with no end) is not this one's to join.
  if (waiting && event.sessionId && waiting.sessionId && waiting.sessionId !== event.sessionId) {
    asked = swap(asked, waiting, { ...waiting, state: "ended", doneAt: event.at });
    waiting = null;
  }
  const text = event.typed ? ownText(event.prompt) : "";
  if (waiting && text) {
    asked = swap(asked, waiting, { ...waiting, text: bounded(`${waiting.text}\n\n${text}`, QUESTION_MAX_CHARS), lastAt: event.at, prompts: waiting.prompts + 1 });
  } else if (!waiting && text && catchUpIsOwnPrompt(text)) {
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
 * What a final message says to the user: its answer (its asks left out, they
 * are Your move cards), else the ask it only asked back. `askedBack` when it
 * asks him anything.
 */
function answerOf(message: string): { answer: string; line: string; askedBack: boolean } | null {
  const answer = catchUpAnswerMarkdown(message);
  const report = parseCatchUpReport(message);
  const ask = report.md.needs[0] ?? report.md.asks[0] ?? (report.needs?.[0] || report.asks[0]);
  if (answer) return { answer: bounded(answer, ANSWER_MAX_CHARS), line: catchUpLeadSentence(answer), askedBack: Boolean(ask) };
  if (!ask) return null;
  return { answer: bounded(ask, ANSWER_MAX_CHARS), line: catchUpHeadline(ask), askedBack: true };
}

/** A wake-up that has nothing for the user: no result, or only work that started or goes on. */
function quietMessage(message: string): boolean {
  if (parseCatchUpReport(message).noResult) return true;
  const answer = catchUpAnswerMarkdown(message);
  return Boolean(answer) && catchUpRoutine(catchUpLeadSentence(answer));
}

/**
 * A final message when nothing waits for an answer: an update on the newest
 * exchange of the same session, a quiet one when it says nothing new, or the
 * first exchange, with no prompt, when there is none.
 */
function applyCatchUpWake(pane: CatchUpPane, message: string, sessionId: string | null, at: number): CatchUpPane {
  const asked = fresh(pane.asked ?? [], at);
  const newest = asked[asked.length - 1];
  const said = answerOf(message);
  if (!said) return pane;
  const sameSession = newest && !(sessionId && newest.sessionId && sessionId !== newest.sessionId);
  if (newest && sameSession && newest.state !== "waiting") {
    if (quietMessage(message)) return withAsked(pane, swap(asked, newest, { ...newest, quiet: (newest.quiet ?? 0) + 1 }));
    const update: CatchUpAskedUpdate = { at, line: said.line, ...(said.askedBack ? { asks: true as const } : {}) };
    return withAsked(pane, swap(asked, newest, { ...newest, updates: [...(newest.updates ?? []), update].slice(-CATCH_UP_UPDATES_MAX) }));
  }
  const started: CatchUpAsked = {
    key: `ask@${at}`,
    text: "",
    headline: "",
    at,
    lastAt: at,
    prompts: 0,
    state: "answered",
    answer: said.answer,
    answerLine: said.line,
    doneAt: at,
    ...(said.askedBack ? { askedBack: true as const } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
  return withAsked(pane, [...asked, started].slice(-CATCH_UP_ASKED_MAX));
}

/**
 * The turn ended with `message` (null: with none). Returns the pane and
 * whether the message answered a question of the user's (the caller then
 * adds no Finished row for it); a message when nothing waits is an update
 * on the newest exchange (applyCatchUpWake).
 */
export function applyCatchUpAnswer(
  pane: CatchUpPane,
  message: string | null,
  sessionId: string | null,
  at: number,
): { pane: CatchUpPane; answered: boolean } {
  const waiting = catchUpWaitingAsk(pane);
  // A nested session in the same pane (a `claude -p` run) answers nothing and adds nothing.
  if (waiting && sessionId && waiting.sessionId && sessionId !== waiting.sessionId) return { pane, answered: false };
  if (!waiting) return { pane: message?.trim() ? applyCatchUpWake(pane, message, sessionId, at) : pane, answered: false };
  const asked = pane.asked ?? [];
  // A plain instruction's result stays a report for the agent's read tool, as before exchanges were kept.
  const question = catchUpIsQuestion(waiting.text);
  if (!message || !message.trim()) return { pane: withAsked(pane, swap(asked, waiting, { ...waiting, state: "silent", doneAt: at })), answered: question };
  const said = answerOf(message);
  if (!said) return { pane: withAsked(pane, swap(asked, waiting, { ...waiting, state: "silent", doneAt: at })), answered: question };
  const done: CatchUpAsked = {
    ...waiting,
    state: "answered",
    answer: said.answer,
    answerLine: said.line,
    doneAt: at,
    ...(said.askedBack ? { askedBack: true as const } : {}),
  };
  return { pane: withAsked(pane, swap(asked, waiting, done)), answered: question };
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
    (entry.doneAt === undefined || time(entry.doneAt)) &&
    (entry.askedBack === undefined || entry.askedBack === true) &&
    (entry.quiet === undefined || time(entry.quiet)) &&
    (entry.updates === undefined ||
      (Array.isArray(entry.updates) &&
        entry.updates.every((update: Partial<CatchUpAskedUpdate> | null) => Boolean(update) && time(update?.at) && typeof update?.line === "string" && (update?.asks === undefined || update.asks === true))))
  );
}
