// A result's words for one line of the Catch-up panel (DESIGN.md, "Catch-up
// panel"): plain, without addresses, its first sentence, and the state it
// names. Plain rules, no model call. Pure and shared:
// scripts/test-catch-up-summary.cjs runs it without the app.

import { TAB_LINK_TEXT_PATTERN } from "./tab-links";
import { catchUpPlainText } from "./catch-up";

export type CatchUpSubjectState = "merged" | "approved" | "failed" | "waiting";

const ADDRESS = String.raw`(?:https?:\/\/|www\.)(?:[^\s()<>]|\([^\s()<>]*\))+`;
const MD_LINK = String.raw`\[([^\]\n]*)\]\((?:[^()\s]|\([^()\s]*\))*\)`;
const REFERENCE = String.raw`(?:[\w.-]+\/[\w.-]+)?#\d{1,7}`;
// Brackets that hold only addresses and references: "(https://...)", "([#12](...))";
// not a link's own address, after its "]". Each piece is matched once, as a
// whole (a lookahead does not backtrack), and pieces need a separator: an
// address can also take "www." or "#12", so a run like "www.www.www..." with no
// closing bracket would otherwise be tried split every way, which never ends.
const PIECE = String.raw`(?:see\s+)?(?=(?<piece>${ADDRESS}|${MD_LINK}|${REFERENCE}))\k<piece>`;
const BRACKETED_RE = new RegExp(String.raw`(?<!\])\s*\(\s*(?:${PIECE}(?:\s*[,;]\s*|\s+|(?=\))))+\)`, "gi");
const MD_LINK_RE = new RegExp(MD_LINK, "g");
const ADDRESS_RE = new RegExp(String.raw`<?${ADDRESS}>?`, "gi");
const ADDRESS_LABEL_RE = /^\s*(?:https?:\/\/|www\.|[\w-]+(?:\.[\w-]+)+(?:[/:]|\s*$))/i;

/**
 * A result's words for its line: its first sentence, plain, with addresses
 * and brackets of links left out (the conversation has them). A link's own words stay, unless they are an address.
 */
export function catchUpResultText(line: string): string {
  return catchUpFirstSentence(catchUpResultWords(line));
}

/** The same words, every sentence of them. */
export function catchUpResultWords(line: string): string {
  const text = line
    .replace(BRACKETED_RE, "")
    .replace(MD_LINK_RE, (_whole, label: string) => (ADDRESS_LABEL_RE.test(label) ? "" : label))
    .replace(ADDRESS_RE, "")
    // A bare link names nothing, and the sentence needs its object.
    .replace(new RegExp(TAB_LINK_TEXT_PATTERN.source, "g"), "another tab");
  const plain = catchUpPlainText(text).replace(/\*\*|__|`/g, "");
  // What pointed at an address that went: "see", "at", "in" before a stop.
  return (text === line ? plain : plain
    .replace(/\s+(?:see|at|via|here|in|on|from)\s*:?\s*(?=[.,;:!?)]|$)/gi, ""))
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/\s+([.,;:!?)])/g, "$1")
    .replace(/([,;:])(?=[.,;:!?])/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s,;:]+|[\s,;:]+$/g, "")
    .trim();
}

const ABBREVIATIONS = new Set(["e.g", "eg", "i.e", "ie", "vs", "etc", "approx", "cf", "incl", "ca"]);

/** The first sentence of a headline; a longer one is cut where the line ends on screen. */
export function catchUpFirstSentence(text: string): string {
  // A dot inside a version, a decimal or an address has no space after it;
  // one after "e.g." or "No. 5" ends no sentence.
  for (const match of text.matchAll(/[.!?](?=\s|$)/g)) {
    const end = match.index ?? 0;
    if (end < 3) continue;
    if (match[0] === ".") {
      const word = (/(\S+)$/.exec(text.slice(0, end))?.[1] ?? "").replace(/^[^\p{L}]+/u, "").toLowerCase();
      if (ABBREVIATIONS.has(word) || (word === "no" && /^\s+\d/.test(text.slice(end + 1)))) continue;
    }
    return text.slice(0, end + 1);
  }
  return text;
}

// Words within the three before a state that make it not (yet) so: "not yet
// merged", "to be merged", "no tests failed", "once approved", "nothing
// failed", "without failing tests".
const NOT_SO_RE = /\b(?:not|never|yet|no|none|nothing|without|zero|0|be|once|until|if|when|before|unless|cannot|can't|won't|isn't|wasn't|hasn't|haven't|aren't|didn't|doesn't)$/;
// Words after it that say it is past: "waiting is over", "blocked no longer".
const PAST_RE = /^\s+(?:(?:is|are|was)\s+)?(?:over|no longer)\b/;

function says(text: string, word: RegExp, after?: RegExp): boolean {
  for (const match of text.matchAll(word)) {
    const index = match.index ?? 0;
    // Within its own clause: "not yet merged: waiting for CI" is waiting.
    const before = (text.slice(0, index).split(/[.:;,!?()]/).pop() ?? "").trim().split(/\s+/).slice(-3);
    if (before.some((entry) => NOT_SO_RE.test(entry.replace(/[^\w']/g, "")))) continue;
    const rest = text.slice(index + match[0].length);
    if (PAST_RE.test(rest) || after?.test(rest)) continue;
    return true;
  }
  return false;
}

/** A state the sentence gives plainly, or null: a wrong word is worse than none. */
export function catchUpSubjectState(text: string): CatchUpSubjectState | null {
  const t = text.toLowerCase();
  // A question gives no state: "Is #12 merged? No, CI is red."
  if (/\?(?=\s|$)/.test(t)) return null;
  // "Merged main into the branch" brings the base in; the pull request is still open.
  if (says(t, /\bmerged\b/g, /^\s+(?:origin\/\S+|upstream\/\S+|main|master|the base(?: branch)?|the base's \S+|base|the latest \S+)\s+into\b/)) return "merged";
  if (says(t, /\bapproved\b/g)) return "approved";
  // "Tests were red and are fixed" says where it went, not where it stands.
  if (says(t, /\b(?:failed|fails|failing|broken)\b/g) && !/\b(?:fixed|green|pass(?:es|ed|ing)?)\b/.test(t)) return "failed";
  if (says(t, /\b(?:waiting|waits|blocked)\b/g)) return "waiting";
  return null;
}

/** A time of day ("17:12"), the date alone when it is not today. */
export function catchUpClock(at: number, now: number): string {
  const date = new Date(at);
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}
