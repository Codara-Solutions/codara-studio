// The summary Finished shows first in the Catch-up panel (DESIGN.md,
// "Catch-up panel"): what was done since Got it, one line per subject, where
// it stands now, with the results behind it. Plain rules over the stored
// reports, no model call.
//
// The unit is a result, not a message: each line of a report's result block
// is one result, and a report with no blocks is one. A result that says
// nothing came of the turn ("Nothing new since the last report") is none.
// A result's subject is the pull request or issue it names itself (the same
// number in the same repository is one subject), else the bold phrase it
// opens with (within its session), else the session it came from; what a
// message asks or says still runs never sets one. The newest result about a
// subject says where it stands, in its own words; the older ones are history.
//
// Pure and shared: the renderer draws it, scripts/test-catch-up-summary.cjs
// runs it without the app.

import { catchUpNoResult, catchUpPlainText, catchUpRoutine, catchUpResultKey, type CatchUpItem, type CatchUpNoteRef, type CatchUpPane } from "./catch-up";

/** At most this many lines; past it the last line is "and N more". */
export const CATCH_UP_SUMMARY_LINES = 5;

export type CatchUpSubjectState = "merged" | "approved" | "failed" | "waiting";

export interface CatchUpReportRef {
  pane: CatchUpPane;
  item: CatchUpItem;
}

/** One thing a report says was done. */
export interface CatchUpResultRef extends CatchUpReportRef {
  /** Its place among the report's result lines (0 for a report kept as one line). */
  index: number;
  /** What was done, in its own words: its first sentence, one plain line, no addresses. */
  text: string;
  /** How many results of its report are listed, so a Got it on all of them takes the report. */
  of: number;
}

export interface CatchUpSubject {
  key: string;
  kind: "pull" | "lead" | "session";
  /** "#372", or "owner/repo#372" when another subject has the same number; null otherwise. */
  tag: string | null;
  /** The newest result's words. */
  text: string;
  state: CatchUpSubjectState | null;
  /** The results about it, the newest first: the first gives the line, the rest are its history. */
  results: CatchUpResultRef[];
  /** The reports those results come from, the newest first. */
  reports: CatchUpReportRef[];
  at: number;
}

export interface CatchUpSummary {
  /** How many results are listed: the lines' updates together. */
  results: number;
  /** How many reports they come from. */
  reports: number;
  sessions: number;
  /** When Got it was last pressed, or when the oldest result came if that is earlier (or Got it never was). */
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
// What a report with no blocks says it waits for or still runs, after its
// result: from "Still waiting:" or "Still running:" to the end of that line.
// A note stored before such words were read as their own lines still holds them.
const NOT_RESULT_RE = /(?:^|(?<=[.!?;])\s+)(?:\*\*|__)?(?:still (?:waiting|running)|need from you|needs you)\b[^\n]*/gim;
// An item of a result line's own list, under its first line.
const SUB_ITEM_RE = /^\s+(?:[-*+•]|\d{1,2}[.)])\s/;

interface Ref {
  repo: string | null;
  number: string;
}

interface ResultSource {
  index: number;
  /** The result as written: a report line's Markdown, or a report's one line with the rest of its message. */
  source: string;
  /** The result's opening line, as written. */
  line: string;
  /** A report line can open on a bold lead; a report kept as plain text has none. */
  markdown: boolean;
}

// What a stored report holds, read once per report: the list is rebuilt on
// every change, and the reports in it are the same objects until they go.
const read = new WeakMap<CatchUpItem, Array<ResultSource & { ref: Ref | null; lead: string | null }>>();

/** A report's results that are still listed: none for a report that says nothing came of the turn. */
function resultsOf(item: CatchUpItem): Array<ResultSource & { ref: Ref | null; lead: string | null }> {
  let found = read.get(item);
  if (!found) {
    const sources: ResultSource[] = item.items?.length
      ? item.items.map((md, index) => ({ index, source: md, line: md.split("\n").filter((line, at) => at === 0 || !SUB_ITEM_RE.test(line)).join("\n"), markdown: true }))
      : [{ index: 0, source: [item.text, (item.body ?? "").replace(NOT_RESULT_RE, " ")].join("\n"), line: item.text, markdown: false }];
    found = sources
      // Stored before work starting or going on was read as no result: read so here.
      .filter((entry) => !catchUpNoResult(entry.line) && !catchUpRoutine(entry.line))
      .map((entry) => {
        const ref = firstRef(entry.source);
        return { ...entry, ref, lead: ref || !entry.markdown ? null : leadPhrase(entry.line) };
      });
    read.set(item, found);
  }
  const done = item.done;
  return done?.length ? found.filter((entry) => !done.includes(entry.index)) : found;
}

