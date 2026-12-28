// An open ask as the Catch-up panel's card shows it: the ask, its options and
// the agent's pick, read without a Markdown parser. Apart from React so
// scripts/test-catch-up-thread.cjs runs it without the app.

import { catchUpAskLead, catchUpPlainText, type CatchUpQuestion } from "@shared/catch-up";

export interface CatchUpAskLines {
  /** The ask itself, one plain paragraph. */
  head: string;
  /** Its options, a plain line each, at most CATCH_UP_ASK_OPTIONS. */
  options: string[];
  /** How many options there are past those. */
  more: number;
  /** The agent's own pick or recommendation, as it wrote it. */
  pick: string | null;
}

/** How many options a card shows; the rest are in the conversation. */
export const CATCH_UP_ASK_OPTIONS = 4;

// "My pick: (a)", "Recommended: wait", "I'd go with backups-eu."
const PICK_RE = /^\(?(?:(?:my|our) )?(?:pick|choice|recommendation|recommended|suggestion|preference)\)?\s*[:\-–]|^i(?:'d| would)? (?:pick|go with|choose|recommend|suggest|prefer)\b|^(?:i )?recommend\b/i;
const ASK_ITEM_RE = /^\s*(?:[-*+•]|\d{1,2}[.)]|\(?[a-z]\))\s+/i;

/** Markdown as plain words, without parsing it. */
function plainWords(md: string): string {
  return catchUpPlainText(md)
    .replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * An ask as its card shows it, read from the ask as written (its steps
 * under it) without a Markdown parser: the ask, each option on a line of its
 * own, and the agent's pick apart, so the user can answer from the card.
 */
export function catchUpAskLines(question: Pick<CatchUpQuestion, "text" | "body">): CatchUpAskLines {
  const lines = (question.body ?? question.text).split(/\r?\n/);
  const head: string[] = [];
  const items: string[] = [];
  // What follows the list after a blank line: left out, unless it holds the pick.
  const after: string[] = [];
  let gap = false;
  for (const line of lines) {
    if (!line.trim()) {
      gap = items.length > 0;
      continue;
    }
    // A list under the ask: its options or its steps.
    const marker = head.length ? ASK_ITEM_RE.exec(line) : null;
    if (marker) items.push(line.slice(marker[0].length));
    else if (gap) after.push(line);
    else if (items.length) items[items.length - 1] += ` ${line.trim()}`;
    else head.push(line);
    if (marker) gap = false;
  }
  const sentences = (part: string[]) => plainWords(part.join("\n")).split(/(?<=[.!?])\s+/);
  let pick: string | null = null;
  const kept: string[] = [];
  for (const sentence of sentences(head)) {
    if (pick === null && PICK_RE.test(sentence)) pick = sentence;
    else kept.push(sentence);
  }
  const options: string[] = [];
  for (const item of items.map(plainWords).filter(Boolean)) {
    if (pick === null && PICK_RE.test(item)) pick = item;
    else options.push(item);
  }
  pick ??= sentences(after).find((sentence) => PICK_RE.test(sentence)) ?? null;
  // An ask stored before its no-action opening and filler were cut leads with its subject all the same.
  const said = kept.join(" ");
  return {
    head: (catchUpAskLead(said) ?? said) || catchUpPlainText(question.text),
    options: options.slice(0, CATCH_UP_ASK_OPTIONS),
    more: Math.max(0, options.length - CATCH_UP_ASK_OPTIONS),
    pick,
  };
}
