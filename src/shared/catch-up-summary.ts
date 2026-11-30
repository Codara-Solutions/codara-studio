// The summary Finished shows first in the Catch-up panel (DESIGN.md,
// "Catch-up panel"): one line per subject, where it stands now, with the
// reports behind it. Plain rules over the stored reports, no model call.
//
// A subject is what a report is about: the first pull request or issue it
// names (the same number in the same repository is one subject), else the
// bold phrase it opens with, else the session it came from. The newest
// report about a subject says where it stands; the older ones are history.
//
// Pure and shared: the renderer draws it, scripts/test-catch-up-summary.cjs
// runs it without the app.

import type { CatchUpItem, CatchUpPane } from "./catch-up";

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
  /** When Got it was last pressed, else when the oldest report came. */
  since: number;
  /** Newest first, at most CATCH_UP_SUMMARY_LINES lines with `rest`. */
  subjects: CatchUpSubject[];
  /** What "and N more" opens: empty unless there are more subjects than lines. */
  rest: CatchUpSubject[];
}

// owner/repo#123, a GitHub pull or issue address, or a bare #123 (not part
// of a path or a word: src/main/file#12 is no reference).
const REF_RE =
  /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d{1,7})\b|(?<![\w./-])([A-Za-z0-9][\w.-]{0,38}\/[\w.-]{1,99})#(\d{1,7})\b|(?<![\w/&#-])#(\d{1,7})\b/g;
const LEAD_RE = /^\s*(?:\*\*|__)([^*_\n]{2,60}?)\s*:?\s*(?:\*\*|__)/;

interface Ref {
  repo: string | null;
  number: string;
}

/** The first pull request or issue an item names; its repository from any reference to the same number in it. */
function firstRef(item: CatchUpItem): Ref | null {
  const text = [item.text, ...(item.items ?? []), item.body ?? ""].join("\n");
  let first: Ref | null = null;
  for (const match of text.matchAll(REF_RE)) {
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
  return words || null;
}

/** The first sentence of a headline; a longer one is cut where the line ends on screen. */
export function catchUpFirstSentence(text: string): string {
  const end = text.search(/[.!?](?=\s|$)/);
  return end >= 12 ? text.slice(0, end + 1) : text;
}

/** A state the sentence gives plainly, or null. */
export function catchUpSubjectState(text: string): CatchUpSubjectState | null {
  const t = text.toLowerCase();
  if (/(?<!\bnot |\bnever )\bmerged\b/.test(t)) return "merged";
  if (/(?<!\bnot |\bnever )\bapproved\b/.test(t)) return "approved";
  // "Tests were red and are fixed" says where it went, not where it stands.
  if (/\b(?:failed|fails|failing|broken)\b/.test(t) && !/\b(?:fixed|green|pass(?:es|ed|ing)?|now pass)\b/.test(t)) return "failed";
  if (/\b(?:waiting|waits|blocked)\b/.test(t)) return "waiting";
  return null;
}

/**
 * The summary of what finished in these panes since Got it. `max` lines at
 * most: with more subjects, the last line is "and N more" and `rest` holds them.
 */
export function catchUpFinishedSummary(panes: readonly CatchUpPane[], max = CATCH_UP_SUMMARY_LINES): CatchUpSummary {
  const all: (CatchUpReportRef & { ref: Ref | null })[] = [];
  const sessions = new Set<string>();
  let gotItAt: number | null = null;
  for (const pane of panes) {
    if (pane.finished.length === 0) continue;
    sessions.add(pane.sessionId ?? `pane:${pane.paneId}`);
    if (pane.gotItAt !== null && (gotItAt === null || pane.gotItAt > gotItAt)) gotItAt = pane.gotItAt;
    for (const item of pane.finished) all.push({ pane, item, ref: firstRef(item) });
  }
  all.sort((a, b) => b.item.at - a.item.at);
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
      key = `pull:${repo ?? "?"}#${ref.number}`;
      kind = "pull";
    } else {
      const lead = leadPhrase(item);
      key = lead ? `lead:${lead}` : `session:${pane.sessionId ?? `pane:${pane.paneId}`}`;
      kind = lead ? "lead" : "session";
    }
    const group = groups.get(key);
    if (group) {
      group.reports.push({ pane, item });
      continue;
    }
    const text = catchUpFirstSentence(item.text);
    groups.set(key, { key, kind, tag: null, text, state: catchUpSubjectState(text), reports: [{ pane, item }], at: item.at, ref: resolved });
  }
  const subjects = [...groups.values()].map(({ ref, ...subject }) => {
    if (ref) {
      const shared = (repos.get(ref.number)?.size ?? 0) > 1;
      const tag = shared && ref.repo ? `${ref.repo}#${ref.number}` : `#${ref.number}`;
      // The sentence that already names it needs no tag.
      if (!new RegExp(`#${ref.number}\\b`).test(subject.text)) subject.tag = tag;
    }
    return subject;
  });
  const lines = Math.max(1, max);
  const cut = subjects.length > lines ? lines - 1 : subjects.length;
  return {
    reports: all.length,
    sessions: sessions.size,
    since: gotItAt ?? (all.length ? all[all.length - 1].item.at : 0),
    subjects: subjects.slice(0, cut),
    rest: subjects.slice(cut),
  };
}

/** "7 reports from 1 session" */
export function catchUpSummaryCount(summary: Pick<CatchUpSummary, "reports" | "sessions">): string {
  const reports = `${summary.reports} report${summary.reports === 1 ? "" : "s"}`;
  return `${reports} from ${summary.sessions} session${summary.sessions === 1 ? "" : "s"}`;
}
