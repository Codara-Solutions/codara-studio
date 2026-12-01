// What an agent hears about the Catch-up panel's notes (DESIGN.md, "Catch-up
// panel"). Got it tells it nothing. Explain more types one line into its
// pane, built here from the note's kind, time and headline.
// codara_catch_up_read returns the view built here, of the caller's own pane
// only, when the agent asks for it: nothing is pushed. Pure, so
// scripts/test-catch-up-explain.cjs runs it without the app.

import { catchUpListedQuestions, catchUpPlainText, type CatchUpPane } from "./catch-up";

export const CATCH_UP_EXPLAIN_PREFIX = "Explain more, simply, ";
/** The whole line typed into the agent's pane, prefix included, in characters. */
export const CATCH_UP_EXPLAIN_MAX = 260;
/** The note's own words in that line, ellipsis included. */
export const CATCH_UP_EXPLAIN_QUOTE_MAX = 200;
/** A second press on the same note within this sends nothing. */
export const CATCH_UP_EXPLAIN_REPEAT_MS = 60_000;

/** At most this many notes, and this many bytes of JSON, in codara_catch_up_read's answer. */
export const CATCH_UP_READ_MAX_NOTES = 30;
export const CATCH_UP_READ_MAX_BYTES = 2_000;
const READ_TEXT_MAX = 160;

// Line breaks become spaces; then every control, format (zero-width, bidi
// marks, overrides and isolates, tags) and other invisible character goes, so
// the line typed is the line the user saw and cannot reorder or hide text.
const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
const UNSEEN = /[\p{Cc}\p{Cf}]|\p{Default_Ignorable_Code_Point}/gu;