/** The first pull request or issue a result names; its repository from any reference to the same number in it. */
function firstRef(source: string): Ref | null {
  const text = source.replace(CODE_RE, " ");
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

function leadPhrase(line: string): string | null {
  const match = LEAD_RE.exec(line);
  if (!match) return null;
  const words = match[1].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return words && !GENERIC_LEADS.has(words) ? words : null;
}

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
 * and brackets of links left out (the line's tag shows the number, and the
 * opened row the links). A link's own words stay, unless they are an address.
 */
export function catchUpResultText(line: string): string {
  return catchUpFirstSentence(catchUpResultWords(line));
}

/** The same words, every sentence of them. */
export function catchUpResultWords(line: string): string {
  const text = line
    .replace(BRACKETED_RE, "")
    .replace(MD_LINK_RE, (_whole, label: string) => (ADDRESS_LABEL_RE.test(label) ? "" : label))
    .replace(ADDRESS_RE, "");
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

/**
 * The summary of what was done in these panes since Got it. `max` lines at
 * most: with more subjects, the last line is "and N more" and `rest` holds them.
 */
export function catchUpFinishedSummary(panes: readonly CatchUpPane[], max = CATCH_UP_SUMMARY_LINES): CatchUpSummary {
  type Entry = { pane: CatchUpPane; item: CatchUpItem; source: ResultSource; ref: Ref | null; lead: string | null; of: number; order: number };
  const all: Entry[] = [];
  const sessions = new Set<string>();
  const reports = new Set<CatchUpItem>();
  let gotItAt: number | null = null;
  for (const pane of panes) {
    if (pane.gotItAt !== null && (gotItAt === null || pane.gotItAt > gotItAt)) gotItAt = pane.gotItAt;
    for (const item of pane.finished) {
      const results = resultsOf(item);
      if (results.length === 0) continue;
      sessions.add(pane.sessionId ?? `pane:${pane.paneId}`);
      reports.add(item);
      // A report's first line is its headline: of one report's results, the earlier line goes first.
      for (const { ref, lead, ...source } of results) all.push({ pane, item, source, ref, lead, of: results.length, order: reports.size * 1000 - source.index });
    }
  }
  // At the same time, the later in the pane is the newer.
  all.sort((a, b) => b.item.at - a.item.at || b.order - a.order);
  // A bare #12 belongs to the one repository that has a #12 here; with none
  // or several it stays a subject of its own.
  const repos = new Map<string, Set<string>>();
  for (const { ref } of all) if (ref?.repo) (repos.get(ref.number) ?? repos.set(ref.number, new Set()).get(ref.number)!).add(ref.repo);
  const groups = new Map<string, CatchUpSubject & { ref: Ref | null }>();
  for (const { pane, item, source, ref, lead, of } of all) {
    let key: string;
    let kind: CatchUpSubject["kind"];
    let resolved: Ref | null = null;
    const session = pane.sessionId ?? `pane:${pane.paneId}`;
    if (ref) {
      const known = repos.get(ref.number);
      const repo = ref.repo ?? (known?.size === 1 ? [...known][0] : null);
      resolved = { repo, number: ref.number };
      // A #12 no report ties to a repository is the same pull request only within its session.
      key = repo ? `pull:${repo}#${ref.number}` : `pull:?#${ref.number}@${session}`;
      kind = "pull";
    } else {
      // "**Root cause**" in two sessions is two subjects.
      key = lead ? `lead:${lead}@${session}` : `session:${session}`;
      kind = lead ? "lead" : "session";
    }
    const result: CatchUpResultRef = { pane, item, index: source.index, text: catchUpResultText(source.line), of };
    const group = groups.get(key);
    if (group) {
      group.results.push(result);
      if (!group.reports.some((report) => report.item === item)) group.reports.push({ pane, item });
      continue;
    }
    groups.set(key, { key, kind, tag: null, text: result.text, state: catchUpSubjectState(result.text), results: [result], reports: [{ pane, item }], at: item.at, ref: resolved });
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
    results: all.length,
    reports: reports.size,
    sessions: sessions.size,
    // A report that came while the list was held is older than that Got it and still counted.
    since: all.length ? Math.min(gotItAt ?? Infinity, all[all.length - 1].item.at) : (gotItAt ?? 0),
    subjects: subjects.slice(0, cut),
    rest: subjects.slice(cut),
  };
}

/**
 * The notes a Got it on these results takes: a report whose listed results
 * are all among them goes whole; otherwise only those results are marked,
 * and the report's other results stay on their own lines.
 */
export function catchUpResultNotes(results: readonly CatchUpResultRef[]): CatchUpNoteRef[] {
  const byReport = new Map<CatchUpItem, CatchUpResultRef[]>();
  for (const result of results) byReport.set(result.item, [...(byReport.get(result.item) ?? []), result]);
  const notes: CatchUpNoteRef[] = [];
  for (const [item, taken] of byReport) {
    const { paneId } = taken[0].pane;
    const indexes = [...new Set(taken.map((result) => result.index))];
    if (indexes.length >= taken[0].of) notes.push({ paneId, key: item.key });
    else for (const index of indexes) notes.push({ paneId, key: catchUpResultKey(item.key, index) });
  }
  return notes;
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

/** "7 updates from 1 session": the results listed, as the lines count them. */
export function catchUpSummaryCount(summary: Pick<CatchUpSummary, "results" | "sessions">): string {
  const results = `${summary.results} update${summary.results === 1 ? "" : "s"}`;
  return `${results} from ${summary.sessions} session${summary.sessions === 1 ? "" : "s"}`;
}
