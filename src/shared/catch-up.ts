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
import { KNOWN_PUBLIC_RUNTIMES, type PublicAgentRuntime } from "./agent-patterns";
import { isSafeSessionId } from "./session-search";
import type { SessionResultGroup } from "./session-results";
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
  /** A question to a named third party that older versions counted as a closing ask. */
  externalQuestion?: string;
  /** What still runs; null when the message does not say. */
  running: string[] | null;
  /**
   * The same items as Markdown, for a row opened in place: bold, code and
   * links kept, an item's own steps on indented lines under it. Index for
   * index with `finished`, `needs` and `asks`; `verified` is the proof block.
   */
  md: { finished: string[]; needs: string[]; asks: string[]; verified: string[] };
  /** A message with no blocks: what follows its first sentence, as Markdown. */
  body: string | null;
  /** A message with no blocks that says nothing came of the turn ("Nothing new since the last report"). */
  noResult?: boolean;
  /**
   * Its `Withdrawn: <ask>` and `Answered: <ask>` lines: `ask` names the open
   * ask (its words or its id), `line` is the line as one plain line.
   */
  withdrawn?: CatchUpWithdrawn[];
  /** How many of `asks`, its last ones, are questions asked in full (a closing question, a plain Questions list), not Still waiting lines. */
  asksInFull?: number;
  /** The message is on the row of the user's own question already: a Withdrawn or Answered line that closes nothing adds no result. */
  onAnswerRow?: boolean;
}

export interface CatchUpWithdrawn {
  ask: string;
  line: string;
  /** The line as written, for a line that closes nothing and stays a result. */
  md: string;
}

export interface CatchUpQuestion {
  key: string;
  text: string;
  asked: number;
  firstAt: number;
  lastAt: number;
  /** When the user pressed Got it with it on screen; null while unseen. */
  seenAt: number | null;
  /** The ask as written (its steps under it), when it says more than `text`. */
  body?: string;
  /**
   * When the user pressed this ask's own Got it: it leaves the panel and
   * stays out while it is the same ask, kept for the agent's own reading.
   */
  gotItAt?: number;
  /** When the user last pressed Explain more on it (one message sent to its agent). */
  explainAt?: number;
  /**
   * When the user wrote in the pane with it open: off the panel, and the
   * agent's next report with a result closes it unless it asks it again.
   */
  answeredAt?: number;
}

/** A report the user pressed Got it on, kept for the agent's own reading. */
export interface CatchUpAck {
  key: string;
  text: string;
  gotItAt: number;
  explainAt?: number;
  /** When the report came; older acks have none. */
  at?: number;
}

/** One note of one pane: an ask's key or a report's key. */
export interface CatchUpNoteRef {
  paneId: string;
  key: string;
}

/**
 * A finished report is one item: `text` is its headline (the first line of
 * its result, or its first sentence), `items` every result line as Markdown,
 * `proof` its Verified block, `body` the rest of a report with no blocks.
 * A running item has the text alone.
 */
export interface CatchUpItem {
  key: string;
  text: string;
  at: number;
  items?: string[];
  proof?: string[];
  body?: string;
  /** When the user last pressed Explain more on it (one message sent to its agent). */
  explainAt?: number;
  /**
   * The results (by index in `items`) a summary line's own Got it took while
   * the report's other results stay listed (src/shared/catch-up-summary.ts).
   */
  done?: number[];
}

/** The note key of one result of a report: what a summary line's own Got it takes. */
export function catchUpResultKey(key: string, index: number): string {
  return `${key}#r${index}`;
}

const RESULT_KEY_RE = /^(.*)#r(\d{1,3})$/s;

export interface CatchUpSession {
  runtime: PublicAgentRuntime;
  sessionId: string;
}

export interface CatchUpPin {
  key: string;
  kind: "decision" | "blocker" | "next" | "snippet";
  text: string;
  copy?: string;
  at: number;
}

/** Plain text only. Refuse invisible control sequences rather than changing the clipboard value. */
export function catchUpPinContent(value: Record<string, unknown>): Omit<CatchUpPin, "at" | "key"> | null {
  const { kind, text, copy } = value;
  const valid = (field: unknown, limit: number): field is string =>
    typeof field === "string" && field.length <= limit && !!field.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(field);
  if (kind !== "decision" && kind !== "blocker" && kind !== "next" && kind !== "snippet") return null;
  if (!valid(text, 400) || (copy !== undefined && !valid(copy, 2048))) return null;
  return { kind, text, ...(copy && copy !== text ? { copy } : {}) };
}

/** A new pane can resume a conversation. A reused pane, or agy's --continue, can point anywhere. */
export function catchUpSessionKey({ workspaceId, runtime, sessionId }: Pick<CatchUpPane, "workspaceId" | "runtime" | "sessionId">): string | null {
  if (!workspaceId || !isSafeSessionId(sessionId) || !runtime || !KNOWN_PUBLIC_RUNTIMES.has(runtime)) return null;
  if (runtime === "antigravity" && sessionId === "continue") return null;
  return JSON.stringify([workspaceId, runtime, sessionId]);
}

export interface CatchUpHighlight {
  at: number;
  kind: "request" | "update";
  text: string;
  /** The request's other parts, or what the message says after its opening, a whole sentence or more each. */
  points?: string[];
  checks?: string;
}

/** One task of the list an agent keeps with its own tools. */
export interface CatchUpPlanItem {
  id?: string;
  /** "" for a task whose words are not in the transcript window: counted, never named. */
  text: string;
  /** Its words while it runs ("Running the tests"), when the agent gives them. */
  active?: string;
  state: "open" | "active" | "done";
}

export interface CatchUpPlan {
  /** When the agent last touched its list. */
  at: number;
  items: CatchUpPlanItem[];
}

export interface CatchUpPane {
  paneId: string;
  workspaceId: string;
  tabId: string;
  /** The pane's tab, as the agent's name. */
  title: string;
  runtime?: PublicAgentRuntime | null;
  /** Fingerprints of recently observed transcript messages, for verified rewinds after a restart. */
  transcriptMarks?: string[];
  /** Compact extracts of the same active branch. Never treated as questions or sent to the agent. */
  highlights?: CatchUpHighlight[];
  /** References on this transcript branch, rebuilt in memory and never sent to the agent. */
  results?: SessionResultGroup[];
  /** The agent's own task list, read from its transcript, in memory only like `results`. */
  plan?: CatchUpPlan;
  /** One replaceable, session-local note, never included in the agent's read tool. */
  pin?: CatchUpPin;
  /** The session identified by the CLI or its restore pointer. */
  sessionId: string | null;
  questions: CatchUpQuestion[];
  finished: CatchUpItem[];
  running: CatchUpItem[];
  /** The user submitted in the pane since its last report. */
  answered: boolean;
  updatedAt: number;
  gotItAt: number | null;
  /** The reports Got it took off the panel, oldest first, at most CATCH_UP_ACKS_MAX. */
  acks?: CatchUpAck[];
  /**
   * When the pane's current agent session began (a new session id, or the
   * last one ended). Notes from before are an earlier session's: the panel
   * keeps them, codara_catch_up_read leaves them out.
   */
  sessionSince?: number;
  /** The user's own questions to this session and their answers, oldest first (src/shared/catch-up-asked.ts). */
  asked?: CatchUpAsked[];
  /**
   * Asks the agent withdrew, or that more than QUESTIONS_MAX open asks
   * pushed out, not the user's answer: a later "Still waiting" line that
   * names one brings it back whole, its options and count kept. Oldest
   * first, at most CATCH_UP_CLOSED_MAX; not shown.
   */
  closed?: CatchUpQuestion[];
}

export const CATCH_UP_CLOSED_MAX = 8;

/**
 * A later end-of-turn message for the same exchange (a wake-up after
 * background work): its first sentence, shown as a "+ New" line on the
 * answer, never as a second answer.
 */
export interface CatchUpAskedUpdate {
  at: number;
  line: string;
  /** The message only asked the user something. */
  asks?: true;
}

/**
 * One exchange of the session's thread: what the user typed (one or more
 * prompts before the answer) and the agent's answer, with the wake-ups that
 * came after it. Kept for the panel alone: no agent reads it, and nothing is
 * sent for it. An exchange the agent started (a brief on the command line, a
 * wake-up before anything was typed) has no prompt: `prompts` is 0.
 */
export interface CatchUpAsked {
  key: string;
  /** The prompt as typed (several when more came before the answer), Markdown; "" when the agent started it. */
  text: string;
  /** Its main ask, from the start of the message, one plain line. */
  headline: string;
  at: number;
  /** When the newest prompt joined it. */
  lastAt: number;
  /** How many prompts it holds. */
  prompts: number;
  /**
   * The answer asked the user something: its asks are Your move cards, left
   * out of `answer`. When it only asked, `answer` is that ask.
   */
  askedBack?: true;
  /** Wake-ups with something new, oldest first, at most CATCH_UP_UPDATES_MAX. */
  updates?: CatchUpAskedUpdate[];
  /** Wake-ups that said nothing new for the user. */
  quiet?: number;
  /** The agent session it was typed to, when its hooks say. */
  sessionId?: string;
  /**
   * waiting: no answer yet (the turn runs, or was stopped and the next
   * prompt joins it). answered: its final message came. ended: the session
   * ended first. silent: the turn ended with no message. stopped: read from
   * files written before 9 Dec 2026 only.
   */
  state: "waiting" | "answered" | "stopped" | "ended" | "silent";
  /** The final message without what it asks back, Markdown. */
  answer?: string;
  /** The answer's first sentence, one plain line. */
  answerLine?: string;
  /** When it was answered or closed. */
  doneAt?: number;
}

/** What the panel had on screen when Got it was pressed, per pane. */
export interface CatchUpSeen {
  paneId: string;
  questions: string[];
  finished: string[];
  /** The user's own questions that had an answer or were closed (src/shared/catch-up-asked.ts). */
  asked?: string[];
}

const ITEM_MAX_CHARS = 280;
export const FINISHED_MAX = 20;
const QUESTIONS_MAX = 20;
// A report can list any number of things as still running; the state file must stay small.
const RUNNING_MAX = 20;
export const CATCH_UP_ACKS_MAX = 20;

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

