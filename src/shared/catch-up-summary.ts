// The summary Finished shows first in the Catch-up panel (DESIGN.md,
// "Catch-up panel"): one line per subject, where it stands now, with the
// reports behind it. Plain rules over the stored reports, no model call.
//
// A subject is what a report is about: the first pull request or issue it
// names (the same number in the same repository is one subject), else the
// bold phrase it opens with (within its session), else the session it came
// from. The newest report about a subject says where it stands; the older
// ones are history.
//
// Pure and shared: the renderer draws it, scripts/test-catch-up-summary.cjs
// runs it without the app.

import { catchUpPlainText, type CatchUpItem, type CatchUpPane } from "./catch-up";

/** At most this many lines; past it the last line is "and N more". */
export const CATCH_UP_SUMMARY_LINES = 5;

export type CatchUpSubjectState = "merged" | "approved" | "failed" | "waiting";

export interface CatchUpReportRef {
  pane: CatchUpPane;
  item: CatchUpItem;
}

export interface CatchUpSubject {
  key: string;
  kind: "pull" | "lead" | "session";
  /** "#372", or "owner/repo#372" when another subject has the same number; null otherwise. */
  tag: string | null;
  /** The newest report's first sentence. */
  text: string;
  state: CatchUpSubjectState | null;
  /** The newest report, then the older ones, newest first. */
  reports: CatchUpReportRef[];
  at: number;
}

export interface CatchUpSummary {
  reports: number;
  sessions: number;
  /** When Got it was last pressed, or when the oldest report came if that is earlier (or Got it never was). */
  since: number;
  /** Newest first, at most CATCH_UP_SUMMARY_LINES lines with `rest`. */
  subjects: CatchUpSubject[];
  /** What "and N more" opens: empty unless there are more subjects than lines. */
  rest: CatchUpSubject[];
}

// owner/repo#123, a GitHub pull or issue address, or a bare #123 at the
// start, after a space, an opening bracket or "PR" (not part of a path or a
// word: src/main/file#12 is no reference; nor a colour or a step: "colour to
// #112233", "step #2"; six digits or more are a colour, not a number).
const REF_RE =
  /(?<![\w.])(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d{1,7})\b|(?<![\w./-])([A-Za-z0-9][\w.-]{0,38}\/[\w.-]{1,99})#(\d{1,7})\b|(?<=^|[\s([{*]|\bPR)(?<!\b(?:colou?r|step|item|finding|point|part|phase|round|no\.?|number)\s(?:to\s|is\s|of\s)?)#(\d{1,5})\b/gi;
// "docs/guide#12" and "notes/plan.md#12" are a folder and a file, not a repository.
const NOT_REPO_RE = /^(?:docs?|src|lib|libs|tests?|scripts?|app|apps|packages?|bin|dist|build|public|assets|resources|config|examples?)\/|\.(?:md|mdx|txt|html?|tsx?|jsx|cjs|mjs|json|ya?ml|toml|py|rs|go|css|sh)$/i;
// Code is no reference: "`#123`" in a code span or a fenced block.
const CODE_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const LEAD_RE = /^\s*(?:\*\*|__)([^*_\n]{2,60}?)\s*:?\s*(?:\*\*|__)/;
// A single status word in bold says how, not what: "**Fixed** the parser"
// and "**Fixed** the login" are two subjects.
const GENERIC_LEADS = new Set(
  "fixed done note notes tests test result results update updated changed change summary status verified next why what how merged approved failed waiting blocked shipped added removed new todo warning important".split(" "),
);

interface Ref {
  repo: string | null;
  number: string;
}

// What a stored item is about, read once per item: the list is rebuilt on
// every change, and the items in it are the same objects until they go.
const subjects = new WeakMap<CatchUpItem, { ref: Ref | null; lead: string | null }>();

function about(item: CatchUpItem): { ref: Ref | null; lead: string | null } {
  let found = subjects.get(item);
  if (!found) {
    const ref = firstRef(item);
    found = { ref, lead: ref ? null : leadPhrase(item) };
    subjects.set(item, found);
  }
  return found;
}

/** The first pull request or issue an item names; its repository from any reference to the same number in it. */
function firstRef(item: CatchUpItem): Ref | null {
  const text = [item.text, ...(item.items ?? []), item.body ?? ""].join("\n").replace(CODE_RE, " ");
  let first: Ref | null = null;
  for (const match of text.matchAll(REF_RE)) {
    if (match[3] && NOT_REPO_RE.test(match[3])) continue;
    const repo = (match[1] ?? match[3] ?? null)?.toLowerCase() ?? null;
    const number = String(Number(match[2] ?? match[4] ?? match[5]));
    if (!first) first = { repo, number };
    else if (first.number === number && !first.repo && repo) first.repo = repo;
    if (first.repo) break;
  }
  return first;
}