function plain(text: string): string {
  // A table row, a quote mark or heading marks never open the line typed.
  return catchUpPlainText(text).replace(BREAKS, " ").replace(UNSEEN, "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/**
 * Cut at the last word that fits, with an ellipsis. A long word (an address)
 * that would leave less than half is cut where it must, so the quote still
 * names the note.
 */
function cutAtWord(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max - 1).join("");
  const space = chars[max - 1] === " " ? head.length : head.lastIndexOf(" ");
  const kept = space >= head.length / 2 ? head.slice(0, space) : head;
  return `${kept.replace(/[\s,;:]+$/u, "")}…`;
}

function localClock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The note Explain more asks about: an ask's last time asked, a report's time. */
export interface CatchUpExplainNote {
  kind: CatchUpReadNote["kind"];
  text: string;
  at: number;
}

/**
 * The one line Explain more sends. It names the note's kind and local time,
 * so the agent finds it in its own messages, and quotes its headline, not
 * only its first sentence: "Nothing now." alone names no note.
 */
export function catchUpExplainText(note: CatchUpExplainNote): string {
  const when = Number.isFinite(note.at) ? ` from ${localClock(note.at)}` : "";
  const lead = `${CATCH_UP_EXPLAIN_PREFIX}your ${note.kind}${when}`;
  const text = plain(note.text);
  if (!text) return `${lead}.`;
  const room = Math.min(CATCH_UP_EXPLAIN_QUOTE_MAX, CATCH_UP_EXPLAIN_MAX - lead.length - ': ""'.length);
  return `${lead}: "${cutAtWord(text, room)}"`;
}

/** What the pane's agent watcher knows, for whether Explain more may type into it. */
export interface CatchUpExplainEvidence {
  excluded: boolean;
  disposing: boolean;
  runtime: string | null;
  state: string;
  screenDialog?: boolean;
  lastUserInputAt: number;
  lastSubmitAt: number;
}

/**
 * Why Explain more may not type into this pane now, or null. Typed like the
 * user's own message, Claude Code and Codex queue it behind a running turn;
 * into a question the agent shows on screen it would be an answer, and with
 * a draft Codex would send the two together (Claude's draft is stashed, once
 * the user has paused `quietMs`).
 */
export function catchUpExplainRefusal(evidence: CatchUpExplainEvidence | null, running: boolean, now: number, quietMs: number): string | null {
  if (!evidence || evidence.excluded || evidence.disposing) return "No agent runs in that pane.";
  if (!running) return "That session is asleep; open its tab first.";
  const runtime = evidence.runtime;
  if (runtime !== "claude" && runtime !== "codex") return "Explain more reaches Claude Code and Codex sessions.";
  if (evidence.state === "blocked" || evidence.screenDialog) return "It is waiting on a question in its tab.";
  // Codex tells of a line queued mid-turn only when that turn ends, as a
  // prompt with no text: past the window it would pass for the user's own
  // answer and clear the asks. The session message path refuses it too.
  if (runtime === "codex" && evidence.state === "working") return "Codex is working; try again when it stops.";
  const draft = evidence.lastUserInputAt > evidence.lastSubmitAt;
  if (draft && (runtime !== "claude" || now - evidence.lastUserInputAt < quietMs)) return "Something is being typed in its tab; send or clear it first.";
  return null;
}

/**
 * Why Explain more's line did not go out, asked after the attempt. `unsure`:
 * Studio could not clear the message it left for the session, so it neither
 * knows it was read nor typed it as well.
 */
export function catchUpExplainUndelivered(refusal: string | null, unsure: boolean): string {
  return refusal ?? (unsure ? "Studio could not deliver it right now; try again in a moment." : "Its agent is not running.");
}

export interface CatchUpReadNote {
  kind: "ask" | "report";
  text: string;
  /** "showing": on the user's panel; "got it": the user pressed Got it on it. */
  state: "showing" | "got it";
  at: string;
  gotItAt?: string;
  explainMoreAskedAt?: string;
}

export interface CatchUpRead {
  /** The asks of the caller's that are still open on the panel. */
  openAsks: string[];
  /** Its notes, newest first, with what the user did with each. */
  notes: CatchUpReadNote[];
  /** How many older notes were left out to stay short. */
  omitted?: number;
}

const iso = (at: number) => new Date(at).toISOString();

function note(kind: CatchUpReadNote["kind"], text: string, at: number, gotItAt?: number | null, explainAt?: number): CatchUpReadNote {
  return {
    kind,
    text: cut(plain(text), READ_TEXT_MAX),
    state: gotItAt ? "got it" : "showing",
    at: iso(at),
    ...(gotItAt ? { gotItAt: iso(gotItAt) } : {}),
    ...(explainAt ? { explainMoreAskedAt: iso(explainAt) } : {}),
  };
}

/**
 * codara_catch_up_read's answer for the agent in `paneId`: that pane's notes
 * and nothing of any other pane. An ask the user pressed Got it on, a report
 * on the panel, a report Got it took; open asks apart. Newest first, cut to
 * CATCH_UP_READ_MAX_NOTES notes and CATCH_UP_READ_MAX_BYTES of JSON.
 */
export function catchUpReadView(panes: readonly CatchUpPane[], paneId: string): CatchUpRead {
  const pane = panes.find((entry) => entry.paneId === paneId);
  if (!pane) return { openAsks: [], notes: [] };
  // An earlier agent session's notes (before /clear, or another agent run in
  // the same pane) are not the caller's. An ack from before `at` was kept
  // has only its Got it time, which is never earlier than its report.
  const since = pane.sessionSince ?? -Infinity;
  const open = catchUpListedQuestions(pane).filter((question) => question.lastAt >= since);
  const dated: Array<{ at: number; note: CatchUpReadNote }> = [
    ...pane.questions
      .filter((question) => question.gotItAt !== undefined && question.lastAt >= since)
      .map((question) => ({ at: question.lastAt, note: note("ask", question.text, question.lastAt, question.gotItAt, question.explainAt) })),
    ...pane.finished.filter((item) => item.at >= since).map((item) => ({ at: item.at, note: note("report", item.text, item.at, null, item.explainAt) })),
    ...(pane.acks ?? [])
      .filter((ack) => (ack.at ?? ack.gotItAt) >= since)
      .map((ack) => ({ at: ack.gotItAt, note: note("report", ack.text, ack.gotItAt, ack.gotItAt, ack.explainAt) })),
  ];
  // Explain more asked on an open ask is said with it.
  const asks = open.map((question) => cut(plain(question.text), READ_TEXT_MAX) + (question.explainAt ? ` (explain more asked at ${iso(question.explainAt)})` : ""));
  const notes = dated.sort((a, b) => b.at - a.at).map((entry) => entry.note);
  const view: CatchUpRead = { openAsks: asks.slice(0, CATCH_UP_READ_MAX_NOTES), notes: notes.slice(0, Math.max(0, CATCH_UP_READ_MAX_NOTES - asks.length)) };
  // Room kept for `"omitted":NNN`.
  const over = () => new TextEncoder().encode(JSON.stringify(view)).length > CATCH_UP_READ_MAX_BYTES - 16;
  while (over() && view.notes.length > 0) view.notes.pop();
  while (over() && view.openAsks.length > 1) view.openAsks.pop();
  const omitted = asks.length + notes.length - view.openAsks.length - view.notes.length;
  if (omitted > 0) view.omitted = omitted;
  return view;
}