// The first clause of a sentence that says nothing is needed from the user:
// "Nothing right now", "No action needed from you", "None for now". Other
// openings with a no-word ("No rush: pick a name", "Nothing blocks the
// merge, but confirm ...") are asks.
const NO_ACTION_CLAUSE_RE =
  /^(?:nothing|none|n\/?a|not (?:right |just )?(?:now|yet)|no (?:action|actions|decisions?|questions?|asks?|input|blockers?|answers?)(?: (?:is|are))?)(?:\s+(?:is|are|needed|required|pending|open|waiting|blocking|else|more|new|yet|now|today|(?:right|just) now|for now|at the moment|so far|this (?:round|time|turn)|from you|for you|on your (?:side|end)|to (?:decide|do|answer|approve|review)))*$/i;
// What goes before an ask's subject and says only that it asks: cut, so the
// ask leads with what it is about. Nothing else of the agent's words goes.
const ASK_FILLER_RE =
  /^(?:\*\*|__)?(?:still waiting(?: on you)?|(?:(?:one|a|another|last|quick|more)\s+){1,2}(?:question|ask|thing)(?: for you)?(?: (?:when|whenever|if) you have (?:a|one) (?:minute|moment|sec(?:ond)?))?|(?:when|whenever|if) you have (?:a|one) (?:minute|moment|sec(?:ond)?)|questions?)\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*/i;
// After a no-action clause or sentence, the rest is an ask unless it only
// says what comes next or what goes on ("the board is the next thing you
// get", "I will post the board tonight") and neither asks nor names a
// blocker. A request ("but please approve #41", "I need the Stripe key",
// "Your Approve on #182 still unlocks the release"), a blocker ("the Stripe
// key is still missing", "#41 still waits on the bucket name") or a list it
// opens ("two small ones:" over its options) keeps it, and so does anything
// else: a missed decision costs more than a line too many.
const REQUEST_RE =
  /\?|^(?:(?:but|and|so|though|just),?\s+)?(?:please|could you|can you|would you|let me know|tell me|pick|choose|decide|confirm|approve|review|reply|answer|say)\b|(?:[,;:]\s*|\b(?:then|and|but|so|just|please)\s+)(?:pick|choose|decide|confirm|approve|review|reply|answer)\b|\b(?:please|(?:could|can|would|will) you|let me know|tell me|(?:i|we) (?:still )?need|needs? (?:you|your)|your (?:approve|approval|call|answer|decision|key|ok|okay|go|yes|input|review|pick|choice|reply|sign-?off))\b|:\s*(?:\(|$)/i;
const BLOCKER_RE =
  /\b(?:needs?|needed|requires?|required|waits?|waiting (?:on|for)|blocked|blocks|blocking|missing|pending|still open|except|unless|before|stuck|until you)\b/i;
const PASSIVE_REST_RE =
  /\b(?:next|will|'ll|shall|going to|tonight|tomorrow|later|soon|keeps? going|goes on|on track|as planned|in progress|still running|you(?:'ll)? get)\b/i;