function leadPhrase(item: CatchUpItem): string | null {
  const match = LEAD_RE.exec(item.items?.[0] ?? "");
  if (!match) return null;
  const words = match[1].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return words && !GENERIC_LEADS.has(words) ? words : null;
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

/**
 * The summary of what finished in these panes since Got it. `max` lines at
 * most: with more subjects, the last line is "and N more" and `rest` holds them.
 */
export function catchUpFinishedSummary(panes: readonly CatchUpPane[], max = CATCH_UP_SUMMARY_LINES): CatchUpSummary {
  const all: (CatchUpReportRef & { ref: Ref | null; order: number })[] = [];
  const sessions = new Set<string>();
  let gotItAt: number | null = null;
  for (const pane of panes) {
    if (pane.finished.length === 0) continue;
    sessions.add(pane.sessionId ?? `pane:${pane.paneId}`);
    if (pane.gotItAt !== null && (gotItAt === null || pane.gotItAt > gotItAt)) gotItAt = pane.gotItAt;
    for (const item of pane.finished) all.push({ pane, item, ref: about(item).ref, order: all.length });
  }
  // At the same time, the later in the pane is the newer.
  all.sort((a, b) => b.item.at - a.item.at || b.order - a.order);
  // A bare #12 belongs to the one repository that has a #12 here; with none
  // or several it stays a subject of its own.
  const repos = new Map<string, Set<string>>();
  for (const { ref } of all) if (ref?.repo) (repos.get(ref.number) ?? repos.set(ref.number, new Set()).get(ref.number)!).add(ref.repo);
  const groups = new Map<string, CatchUpSubject & { ref: Ref | null }>();
  for (const { pane, item, ref } of all) {
    let key: string;
    let kind: CatchUpSubject["kind"];
    let resolved: Ref | null = null;
    if (ref) {
      const known = repos.get(ref.number);
      const repo = ref.repo ?? (known?.size === 1 ? [...known][0] : null);
      resolved = { repo, number: ref.number };
      // A #12 no report ties to a repository is the same pull request only within its session.
      key = repo ? `pull:${repo}#${ref.number}` : `pull:?#${ref.number}@${pane.sessionId ?? `pane:${pane.paneId}`}`;
      kind = "pull";
    } else {
      const lead = about(item).lead;
      const session = pane.sessionId ?? `pane:${pane.paneId}`;
      // "**Root cause**" in two sessions is two subjects.
      key = lead ? `lead:${lead}@${session}` : `session:${session}`;
      kind = lead ? "lead" : "session";
    }
    const group = groups.get(key);
    if (group) {
      group.reports.push({ pane, item });
      continue;
    }
    // A note stored before its headline was read as plain text may still hold a table row.
    const text = catchUpFirstSentence(catchUpPlainText(item.text));
    groups.set(key, { key, kind, tag: null, text, state: catchUpSubjectState(text), reports: [{ pane, item }], at: item.at, ref: resolved });
  }
  const subjects = [...groups.values()].map(({ ref, ...subject }) => {
    if (ref) {
      const shared = (repos.get(ref.number)?.size ?? 0) > 1;
      const tag = shared && ref.repo ? `${ref.repo}#${ref.number}` : `#${ref.number}`;
      // The sentence that already names it needs no tag; a shared number only with its repository.
      const named = shared && ref.repo ? subject.text.toLowerCase().includes(tag) : new RegExp(`#${ref.number}\\b`).test(subject.text);
      if (!named) subject.tag = tag;
    }
    return subject;
  });
  const lines = Math.max(1, max);
  const cut = subjects.length > lines ? lines - 1 : subjects.length;
  return {
    reports: all.length,
    sessions: sessions.size,
    // A report that came while the list was held is older than that Got it and still counted.
    since: all.length ? Math.min(gotItAt ?? Infinity, all[all.length - 1].item.at) : (gotItAt ?? 0),
    subjects: subjects.slice(0, cut),
    rest: subjects.slice(cut),
  };
}

/**
 * A time of day ("17:12"), with the date when it is not today. Its own copy
 * of the Agents tab's: the panel loads lazily, and an import from the
 * startup bundle would grow it.
 */
export function catchUpClock(at: number, now: number): string {
  const date = new Date(at);
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  if (date.toDateString() === new Date(now).toDateString()) return clock;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${clock}`;
}

/** "7 reports from 1 session" */
export function catchUpSummaryCount(summary: Pick<CatchUpSummary, "reports" | "sessions">): string {
  const reports = `${summary.reports} report${summary.reports === 1 ? "" : "s"}`;
  return `${reports} from ${summary.sessions} session${summary.sessions === 1 ? "" : "s"}`;
}