// Work that waits on the user's own step is an ask wherever the verb sits:
// "I'll merge #41 once you approve it", "I'll start the replica tomorrow
// once you pick the region", "it ships on your yes". Not what the user only
// receives or may do at leisure ("when you get the board", "if you want").
const WAITS_ON_YOU_RE =
  /\b(?:once|when|whenever|after|as soon as|if|unless|until|before)\s+you(?:'ve| have)?\s+(?!(?:get|got|receive|see|saw|have|want|like|wish|prefer|care|are|were|come|return|wake)\b)\w+|\byou\s+(?:approve|confirm|pick|choose|decide|answer|reply|sign|click|press|review)\b|\b(?:on|after|with|needs?|awaits?)\s+your\s+(?:approve|approval|yes|go(?:-ahead)?|ok(?:ay)?|answer|decision|pick|choice|call|confirmation|review|sign-?off|word|click|reply)\b/i;
// A clause that only says once more that nothing is open: "no blockers",
// "nothing is blocked", "none pending".
const NOTHING_OPEN_RE = /^(?:and\s+)?(?:nothing|none|no \w+)(?:\s+(?:is|are))?(?:\s+(?:blocked|blocking|pending|needed|required|missing|open|waiting|left|else|more))*$/i;

/** Whether what follows a no-action clause or sentence is still an ask. */
function asksInRest(rest: string): boolean {
  // A stray list marker ("2.") is no words at all.
  if (!/\p{L}/u.test(rest)) return false;
  if (REQUEST_RE.test(rest) || WAITS_ON_YOU_RE.test(rest)) return true;
  // "Nothing needed from you; no blockers.": every clause says none again.
  const clauses = rest.split(/[;,.!]|\s[-–—]\s/).map((clause) => clause.trim()).filter(Boolean);
  if (clauses.every((clause) => NOTHING_OPEN_RE.test(clause) || NO_ACTION_CLAUSE_RE.test(clause))) return false;
  return BLOCKER_RE.test(rest) || !PASSIVE_REST_RE.test(rest);
}
// Where a sentence of Markdown ends: its stop, then any closing marks.
const SENTENCE_END_RE = /[.!?](?:\*\*|__|["'’”)\]])*(?=\s|$)/;

function noActionSentence(sentence: string): boolean {
  const plain = sentence.replace(/\*\*|__|`/g, "").trim();
  if (plain.includes("?")) return false;
  const clause = plain.split(/[;:,.!]|\s[-–—]\s/)[0];
  const subject = clause.trim().replace(/\s+for (?:this|the) (?:cleanup|task|change|update|fix|request|step|round|turn|session|report)$/i, "");
  if (!NO_ACTION_CLAUSE_RE.test(subject)) return false;
  // "Nothing new, but please approve #41." asks in the rest of its sentence.
  const rest = plain.slice(clause.length).replace(/^\s*(?:[;,.!]|[-–—])\s*/, "").trim();
  return !rest || !asksInRest(rest);
}

const INLINE_SEPARATOR = /^[-\u2013\u2014]\s+/;

/**
 * An ask as the user should read it, or null when it asks nothing: a no-action
 * sentence in front of it ("Nothing right now; the gallery is the next thing
 * you get.") goes, and so does filler before its subject ("Still waiting:",
 * "One question when you have a minute:"). What is left is the agent's own
 * words, a question word raised when the cut left it lower case. Works on
 * the ask as written (Markdown) and on its plain line alike.
 */
export function catchUpAskLead(raw: string): string | null {
  // Saved questions may still include the separator after the report heading.
  let rest = raw.trim().replace(INLINE_SEPARATOR, "");
  let passive = false;
  // A no-action opening is one clause up to ";" or one sentence; there can be two.
  for (let guard = 0; guard < 4 && rest; guard += 1) {
    const end = SENTENCE_END_RE.exec(rest);
    const cut = end ? (end.index ?? 0) + end[0].length : rest.length;
    if (!noActionSentence(rest.slice(0, cut))) break;
    passive = true;
    rest = rest.slice(cut).trim();
  }
  if (!rest) return null;
  const filler = ASK_FILLER_RE.exec(rest);
  if (passive && !filler && !asksInRest(cleanText(rest))) return null;
  if (filler && filler[0].length < rest.length) rest = raiseQuestion(rest.slice(filler[0].length));
  return rest;
}

const QUESTION_WORD_RE = /^(?:is|are|was|were|am|can|could|should|shall|may|might|must|do|does|did|will|would|have|has|which|what|when|where|who|whom|whose|why|how)\b/;

/** An ask whose filler was cut, as a sentence: "is the rule OK?" reads "Is the rule OK?". Other words stay as written. */
function raiseQuestion(text: string): string {
  return QUESTION_WORD_RE.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

// Work that only starts or goes on, which is no outcome: "A builder agent is
// now building the replica", "Reference gallery: an agent is collecting 30
// references", "Started a reviewer on #12", "The monitor for CI is running",
// "Watching CI on #12". A watch that found something ("The watch found #12
// red") and work ready to judge ("The gallery is ready for you") are outcomes.
const WORKER = String.raw`(?:[\w/-]+\s+){0,3}?(?:agents?|subagents?|builders?|workers?|helpers?|reviewers?|researchers?|sessions?|watch(?:es|ers?)?|monitors?|pollers?|loops?)(?:\s+#?\d{1,4})?`;
const COUNT = String.raw`(?:(?:a|an|the|one|two|three|four|five|six|\d{1,2}|another|my|our|its|their)\s+)?`;
const GOING_ON = String.raw`(?:now\s+|still\s+|already\s+|just\s+)?(?:been\s+)?(?:started|running|armed|re-?armed|set up|launched|spawned|building|drafting|collecting|gathering|sorting|preparing|writing|researching|working|checking|reviewing|testing|watching|monitoring|polling)\b`;
const ROUTINE_CLAUSE_RES = [
  // "A builder agent is now building ...", "The monitor for CI is running", "I'm collecting ..."
  new RegExp(String.raw`^${COUNT}${WORKER}(?:\s+(?:on|for|of|over|in)\s+[^,;]{1,60}?)?\s+(?:is|are|'s|'re|has|have)\s+${GOING_ON}`, "i"),
  new RegExp(String.raw`^(?:i|we)\s*(?:am|are|'m|'re)\s+${GOING_ON}`, "i"),
  // "Started a builder on ...", "Spawned two reviewers", "Re-armed the monitor"
  new RegExp(String.raw`^(?:(?:i|we)\s+)?(?:(?:have|'ve)\s+)?(?:started|spawned|launched|kicked off|dispatched|set up|armed|re-?armed|briefed|restarted)\s+${COUNT}${WORKER}\b`, "i"),
  // "Builder 2 started on ...", "Monitor running", "Two reviewers now running"
  new RegExp(String.raw`^${COUNT}${WORKER}\s+(?:now\s+|still\s+)?(?:started|running|armed|re-?armed|launched|spawned|working|watching|collecting)\b`, "i"),
  // "Watching CI on #12", "Monitoring the deploy", "Waiting for CI"
  /^(?:(?:i|we)\s*(?:am|are|'m|'re)\s+)?(?:still\s+)?(?:watching|monitoring|polling|keeping an eye on|waiting (?:for|on) (?!you\b|your\b))/i,
];
// A short label in front of a line, three words at most and no outcome of
// its own: "Reference gallery: ...", "Monitor: ..." (not "Gallery done: ...").
const LABEL_RE =
  /^(?![^:]*\b(?:is|are|was|were|done|ready|merged|finished|fixed|failed|blocked|live|shipped|passed|found)\b)(?:\*\*|__)?[\p{L}\p{N}][\p{L}\p{N}/&'-]*(?:\s+[\p{L}\p{N}/&'-]+){0,2}(?:\*\*|__)?:\s+/iu;

/**
 * Whether a result line only says work started or goes on: every clause of
 * its first sentence does. Such a line is routine and no Finished outcome.
 */
export function catchUpRoutine(text: string): boolean {
  const plain = cleanText(text);
  const end = plain.search(/[.!?](?:\s|$)/);
  const sentence = (end < 0 ? plain : plain.slice(0, end)).replace(LABEL_RE, "");
  const clauses = sentence
    .split(/;|,|\s[-–—]\s/)
    .map((clause) => clause.replace(/^[\s,]+|[\s,:]+$/g, "").replace(/^(?:and|but|so|while|then)\s+/i, ""))
    .filter(Boolean);
  // A later sentence that reports an outcome makes the line one: "Started a
  // reviewer on #41. Merged #40 once CI was green." Not one that only says
  // what comes ("I will report when it is done.").
  const later = end < 0 ? "" : plain.slice(end + 1);
  if (later.split(/(?<=[.!?])\s+/).some((entry) => OUTCOME_WORD_RE.test(entry) && !/\b(?:will|shall|going to)\b|'ll\b/i.test(entry))) return false;
  return (
    clauses.length > 0 &&
    clauses.every((clause) => noResultClause(clause) !== null || (!OUTCOME_WORD_RE.test(clause) && ROUTINE_CLAUSE_RES.some((re) => re.test(clause))))
  );
}

// A clause that names an outcome is one, whatever it opens with: "Re-armed the CI watch and merged #190".
const OUTCOME_WORD_RE =
  /\b(?:merged|shipped|fixed|found|failed|fails|passed|passes|deployed|released|landed|ready|done|finished|opened|closed|approved|blocked|blocks|broke|broken|green|red|live|caught|decided|merging|deploying|releasing|shipping|failing|failure|errors?|down|stuck|regress\w*|rolled back|rolling back|findings?|reporting|requesting|you|your)\b/i;

// A watch or monitor listed as still running: routine unless it found something.
// Whatever it says it found, in any sentence of the line, makes it a result:
// "Monitoring prod: error rate at 12% since #190", "Watching #42, which is failing".
const WATCH_FOUND = String.raw`(?![\s\S]*\b(?:found|caught|failed|failing|fails|failure|blocked|red|errors?|down|broken|broke|stuck|regress\w*|rolled back|rolling back|needs? you|alerts?|alerting)\b)`;
const WATCH_ITEM_RE = new RegExp(String.raw`^${WATCH_FOUND}(?:${COUNT}(?:[\w/-]+\s+){0,2}?(?:watch(?:es|ers?)?|monitors?|pollers?)\b|(?:watching|monitoring|polling)\b)`, "i");

/** Whether a Still running line is only a watch or monitor going on. */
export function catchUpRoutineRunning(text: string): boolean {
  // What it only watches for found nothing: "Monitoring prod for errors",
  // "I'll tell you if it fails". Only that purpose or condition goes: a fact
  // after "for" stays ("Polling the deploy for #190 which is stuck",
  // "Watching #41 for the last hour and it keeps failing").
  const said = cleanText(text)
    .replace(LABEL_RE, "")
    .replace(/\b(?:if|until|in case|whether)\b[^.;:,]*/gi, "")
    .replace(/\bfor\s+(?:(?:any|new|more|further|possible)\s+)?(?:errors?|failures?|alerts?|regress\w*|problems?|issues?|red)\b(?!\s+(?:and|which|that|it)\b)/gi, "");
  return WATCH_ITEM_RE.test(said);
}
const STILL_WAITING_RE = /^\s*(?:[-*]\s+)?(?:\*\*|__)?still waiting(?:\s+on you)?\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i;
// "Withdrawn: <ask>" or "Answered: <ask>" on a line of its own closes that
// open ask; the colon is required, so prose that opens with the word is not one.
const WITHDRAWN_RE = /^\s*(?:(?:\d{1,2}[.)]|[-*•])\s+)?(?:\*\*|__)?(withdrawn|answered)\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*\S.*)$/i;

/** A message without its Withdrawn and Answered lines, and those lines. */
function withdrawnLines(message: string): { rest: string; withdrawn: CatchUpWithdrawn[] } {
  const withdrawn: CatchUpWithdrawn[] = [];
  const kept: string[] = [];
  let fenced = false;
  for (const line of message.split(/\r?\n/)) {
    if (FENCE_RE.test(line)) fenced = !fenced;
    const match = fenced ? null : WITHDRAWN_RE.exec(line);
    const ask = match ? cleanText(match[2]) : "";
    if (!match || !ask) {
      kept.push(line);
      continue;
    }
    const label = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
    withdrawn.push({ ask, line: `${label}: ${ask}`, md: itemMarkdown(`${label}: ${match[2]}`) });
  }
  return { rest: kept.join("\n"), withdrawn };
}
// "Nothing new since the last report. Still waiting: your Approve on #12."
// on one line: what it waits for and what still runs are lines of their own.
const INLINE_PART_RE = /(?<=[.!?;])\s+(?=(?:\*\*|__)?still (?:waiting|running)(?:\s+on you)?\s*(?:\*\*|__)?\s*:)/gi;

function splitInlineParts(message: string): string {
  let fenced = false;
  return message
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*```/.test(line)) fenced = !fenced;
      return fenced ? line : line.replace(INLINE_PART_RE, "\n");
    })
    .join("\n");
}

// What says that nothing came of a turn: it reports no result, only what it
// still waits for or what still runs. "Nothing finished yet since the last
// report.", "Re-armed the watch; nothing new since the last report.", "Still
// waiting on your Approve." Only the first sentence counts, and every clause
// of it must say so: "Merged #190; no news yet on #191." and "Fixed the
// parser; nothing new broke." are results.
const NO_RESULT_START_RE =
  /^(?:still (?:nothing|no\b|waiting|running|working|watching|building|in progress|on it)|(?:i am|i'm|we are|we're) (?:still )?(?:waiting|watching)\b|waiting (?:for|on) (?:you|your)\b|nothing (?:new|yet|finished|done|happened|to report)\b)/i;
const NO_RESULT_ANY_RE =
  /\b(?:nothing new|no news|no (?:new )?(?:changes?|updates?|progress|results?)|nothing (?:has )?(?:changed|happened|finished))(?=\s*(?:$|[.,;:!)]|since\b|so far\b|yet\b|to report\b|for now\b))/i;
// A clause that only says the watch goes on: "The watch is re-armed", "Re-armed the watch".
// It may name the one thing it watches ("Re-armed the watch on #191", "for PR 191").
// Both ends anchored, and no comma or colon between: "Re-armed the watch after
// merging #190" and "Monitor: deployed #190, the rollout is running" are results.
const WATCH_RE =
  /^(?:(?:i|we) )?(?:re-?arm(?:ed)?(?:\s+(?:the |my |our )?(?:[\w-]+ )?(?:watch|watcher|monitor)s?(?:\s+(?:on|for|of)\s+(?:the\s+)?(?:(?:pull request|pr|issue|branch|run|job|release|deploy|build)\s+)?#?[\w./-]+)?)?|(?:the |my |our )?(?:watch|watcher|monitor)\b[^,:;]{0,40}\b(?:re-?armed|armed|restarted|on|running|set))$/i;

function noResultClause(clause: string): "none" | "watch" | null {
  if (NO_RESULT_START_RE.test(clause)) return "none";
  const said = NO_RESULT_ANY_RE.exec(clause);
  if (said) {
    const before = clause.slice(0, said.index).replace(/[\s,]*(?:\b(?:and|but|so)\b)?[\s,]*$/i, "");
    return !before || WATCH_RE.test(before) ? "none" : null;
  }
  return WATCH_RE.test(clause) ? "watch" : null;
}

/** Whether a result line, or a message's opening line, reports no result. */
export function catchUpNoResult(text: string): boolean {
  const plain = cleanText(text);
  const end = plain.search(/[.!?](?:\s|$)/);
  const sentence = end < 0 ? plain : plain.slice(0, end);
  let none = false;
  for (const raw of sentence.split(/;|\s[-\u2013\u2014]\s/)) {
    const clause = raw.replace(/^[\s,]+|[\s,:]+$/g, "");
    if (!clause) continue;
    const kind = noResultClause(clause);
    if (!kind) return false;
    if (kind === "none") none = true;
  }
  return none;
}

// An opening line that waits on the user ("I'm waiting for your approval on
// #182.") is an ask, as a Still waiting line is.
const WAITING_ON_YOU_RE = /^(?:(?:i am|i'm|we are|we're) (?:still )?)?waiting (?:for|on) ((?:you|your)\b.*)$/i;
const ITEM_RE = /^\s*(?:\d{1,2}[.)]|[-*•])\s+(.*)$/;
const BOLD_HEADING_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)([^*_]{1,48}?)\s*:?\s*(?:\*\*|__)\s*:?\s*(.*)$/;
const HASH_HEADING_RE = /^\s*#{1,6}\s+(.{1,48}?)\s*:?\s*$/;
const PLAIN_HEADING_RE = /^\s*([A-Za-z][A-Za-z ]{1,30}):\s*(.*)$/;

function headingWord(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
}

// A table's delimiter row ("|---|:--:|") and a thematic break are no text.
const TABLE_DELIMITER_RE = /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;
const FENCE_RE = /^\s*(?:```|~~~)/;
// What goes unseen in front of a line, and quote marks, however they mix: no mark hides behind them.
const UNSEEN_LEAD_RE = /^(?:[\s\p{Cf}\p{Default_Ignorable_Code_Point}]|>)+/u;

/** A line without what goes unseen in front of it, or its quote marks. */
function bare(raw: string): string {
  return raw.replace(UNSEEN_LEAD_RE, "").trim();
}

/**
 * Which lines are a table's: a row between pipes ("| a | b |"), and a table
 * backed by a delimiter row (its header with a "|" over it, then its rows up
 * to a blank line or a line with no "|").
 */
function tableLines(lines: readonly string[]): boolean[] {
  const out = lines.map((line) => /^\|.*(?<!\\)\|$/.test(bare(line)) && !TABLE_DELIMITER_RE.test(bare(line)));
  for (let index = 1; index < lines.length; index += 1) {
    const row = bare(lines[index]);
    if (!row.includes("|") || !TABLE_DELIMITER_RE.test(row) || !lines[index - 1].includes("|")) continue;
    out[index - 1] = true;
    for (let next = index; next < lines.length && lines[next].includes("|"); next += 1) out[next] = true;
  }
  return out;
}

/** One line of Markdown without its block marks: a quote's, a heading's, a table row's pipes. */
function plainLine(raw: string, inTable = false): { text: string; table: boolean } {
  let line = bare(raw);
  // A heading's marks, and its closing ones ("## Title ##").
  if (/^#{1,6}(?:\s|$)/.test(line)) line = line.replace(/^#{1,6}\s*/, "").replace(/\s+#+$/, "").trim();
  if (TABLE_DELIMITER_RE.test(line)) return { text: "", table: false };
  if (!inTable) return { text: line, table: false };
  const cells = line
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"))
    .filter((cell) => cell && !/^:?-+:?$/.test(cell));
  return { text: cells.join(", "), table: true };
}

/**
 * Markdown read as one plain line for a headline, a summary line or a quote:
 * no line starts with a quote mark, heading marks or a pipe, a table row
 * gives its cells joined with ", " (rows apart with "; "), and a delimiter
 * row gives nothing. Bold, code and links are left as written.
 */
export function catchUpPlainText(raw: string): string {
  let out = "";
  let table = false;
  const lines = raw.split(/\r?\n/);
  const tables = tableLines(lines);
  for (const [index, entry] of lines.entries()) {
    const line = plainLine(entry, tables[index]);
    if (!line.text) continue;
    if (out) out += table && line.table ? "; " : " ";
    out += line.text;
    table = line.table;
  }
  return out;
}

function cleanText(raw: string): string {
  const text = wholeText(raw);
  return text.length > ITEM_MAX_CHARS ? `${text.slice(0, ITEM_MAX_CHARS - 1).trimEnd()}…` : text;
}

/** A line's plain words, however long. */
function wholeText(raw: string): string {
  return catchUpPlainText(raw)
    .replace(/\*\*|__|`/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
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
    if (block) return { block, rest: bold[2].replace(INLINE_SEPARATOR, ""), strong: true, label: false };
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
    if (block) return { block, rest: plain[2].replace(INLINE_SEPARATOR, ""), strong: !plain[2].trim(), label: false };
  }
  return null;
}

/**
 * The line a message's headline comes from: its first line with text that is
 * no table row, else its first table row (a table is all there is).
 */
function headlineLine(lines: readonly string[]): number {
  let table = -1;
  const tables = tableLines(lines);
  for (let index = 0; index < lines.length; index += 1) {
    if (FENCE_RE.test(lines[index])) continue;
    const line = plainLine(lines[index], tables[index]);
    if (!line.text) continue;
    if (!line.table) return index;
    if (table < 0) table = index;
  }
  return table;
}

function firstSentence(message: string): string {
  const lines = message.split(/\r?\n/);
  const at = headlineLine(lines);
  const text = at < 0 ? "" : cleanText(plainLine(lines[at], tableLines(lines)[at]).text);
  const end = text.search(/[.!?](?:\s|$)/);
  return end > 20 ? text.slice(0, end + 1) : text;
}

// The Markdown kept for an open row is bounded like the state file is.
const ITEM_MD_MAX_CHARS = 1500;
const BODY_MAX_CHARS = 3000;

// One Finished entry keeps at most this many lines and characters of
// results and proof. A busy pane can still hold about 160 KB, so the store
// trims its oldest panes to plain lines before the file passes 3 MB.
const ENTRY_LINES_MAX = 24;
const ENTRY_MD_MAX_CHARS = 6000;

/** The first lines that fit in the budget, the last one marked when lines were left out. */
function boundedLines(lines: readonly string[], budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (out.length >= ENTRY_LINES_MAX || used + line.length > budget) {
      if (out.length) out[out.length - 1] = `${out[out.length - 1]} …`;
      break;
    }
    out.push(line);
    used += line.length;
  }
  return out;
}

function itemMarkdown(raw: string): string {
  const text = raw.trim();
  return text.length > ITEM_MD_MAX_CHARS ? `${text.slice(0, ITEM_MD_MAX_CHARS - 1).trimEnd()}…` : text;
}

/**
 * A message without blocks after its first sentence (the row's headline,
 * `firstSentence`). The cut is found on the line as written where it gives
 * that same headline, so a full stop inside a link or code is no cut.
 */
function afterFirstSentence(message: string, headline: string): string | null {
  const lines = message.split(/\r?\n/);
  const first = headlineLine(lines);
  if (first < 0) return null;
  const { text: line, table } = plainLine(lines[first], tableLines(lines)[first]);
  // A headline read from a table's cells: the table is all there is, and it is the body.
  if (table) return bounded(message.trim());
  let tail = "";
  if (cleanText(line) !== headline) {
    // The whole line again when no cut matches: shown twice, never lost.
    tail = line;
    for (const match of line.matchAll(/[.!?](?=\s|$)/g)) {
      const end = (match.index ?? 0) + 1;
      if (cleanText(line.slice(0, end)) === headline) {
        tail = line.slice(end).trim();
        break;
      }
    }
  }
  // A table above the headline stays above the rest, a blank line apart, so it ends there.
  const before = tableLines(lines).slice(0, first).some(Boolean) ? lines.slice(0, first).join("\n").trim() : "";
  const rest = [before, [tail, ...lines.slice(first + 1)].join("\n").trim()].filter(Boolean).join("\n\n");
  return bounded(rest);
}

function bounded(rest: string): string | null {
  if (!rest) return null;
  return rest.length > BODY_MAX_CHARS ? `${rest.slice(0, BODY_MAX_CHARS - 1).trimEnd()}…` : rest;
}

// Only an introduction naming another recipient owns the questions below it.
// "Questions for this release" and "Questions I'd ask you" still ask the user.
function introducesExternalQuestions(line: string): boolean {
  const lead = wholeText(line);
  if (!lead.endsWith(":") && !catchUpIsTitle(line)) return false;
  const target = /\b(?:ask|questions?\s+for)\s+([^:?!]+):?$/i.exec(lead)?.[1]?.trim();
  if (!target || /^(?:you|yourself|us|ourselves|myself|what|which|whether|how|when|who|why|the following)\b/i.test(target)) return false;
  return /^\p{Lu}/u.test(target) ||
    /^(?:(?:the|their|your|our|a|an)\s+)?(?:them|him|her|support|sales|legal|customers?|clients?|vendors?|providers?|suppliers?|partners?|maintainers?|teams?|owners?|reviewers?|recruiters?)\b/i.test(target);
}

function lastQuestion(lines: readonly string[], index = lines.length - 1): { ask?: string; externalQuestion?: string } {
  while (index >= 0 && !lines[index].trim()) index -= 1;
  const last = lines[index]?.trim();
  if (!last || !/\?\s*(?:\*\*|_)?\s*$/.test(last)) return {};
  const text = cleanText(last.replace(ITEM_RE, "$1"));
  // The question is the last sentence of the line, from its subject.
  const sentences = text.match(/[^.!?]+[.!?]+/g);
  const question = (sentences ? sentences[sentences.length - 1] : text).trim();
  const ask = catchUpAskLead(question);
  if (!ask) return {};
  // An introduction can name the recipient of the following line or list.
  // A separate closing sentence after the list belongs to the user again.
  const listed = (line: string) => ITEM_RE.test(line) || /^\s*(?:>|\+\s)/.test(line);
  const inList = listed(last);
  for (let before = index - 1; before >= 0; before -= 1) {
    const line = lines[before];
    if (!line.trim()) continue;
    if (introducesExternalQuestions(line) && !/^(?:for you|your (?:call|decision))\s*:/i.test(text)) return { externalQuestion: ask };
    if (!inList || !(listed(line) || /^\s/.test(line))) break;
  }
  return { ask };
}

/**
 * Reads the common end-of-turn report: bold headings (Changed, Verified,
 * Still running, Need from you) with numbered or bulleted items, and single
 * "Still waiting:" lines. A message with no such heading still yields its
 * first sentence as finished and a closing question as an ask. "Withdrawn:"
 * and "Answered:" lines are taken out first and read as nothing else.
 */
export function parseCatchUpReport(written: string): CatchUpReport {
  const { rest, withdrawn } = withdrawnLines(written);
  const report = parseReportBlocks(rest);
  if (!withdrawn.length) return report;
  // A message that only withdraws asks reports no result.
  return { ...report, withdrawn, ...(rest.trim() ? {} : { noResult: true }) };
}

/** The exact closing ask to retire from older transcripts when it was addressed to someone else. */
export function catchUpExternalQuestion(raw: string): string | null {
  return parseCatchUpReport(raw).externalQuestion ?? null;
}

function parseReportBlocks(written: string): CatchUpReport {
  const message = splitInlineParts(written);
  const items: Record<Block, string[]> = { needs: [], finished: [], running: [], verified: [], other: [] };
  const md: Record<Block, string[]> = { needs: [], finished: [], running: [], verified: [], other: [] };
  const seen = new Set<Block>();
  const asks: string[] = [];
  const asksMd: string[] = [];
  let block: Block | null = null;
  let open: string | null = null;
  let openIndent = 0;
  let subs: string[] = [];
  // The open item as written, and its steps with their own markers.
  let openMd = "";
  let subsMd: string[] = [];
  // The last item of Need from you said nothing is needed ("Nothing right now.").
  let noAction = false;
  const flush = () => {
    if (block && open !== null) {
      // An ask without its no-action opening and filler; one that asks nothing is none.
      const head = block === "needs" ? catchUpAskLead(open) : open;
      const headMd = block === "needs" && head !== null ? (catchUpAskLead(openMd) ?? head) : openMd;
      const text = head === null ? "" : cleanText(subs.length ? `${head} (${subs.map(cleanText).join(", ")})` : head);
      // A result line that says nothing came of the turn, or only that work
      // started or goes on, is no result; a watch going on is no running work.
      const routine = (block === "finished" && (catchUpNoResult(text) || catchUpRoutine(text))) || (block === "running" && catchUpRoutineRunning(text));
      const kept = Boolean(text) && !emptyItem(block, text) && !routine;
      if (kept) {
        items[block].push(text);
        md[block].push(itemMarkdown([headMd, ...subsMd].join("\n")));
      }
      if (block === "needs") noAction = !kept;
    }
    open = null;
    subs = [];
    openMd = "";
    subsMd = [];
  };
  const weak = new Set<Block>();
  // Whether the block has text yet, the line before was blank, and the
  // last line outside any block (a closing question after the report).
  let filled = false;
  let blank = false;
  let outside = -1;
  let fenced = false;
  const source = message.split(/\r?\n/);
  const tables = tableLines(source);
  for (const [index, line] of source.entries()) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const waiting = STILL_WAITING_RE.exec(line);
    if (waiting) {
      flush();
      const lead = catchUpAskLead(raiseQuestion(waiting[1].trim()));
      const text = lead === null ? "" : cleanText(lead);
      if (text && !emptyItem("asks", text)) {
        asks.push(text);
        asksMd.push(itemMarkdown(lead as string));
      }
      continue;
    }
    const head = heading(line);
    // "**Why:** ..." inside a list explains its item; it does not end the list.
    if (head?.label && block && block !== "other" && block !== "verified") {
      if (open !== null) {
        open = `${open} ${head.rest}`;
        openMd = `${openMd} ${line.trim()}`;
      }
      continue;
    }
    if (head) {
      flush();
      noAction = false;
      block = head.block;
      filled = Boolean(head.rest.trim());
      blank = false;
      outside = -1;
      if (head.strong) seen.add(block);
      else weak.add(block);
      if (head.rest.trim()) {
        open = head.rest;
        openMd = head.rest.trim();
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
    // Not a question after a line that said nothing is needed: that line was no ask, the question is.
    const asksOn = block === "needs" && noAction && cleanText(line).includes("?");
    if (block && blank && !item && indent === 0 && filled && !asksOn) block = null;
    blank = false;
    if (!block) {
      outside = index;
      continue;
    }
    outside = -1;
    filled = true;
    if (item && open !== null && indent > openIndent) {
      // An indented bullet under an item is part of it (its options, say).
      subs.push(item[1]);
      subsMd.push(`  ${line.trim()}`);
    } else if (item) {
      flush();
      open = item[1];
      openMd = item[1];
      openIndent = indent;
    } else {
      // A table's rows keep their own lines, so the open row draws the table,
      // and a table and the text around it are paragraphs of their own.
      const join = tables[index] ? (tables[index - 1] ? "\n" : "\n\n") : tables[index - 1] ? "\n\n" : " ";
      open = open === null ? line : `${open}${join}${line}`;
      // Under a step, a table is part of that step, indented under it.
      if (subsMd.length) subsMd[subsMd.length - 1] += join === " " ? ` ${line.trim()}` : `${join}    ${line.trim()}`;
      else openMd = openMd ? `${openMd}${join}${line.trim()}` : line.trim();
    }
  }
  flush();
  const structured = seen.has("needs") || seen.has("finished") || seen.has("running") || seen.has("verified");
  if (!structured) {
    // Plain "Questions: ..." or "Still running: ..." lines still count.
    const waitingLines = asks.length;
    if (weak.has("needs")) {
      asks.push(...items.needs);
      asksMd.push(...md.needs);
    }
    const { ask: question, ...external } = lastQuestion(source);
    if (question && !asks.some((entry) => questionKey(entry) === questionKey(question))) {
      asks.push(question);
      asksMd.push(question);
    }
    const asksInFull = asks.length - waitingLines;
    const summary = firstSentence(message);
    // A message that ends on a question or lists its questions is an ask. One
    // whose opening line says nothing came of the turn (it only says what it
    // waits for or what still runs) reports no result; its Still waiting and
    // Still running lines are kept all the same.
    const lines = message.split(/\r?\n/);
    const opening = headlineLine(lines);
    const openingText = opening >= 0 ? plainLine(lines[opening], tableLines(lines)[opening]).text : "";
    const noResult = opening >= 0 && catchUpNoResult(openingText);
    const waitingOn = noResult ? WAITING_ON_YOU_RE.exec(cleanText(openingText).replace(/([.!?])\s.*$/, "$1")) : null;
    // "Waiting for your answer." names no ask: it is no ask of its own, so the open asks stay as they were.
    if (waitingOn && !emptyItem("asks", waitingOn[1]) && (askRefs(waitingOn[1]).size > 0 || askStems(waitingOn[1]).size > 0)) {
      asks.unshift(waitingOn[1]);
      asksMd.unshift(waitingOn[1]);
    }
    const asking = Boolean(question) || (weak.has("needs") && items.needs.length > 0);
    // An opening that only says work started or goes on ("A builder agent is
    // now building the replica.") reports no result either.
    const routine = !noResult && opening >= 0 && catchUpRoutine(openingText);
    const finished = summary && !asking && !noResult && !routine ? [summary] : [];
    return {
      structured: false,
      ...external,
      ...(noResult || routine ? { noResult: true } : {}),
      finished,
      needs: null,
      asks,
      ...(asksInFull ? { asksInFull } : {}),
      running: weak.has("running") ? items.running : null,
      md: { finished: [], needs: [], asks: asksMd, verified: [] },
      body: finished.length ? afterFirstSentence(message, finished[0]) : null,
    };
  }
  const { ask: closing, ...external } = lastQuestion(source, outside);
  const closes = closing !== undefined && !asks.some((entry) => questionKey(entry) === questionKey(closing));
  if (closes) {
    asks.push(closing);
    asksMd.push(closing);
  }
  return {
    structured: true,
    ...external,
    finished: items.finished,
    needs: seen.has("needs") ? items.needs : null,
    asks,
    ...(closes ? { asksInFull: 1 } : {}),
    running: seen.has("running") ? items.running : null,
    md: { finished: md.finished, needs: md.needs, asks: asksMd, verified: md.verified },
    body: null,
  };
}

/** A message's first sentence as one plain line: the headline a row shows. */
export function catchUpHeadline(message: string): string {
  return firstSentence(message);
}

/** A line that is only a section's title ("**Changed**", "## Summary"): no sentence of its own. */
export function catchUpIsTitle(line: string): boolean {
  const head = heading(line);
  // "**It worked.**" alone on its line is a statement, "**Done.**" a heading this parser knows.
  if (head?.block === "other" && /[.!](?:\*\*|__)?\s*$/.test(line)) return false;
  return head !== null && head.strong && !head.label && !head.rest.trim();
}

const LIST_MARK_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;

/**
 * An answer's first sentence of substance: under an opening title, its first
 * list item or paragraph ("**Changed**\n- Built 2.5" gives "Built 2.5"), else
 * its headline.
 */
export function catchUpLeadSentence(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let index = 0;
  while (index < lines.length && (!lines[index].trim() || catchUpIsTitle(lines[index]))) index += 1;
  if (index === 0 || index >= lines.length) return catchUpHeadline(markdown);
  if (LIST_MARK_RE.test(lines[index])) return catchUpHeadline(lines[index].replace(LIST_MARK_RE, ""));
  let end = index;
  while (end < lines.length && lines[end].trim() && !LIST_MARK_RE.test(lines[end])) end += 1;
  return catchUpHeadline(lines.slice(index, end).join("\n"));
}

/**
 * The agent's final message as the answer to the user's question, without
 * what it asks back, which Needs you lists already: its Need from you block,
 * its Still waiting lines and its closing question. Read with the parser's
 * own rules, so what it drops is what became an ask. "" when the message
 * asked and said nothing else.
 */
export function catchUpAnswerMarkdown(written: string): string {
  const message = splitInlineParts(written);
  const report = parseCatchUpReport(message);
  const askKeys = new Set([...report.asks, ...(report.needs ?? [])].map(questionKey));
  const out: string[] = [];
  let skipping = false;
  let filled = false;
  let blank = false;
  let fenced = false;
  for (const line of message.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced || /^\s*```/.test(line)) {
      if (!skipping) out.push(line);
      continue;
    }
    if (STILL_WAITING_RE.test(line)) continue;
    const head = heading(line);
    if (head && !(head.label && skipping)) {
      // A plain "Questions:" line is an ask only in a message with no strong heading.
      skipping = head.block === "needs" && (head.strong || !report.structured);
      filled = Boolean(head.rest.trim());
      blank = false;
      if (!skipping) out.push(line);
      continue;
    }
    if (skipping) {
      if (!line.trim()) {
        blank = true;
        continue;
      }
      const indent = line.length - line.trimStart().length;
      // As the parser ends a block: after a blank line, an unindented sentence.
      // A question the parser kept in the block (after a no-action line) is skipped with it.
      // Its key as the parser makes it: the lead cut first, the line cut to length after.
      const asked = askKeys.has(questionKey(cleanText(catchUpAskLead(line) ?? "")));
      if (asked || !(blank && filled && !ITEM_RE.test(line) && indent === 0)) {
        filled = true;
        blank = false;
        continue;
      }
      skipping = false;
    }
    blank = false;
    out.push(line);
  }
  // The closing question, when it became an ask: its sentence goes, the rest of its line stays.
  let last = out.length - 1;
  while (last >= 0 && !out[last].trim()) last -= 1;
  const { ask: closing } = lastQuestion(out, last);
  if (closing && askKeys.has(questionKey(closing))) {
    const line = out[last];
    let kept = "";
    for (const match of line.matchAll(/[.!?](?=\s)/g)) {
      const end = (match.index ?? 0) + 1;
      if (questionKey(catchUpAskLead(cleanText(line.slice(end))) ?? "") === questionKey(closing)) kept = line.slice(0, end);
    }
    out[last] = kept;
  }
  return out.join("\n").trim();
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

// Words that never make two asks different; every other word may ("delete the server", "delete the server snapshots").
const SAME_ASK_FILLER = new Set([...STOP_WORDS, "now", "just"]);

function subjectWords(text: string): string {
  return questionKey(text)
    .split(" ")
    .filter((word) => !SAME_ASK_FILLER.has(word))
    .join(" ");
}

/**
 * Whether `long` is `short` and then more of the same ask: the words of
 * `short`, at least two that count, up to a mark that ends a clause
 * ("Approve #182?" and "Approve #182 (seed export): merge now?"). Not a
 * comma: what follows one may be another ask ("Approve #182, the bucket name").
 */
function opensWith(long: string, short: string): boolean {
  const words = subjectWords(short);
  if (!words.includes(" ")) return false;
  for (const match of long.matchAll(/\s[([]|[:?.!](?=\s)|\s[-\u2013\u2014]\s/g)) if (subjectWords(long.slice(0, match.index)) === words) return true;
  return false;
}

/** Two wordings of one ask. Strict: an open ask taken for another is lost, one listed twice is not. */
export function sameAsk(a: string, b: string): boolean {
  const words = subjectWords(a);
  return words ? words === subjectWords(b) || opensWith(a, b) || opensWith(b, a) : questionKey(a) === questionKey(b);
}

/** The open ask that `text` asks again: the same words first, then another wording of it. */
function findAsk(open: readonly CatchUpQuestion[], text: string): CatchUpQuestion | undefined {
  const key = questionKey(text);
  return (
    open.find((question) => question.key === key || questionKey(question.text) === key) ??
    open.find((question) => subjectWords(question.text) === subjectWords(text) && sameAsk(question.text, text)) ??
    open.find((question) => sameAsk(question.text, text))
  );
}

// Words that say how an ask is put, not what it is about: "your call on the bucket".
const ASK_WORDS = new Set([...STOP_WORDS, "call", "pick", "answer", "decision", "choice", "reply", "input", "ok", "okay", "go", "ahead", "nod", "word", "say", "yes", "no", "my", "our", "with", "about", "from", "by", "at", "as", "be"]);
// The pull request or issue an ask names: #12, a GitHub address, "PR 12", "pull request 12".
const ASK_REF_RE = /#(\d{1,7})\b|\/(?:pull|issues)\/(\d{1,7})\b|\b(?:pull request|PR|issue)\s*#?(\d{1,7})\b/gi;

function askRefs(text: string): Set<string> {
  return new Set([...text.matchAll(ASK_REF_RE)].map((match) => String(Number(match[1] ?? match[2] ?? match[3]))));
}

/** An ask's words, each by its first five letters ("approval" is "approve"). */
function askStems(text: string): Set<string> {
  return new Set(
    questionKey(text.replace(ASK_REF_RE, " "))
      .split(" ")
      .filter((word) => word.length > 1 && !ASK_WORDS.has(word) && !/^\d+$/.test(word))
      .map((word) => word.slice(0, 5)),
  );
}

/** A line's parts at its commas, semicolons and "and", outside brackets. */
function askParts(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(" || char === "[") depth += 1;
    else if ((char === ")" || char === "]") && depth > 0) depth -= 1;
    if (depth > 0) continue;
    const cut = char === "," || char === ";" ? 1 : /^ (?:and|&|plus) /i.exec(text.slice(index, index + 6))?.[0].length ?? 0;
    if (!cut) continue;
    parts.push(text.slice(start, index));
    start = index + cut;
    index = start - 1;
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.replace(/^[\s.:]+|[\s.:]+$/g, "")).filter(Boolean);
}

/** Whether an ask holds all a text names: its pull requests, its other numbers and its words. */
function holdsAll(question: CatchUpQuestion, text: string): boolean {
  const whole = `${question.text}\n${question.body ?? ""}`;
  const numbers = (from: string) => from.replace(ASK_REF_RE, " ").match(/\d+/g) ?? [];
  const refs = askRefs(whole);
  const held = new Set(numbers(whole));
  const stems = askStems(whole);
  return [...askRefs(text)].every((ref) => refs.has(ref)) && numbers(text).every((number) => held.has(number)) && [...askStems(text)].every((word) => stems.has(word));
}

/**
 * The open asks a Still waiting line repeats in fewer words: the ask it is
 * another wording of, else, part by part ("your Approve on #12", "the
 * bucket name"), the asks that name the same pull request and share a word
 * with the part, if it has any ("CI on #182" is not "Approve #182"), or for
 * a part that names none, those that hold all its words. `rest`: the parts
 * that repeat no ask.
 */
function repeatedAsks(line: string, open: readonly CatchUpQuestion[]): { asks: CatchUpQuestion[]; rest: string[] } {
  const same = findAsk(open, line);
  if (same) return { asks: [same], rest: [] };
  const found = new Set<CatchUpQuestion>();
  const rest: string[] = [];
  for (const part of askParts(line)) {
    const refs = askRefs(part);
    const words = askStems(part);
    if (refs.size === 0 && words.size === 0) continue;
    const hits = open.filter((question) => {
      if (refs.size === 0) return holdsAll(question, part);
      const whole = `${question.text}\n${question.body ?? ""}`;
      const named = askRefs(whole);
      if (![...refs].every((ref) => named.has(ref))) return false;
      const held = askStems(whole);
      return words.size === 0 || [...words].some((word) => held.has(word));
    });
    if (hits.length) for (const question of hits) found.add(question);
    else rest.push(part);
  }
  return { asks: found.size ? [...found] : [], rest: found.size ? rest : [] };
}

/** A pane with only its rows' one-line texts: the kept Markdown and the closed asks dropped. */
export function catchUpPlainPane({ closed: _closed, ...pane }: CatchUpPane): CatchUpPane {
  return {
    ...pane,
    questions: pane.questions.map(({ body: _body, ...question }) => question),
    finished: pane.finished.map(({ items: _items, proof: _proof, body: _body, ...item }) => item),
    ...(pane.asked ? { asked: pane.asked.map(({ answer: _answer, ...entry }) => ({ ...entry, text: entry.headline })) } : {}),
  };
}

export function emptyCatchUpPane(paneId: string, workspaceId: string, tabId: string, title: string, at: number): CatchUpPane {
  return { paneId, workspaceId, tabId, title, sessionId: null, questions: [], finished: [], running: [], answered: false, updatedAt: at, gotItAt: null };
}

function ask(questions: CatchUpQuestion[], text: string, at: number, md?: string): CatchUpQuestion {
  const key = questionKey(text);
  const before = findAsk(questions, text);
  // Its opening words alone ("Approve #182?"): the fuller ask stays as it was written.
  if (before && subjectWords(before.text) !== subjectWords(text) && opensWith(before.text, text)) return { ...before, asked: before.asked + 1, lastAt: at };
  // The newest wording is shown; the key stays, so what the user saw keeps matching.
  const next: CatchUpQuestion = before
    ? { ...before, text, asked: before.asked + 1, lastAt: at }
    : { key, text, asked: 1, firstAt: at, lastAt: at, seenAt: null };
  // The ask as written, kept only when it says more than its one line.
  // Also an ask longer than its one line, whose line stops at ITEM_MAX_CHARS: its last conditions are there.
  if (md && wholeText(md) !== text) next.body = md;
  else delete next.body;
  return next;
}

/**
 * An ask's short id for the agent that asked it: the same session and the
 * same ask (its key, which a rewording keeps) give the same id. FNV-1a, so
 * main and the renderer need no crypto module.
 */
export function catchUpAskId(sessionId: string | null, key: string): string {
  let hash = 0x811c9dc5;
  for (const char of `${sessionId ?? ""}\n${key}`) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0");
}

/**
 * The open asks one Withdrawn line closes: every ask whose id it has, else
 * the one ask it is another wording of, else the one ask that holds all it
 * names. Fitting two asks, or naming anything the ask does not ("Answered:
 * Bugbot's comments on #182"), it closes none.
 */
function withdrawnAsks(withdrawn: CatchUpWithdrawn, open: readonly CatchUpQuestion[], sessionId: string | null): CatchUpQuestion[] {
  const tokens = new Set(withdrawn.ask.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const byId = open.filter((question) => tokens.has(catchUpAskId(sessionId, question.key)));
  if (byId.length) return byId;
  const key = questionKey(withdrawn.ask);
  const exact = open.filter((question) => question.key === key || questionKey(question.text) === key);
  if (exact.length === 1) return exact;
  const same = open.filter((question) => sameAsk(question.text, withdrawn.ask));
  if (same.length) return same.length === 1 ? same : [];
  if (askRefs(withdrawn.ask).size === 0 && askStems(withdrawn.ask).size === 0) return [];
  const held = open.filter((question) => holdsAll(question, withdrawn.ask));
  return held.length === 1 ? held : [];
}

/** An ask asked again: off the answered list, and after the user wrote, news again. */
function askedAgain(question: CatchUpQuestion): CatchUpQuestion {
  if (question.answeredAt === undefined) return question;
  const { answeredAt: _answeredAt, gotItAt: _gotItAt, ...rest } = question;
  return { ...rest, seenAt: null };
}

/**
 * One end-of-turn report applied to its pane. A report adds its asks (its
 * list of open asks, its "Still waiting" lines and a closing question) to
 * the open ones and never closes an ask by leaving it out: an agent states
 * an ask once. An ask it repeats keeps its count and whether it was seen.
 * An ask closes when a "Withdrawn:" or "Answered:" line names it,
 * and, after the user wrote in the pane, when this report has a result and
 * does not ask it again. The report's results are one Finished item, which
 * replaces an item with the same headline. A wake-up that says nothing came
 * of the turn says nothing new about the asks or the work running either:
 * what it does not name stays as it was.
 */
export function applyCatchUpReport(pane: CatchUpPane, report: CatchUpReport, at: number): CatchUpPane {
  const before = pane.answered ? [] : pane.questions;
  const withdrawn = report.withdrawn ?? [];
  if (report.noResult && report.needs === null && report.asks.length === 0 && withdrawn.length === 0) {
    return report.running === null ? pane : { ...pane, running: runningOf(report.running, at), updatedAt: at };
  }
  // Asks closed before (withdrawn, or pushed out): one named again comes back whole.
  const earlier = pane.answered ? [] : (pane.closed ?? []);
  // Each open question matches at most one ask of this report, and two asks
  // of this report are never folded into one.
  const used = new Set<string>();
  const unused = () => [...before, ...earlier].filter((question) => !used.has(question.key));
  const take = (text: string, md: string | undefined): CatchUpQuestion | null => {
    const entry = ask(unused(), text, at, md);
    if (used.has(entry.key)) return null;
    used.add(entry.key);
    // A closed ask asked again in full is news again: unseen, with no Got it.
    if (!before.some((question) => question.key === entry.key) && earlier.some((question) => question.key === entry.key)) {
      const { gotItAt: _gotItAt, answeredAt: _answeredAt, ...fresh } = entry;
      return { ...fresh, seenAt: null };
    }
    return askedAgain(entry);
  };
  const stated: CatchUpQuestion[] = [];
  (report.needs ?? []).forEach((text, index) => {
    const entry = take(text, report.md.needs[index]);
    if (entry) stated.push(entry);
  });
  const inFull = report.asks.length - (report.asksInFull ?? 0);
  report.asks.forEach((text, index) => {
    // A question asked in full is its own ask, also when it names the pull
    // request of an open one; only another wording of an ask is that ask.
    if (index >= inFull) {
      const entry = findAsk(stated, text) ? null : take(text, report.md.asks[index]);
      if (entry) stated.push(entry);
      return;
    }
    // A "Still waiting" line repeats asks in fewer words, of this report's own
    // list, open from before or closed since: the fuller asks stay, asked
    // once more, and the line adds no row of its own (only what it names
    // besides them).
    const repeat = repeatedAsks(text, [...stated, ...unused()]);
    if (repeat.asks.length === 0) {
      const entry = take(text, report.md.asks[index]);
      if (entry) stated.push(entry);
      return;
    }
    for (const question of repeat.asks) {
      if (used.has(question.key)) continue;
      used.add(question.key);
      // The same ask in more words than the one kept, which has no steps under it: the newer wording.
      // Not when a part of the line is an ask of its own: that part would show twice.
      // Nor when the kept one says something the line does not: that would be lost.
      const fuller =
        repeat.asks.length === 1 &&
        repeat.rest.length === 0 &&
        !question.body &&
        cleanText(text).length > question.text.length &&
        holdsAll({ ...question, text }, question.text);
      stated.push(askedAgain({ ...question, ...(fuller ? { text: cleanText(text) } : {}), asked: question.asked + 1, lastAt: at }));
    }
    if (repeat.rest.length) {
      const entry = take(repeat.rest.join(", "), undefined);
      if (entry) stated.push(entry);
    }
  });
  // The open asks stay where they were, those asked again in their newer
  // state; the asks new to the pane follow.
  const byKey = new Map(stated.map((question) => [question.key, question]));
  let open = [...before.map((question) => byKey.get(question.key) ?? question), ...stated.filter((question) => !before.some((entry) => entry.key === question.key))];
  // A Withdrawn line closes the ask it names, never one this report asks; one
  // that closes none stays with the results.
  const named = open.filter((question) => !used.has(question.key));
  const gone = new Set<string>();
  const kept: CatchUpWithdrawn[] = [];
  for (const entry of withdrawn) {
    const asks = withdrawnAsks(entry, named, pane.sessionId);
    for (const question of asks) gone.add(question.key);
    if (asks.length === 0 && !report.onAnswerRow) kept.push(entry);
  }
  // The user wrote since these were asked: a report with a result that does not ask one again closes it.
  const answered = (question: CatchUpQuestion) => !report.noResult && question.answeredAt !== undefined;
  const withdrawnOpen = open.filter((question) => gone.has(question.key));
  open = open.filter((question) => !gone.has(question.key) && !answered(question));
  // At most QUESTIONS_MAX open asks: past it, the one asked longest ago is
  // closed, kept with the closed asks so a Still waiting line brings it back.
  // One off the panel already (its Got it, or the user wrote since) goes first.
  const hidden = (question: CatchUpQuestion) => question.gotItAt !== undefined || question.answeredAt !== undefined;
  const sooner = (a: CatchUpQuestion, b: CatchUpQuestion) => (hidden(a) === hidden(b) ? a.lastAt < b.lastAt : hidden(a));
  const pushedOut: CatchUpQuestion[] = [];
  while (open.length > QUESTIONS_MAX) {
    let oldest = 0;
    for (let index = 1; index < open.length; index += 1) if (sooner(open[index], open[oldest])) oldest = index;
    pushedOut.push(...open.splice(oldest, 1));
  }
  let finished = pane.finished;
  // A message without blocks has its other lines in its body, under its one headline.
  const inBody = !report.structured && report.finished.length > 0;
  const results = inBody ? report.finished : [...report.finished, ...kept.map((entry) => entry.line)];
  const headline = results[0];
  if (headline) {
    const same = questionKey(headline);
    // Each report its own key, so Got it on a row never clears a newer
    // report with the same headline that replaced it after the screen was drawn.
    const key = `${same}@${at}`;
    const lines = boundedLines(inBody ? report.md.finished : [...report.md.finished, ...kept.map((entry) => entry.md)], ENTRY_MD_MAX_CHARS);
    // One result is kept as written only when it says more than its plain line (bold, code, a link).
    const items = lines.length > 1 || (lines.length === 1 && lines[0] !== headline) ? { items: lines } : {};
    const proofLines = boundedLines(report.md.verified, ENTRY_MD_MAX_CHARS - lines.reduce((sum, line) => sum + line.length, 0));
    const proof = proofLines.length ? { proof: proofLines } : {};
    const text = inBody ? bounded([report.body ?? "", ...kept.map((entry) => entry.md)].filter(Boolean).join("\n\n")) : report.body;
    const body = text ? { body: text } : {};
    finished = [...finished.filter((item) => questionKey(item.text) !== same), { key, text: headline, at, ...items, ...proof, ...body }];
  }
  // What runs is what the latest report says runs: a wake-up saying the
  // build finished, with no Still running of its own, clears it; one saying
  // nothing new, with none, leaves it.
  const running = report.noResult && report.running === null ? pane.running : runningOf(report.running ?? [], at);
  // An ask the user wrote after is answered: it is not kept to come back.
  const openKeys = new Set(open.map((question) => question.key));
  const closedByKey = new Map<string, CatchUpQuestion>();
  for (const question of [...earlier, ...withdrawnOpen, ...pushedOut]) {
    if (openKeys.has(question.key) || question.answeredAt !== undefined) continue;
    closedByKey.delete(question.key);
    closedByKey.set(question.key, question);
  }
  const closed = [...closedByKey.values()].slice(-CATCH_UP_CLOSED_MAX);
  const { closed: _closed, ...rest } = pane;
  return {
    ...rest,
    questions: open,
    finished: finished.slice(-FINISHED_MAX),
    running,
    answered: false,
    updatedAt: at,
    ...(closed.length ? { closed } : {}),
  };
}

function runningOf(texts: readonly string[], at: number): CatchUpItem[] {
  return texts.slice(0, RUNNING_MAX).map((text) => ({ key: questionKey(text), text, at }));
}

/**
 * The user sent the session a message: every ask open now was made before
 * it, so he may have answered them. They leave the panel at once, marked;
 * the agent's next report with a result closes those it does not ask again
 * (applyCatchUpReport). The closed asks are answered too.
 */
export function applyCatchUpPrompt(pane: CatchUpPane, at: number): CatchUpPane {
  const unmarked = pane.questions.some((question) => question.answeredAt === undefined);
  if (!unmarked && !pane.closed) return pane;
  const { closed: _closed, ...rest } = pane;
  return {
    ...rest,
    questions: pane.questions.map((question) => (question.answeredAt === undefined ? { ...question, answeredAt: at } : question)),
    answered: false,
  };
}

/** The agent's session ended (or its program quit): its asks and running work go with it. */
export function applyCatchUpEnded(pane: CatchUpPane): CatchUpPane {
  if (pane.questions.length === 0 && pane.running.length === 0 && !pane.closed) return pane;
  const { closed: _closed, ...rest } = pane;
  return { ...rest, questions: [], running: [], answered: false };
}

/**
 * Got it: what was on screen is read. Finished items shown go, questions
 * shown stay as seen. Anything that arrived after the screen was drawn is
 * left as it was.
 */
/** Whether a Got it marks one of the agent's notes: an ask not seen yet, or a report it takes. */
export function catchUpGotItTakesNotes(pane: CatchUpPane, seen: CatchUpSeen): boolean {
  const questions = new Set(seen.questions);
  const finished = new Set(seen.finished);
  return pane.questions.some((question) => question.seenAt === null && questions.has(question.key)) || pane.finished.some((item) => finished.has(item.key));
}

export function applyCatchUpGotIt(pane: CatchUpPane, seen: CatchUpSeen, at: number): CatchUpPane {
  const questions = new Set(seen.questions);
  const finished = new Set(seen.finished);
  const asked = new Set(seen.asked ?? []);
  // A question still waiting for its answer stays.
  const keptAsked = pane.asked ? { asked: pane.asked.filter((entry) => entry.state === "waiting" || !asked.has(entry.key)) } : {};
  // Only the user's own questions: the agent's notes, and its record, are untouched.
  if (seen.questions.length === 0 && seen.finished.length === 0) return { ...pane, ...keptAsked };
  return {
    ...pane,
    ...keptAsked,
    questions: pane.questions.map((question) =>
      questions.has(question.key) && question.seenAt === null ? { ...question, seenAt: at } : question,
    ),
    finished: pane.finished.filter((item) => !finished.has(item.key)),
    acks: withAcks(pane, pane.finished.filter((item) => finished.has(item.key)), at),
    gotItAt: at,
  };
}

function withAcks(pane: CatchUpPane, gone: readonly CatchUpItem[], at: number): CatchUpAck[] | undefined {
  if (gone.length === 0) return pane.acks;
  const acks = gone.map((item): CatchUpAck => ({ key: item.key, text: item.text, gotItAt: at, at: item.at, ...(item.explainAt ? { explainAt: item.explainAt } : {}) }));
  return [...(pane.acks ?? []), ...acks].slice(-CATCH_UP_ACKS_MAX);
}

/**
 * One note's own Got it (or a summary line's, its results together): an ask
 * leaves the panel and is kept as read, a report goes, and a result
 * (catchUpResultKey) is marked done while its report's other results stay.
 * It only changes what the panel keeps; nothing is sent to the agent.
 */
export function applyCatchUpNoteGotIt(pane: CatchUpPane, keys: readonly string[], at: number): CatchUpPane {
  const wanted = new Set(keys);
  let asks = false;
  const questions = pane.questions.map((question) => {
    if (!wanted.has(question.key) || question.gotItAt !== undefined) return question;
    asks = true;
    return { ...question, gotItAt: at, seenAt: question.seenAt ?? at };
  });
  const gone = pane.finished.filter((item) => wanted.has(item.key));
  // Some results of a report: the report stays, those results marked done.
  const results = new Map<string, number[]>();
  for (const key of keys) {
    const match = RESULT_KEY_RE.exec(key);
    if (match && !wanted.has(match[1])) results.set(match[1], [...(results.get(match[1]) ?? []), Number(match[2])]);
  }
  let partly = false;
  const finished = pane.finished.flatMap((item) => {
    if (wanted.has(item.key)) return [];
    const taken = [...new Set(results.get(item.key))].filter((index) => !item.done?.includes(index));
    if (!taken.length) return [item];
    partly = true;
    return [{ ...item, done: [...(item.done ?? []), ...taken].sort((a, b) => a - b) }];
  });
  // The user's own question goes, answered or not, and no agent hears of it.
  const asked = pane.asked?.filter((entry) => !wanted.has(entry.key));
  const askedGone = asked !== undefined && asked.length !== pane.asked?.length;
  if (!asks && gone.length === 0 && !askedGone && !partly) return pane;
  return {
    ...pane,
    questions,
    finished,
    acks: withAcks(pane, gone, at),
    ...(askedGone ? { asked } : {}),
  };
}

/**
 * The note `key` of the pane after its Explain more was sent at `at`: the
 * same pane when it holds no such note on the panel.
 */
export function applyCatchUpExplain(pane: CatchUpPane, key: string, at: number): CatchUpPane {
  const question = pane.questions.find((entry) => entry.key === key && entry.gotItAt === undefined);
  if (question) return { ...pane, questions: pane.questions.map((entry) => (entry === question ? { ...entry, explainAt: at } : entry)) };
  const item = pane.finished.find((entry) => entry.key === key);
  if (item) return { ...pane, finished: pane.finished.map((entry) => (entry === item ? { ...entry, explainAt: at } : entry)) };
  return pane;
}

/** Whether a note shows "asked to explain": asked since its session's last report. */
export function catchUpExplainPending(pane: Pick<CatchUpPane, "updatedAt">, note: { explainAt?: number }): boolean {
  return note.explainAt !== undefined && note.explainAt > pane.updatedAt;
}

/**
 * The asks the panel lists: not those the user pressed their own Got it on
 * or wrote in the pane after, nor one stored before the parser knew a
 * no-action line ("Nothing right now; ...") asks nothing. The stored pane
 * keeps it as it was.
 */
export function catchUpListedQuestions(pane: CatchUpPane): CatchUpQuestion[] {
  return pane.questions.filter((question) => question.gotItAt === undefined && question.answeredAt === undefined && catchUpAskLead(question.text) !== null);
}

/** The pane as the panel lists it. */
export function catchUpListedPane(pane: CatchUpPane): CatchUpPane {
  const listed = catchUpListedQuestions(pane);
  return listed.length !== pane.questions.length ? { ...pane, questions: listed } : pane;
}

/** Open questions of these panes the user has not marked as read. */
export function unseenQuestionCount(panes: readonly CatchUpPane[]): number {
  let count = 0;
  for (const pane of panes) for (const question of catchUpListedQuestions(pane)) if (question.seenAt === null) count += 1;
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
    const asked = new Set(before?.asked?.map((entry) => `${entry.key}\u0000${entry.state}\u0000${entry.prompts}`));
    for (const question of pane.questions) if (!questions.has(`${question.key}\u0000${question.asked}`)) count += 1;
    for (const item of pane.finished) if (!finished.has(`${item.key}\u0000${item.at}`)) count += 1;
    for (const entry of pane.asked ?? []) if (!asked.has(`${entry.key}\u0000${entry.state}\u0000${entry.prompts}`)) count += 1;
  }
  return count;
}

/** Whether a pane has anything for the panel. */
export function catchUpPaneHasItems(pane: CatchUpPane): boolean {
  return catchUpListedQuestions(pane).length > 0 || pane.finished.length > 0 || pane.running.some((item) => !catchUpRoutineRunning(item.text)) || (pane.asked?.length ?? 0) > 0;
}

// ── While a turn runs ─────────────────────────────────────────────────────
// What an agent is doing or waiting on right now, from what Studio already
// holds (the step its newest tool call says, its own rail note, its state
// and timer, a prompt it raised mid-turn), never from its screen and never
// from a model.

/** How often one agent's live line may change on screen. */
export const CATCH_UP_LIVE_MIN_MS = 60_000;

export interface CatchUpLive {
  key: string;
  kind: "running" | "asking";
  name: string;
  text: string;
  /** The headline is the agent's step: plain text, never read as Markdown. */
  step?: true;
  /** The agent's note under a running line whose headline is its step. */
  note?: string;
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
    // A prompt it raised and the user has not looked at keeps the rail's line
    // on needs you; the panel shows what the agent does now.
    const state = line.ownState ?? line.state;
    if ((state !== "working" && state !== "needs-you") || !line.target) continue;
    if (state === "needs-you" && line.fromOpenQuestion) continue;
    if (state === "working") {
      const note = catchUpRunningNote(line);
      wanted.push({
        key: line.key,
        kind: "running",
        name: line.name,
        text: catchUpRunningText(line),
        ...(line.step ? { step: true as const } : {}),
        ...(note ? { note } : {}),
        since: line.since,
        target: line.target,
      });
    } else {
      wanted.push({ key: line.key, kind: "asking", name: line.name, text: line.text || "Waiting for you in its pane", since: line.since, target: line.target });
    }
  }
  return wanted;
}

type RunningLine = Pick<AgentLine, "text" | "fromNote" | "task" | "tabTitle" | "target" | "step">;

/**
 * What a working agent is doing: the step its newest tool call says, else
 * its note, else its newest message of its own, else "Working". Never the
 * user's prompt, which says what he asked, not what the agent does, and
 * never its tab's title, which the row's meta line already shows. A terminal
 * agent's message is its last finished turn's, so it is not what it does now.
 */
export function catchUpRunningText(line: RunningLine): string {
  if (line.step) return line.step;
  if (line.fromNote && line.text) return line.text;
  // A task that is not the tab's title is the user's last prompt.
  const prompt = line.task && line.task !== line.tabTitle ? questionKey(line.task) : null;
  const own = line.fromNote || line.target?.type === "terminal" ? null : line.text;
  if (own && own.trim() && questionKey(own) !== prompt) return own;
  return "Working";
}

/** The agent's note, when the headline is its step: the row's quiet second line. */
export function catchUpRunningNote(line: RunningLine): string | null {
  if (!line.step || !line.fromNote || !line.text || line.text === line.step) return null;
  return line.text;
}

export { agentStepLine, agentStepText } from "./agent-step";

function sameLive(a: CatchUpLive | null, b: CatchUpLive | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.text === b.text && (a.note ?? null) === (b.note ?? null) && a.name === b.name;
}

/**
 * The live lines to show, each agent's changing at most once a minute: an
 * agent's first line shows at once, a later change (new text, a new kind,
 * or the line going) waits until a minute after the last one, except that a
 * step goes at once with its turn or its working stretch, and a prompt in
 * the pane shows and goes at once. `wakeAt` is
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
    } else if (before.entry?.step && (want === null || want.since !== before.entry.since || !want.step)) {
      // A step says what the agent is doing in this stretch of work: once
      // its turn is over, its step cleared or a new stretch began, it is not
      // held for the minute. What comes after it waits for the minute again.
      out[key] = { entry: want, at: now };
    } else if (before.entry?.kind === "asking" || want?.kind === "asking") {
      // A prompt in the pane says the user must act. Once the agent took its
      // answer, went back to work, ended its turn or its pane closed, a card
      // held for the minute would ask for what nothing waits on; a prompt
      // raised within the minute would wait unseen, with no card or count.
      out[key] = { entry: want, at: now };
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
    // Answered in the pane, or each ask taken off the panel: it no longer waits on the user.
    const questions = catchUpListedQuestions(pane);
    if (questions.length === 0 || pane.answered) continue;
    const newest = [...questions].sort((a, b) => Number(a.seenAt !== null) - Number(b.seenAt !== null) || b.lastAt - a.lastAt);
    out[pane.paneId] = catchUpAskLead(newest[0].text) ?? newest[0].text;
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
  // An ask the user wrote after is no longer open for him.
  const open = after.questions.filter((question) => question.answeredAt === undefined);
  return {
    version: CATCH_UP_RECORD_VERSION,
    sessionId: after.sessionId as string,
    paneId: after.paneId,
    workspaceId: after.workspaceId,
    gotItAt: at,
    seen: open
      .filter((question) => question.seenAt !== null)
      .map((question) => ({ text: question.text, asked: question.asked, seenAt: question.seenAt as number })),
    unseen: open.filter((question) => question.seenAt === null).map((question) => ({ text: question.text, asked: question.asked })),
    // A report's every result line, as the record listed them before a report was one item.
    finished: before.finished
      .filter((item) => !kept.has(item.key))
      .flatMap((item) => (item.items?.length ? item.items.map(cleanText) : [item.text])),
  };
}
