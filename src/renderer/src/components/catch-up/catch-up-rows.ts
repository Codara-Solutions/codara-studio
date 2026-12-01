// The Catch-up panel's rows (CatchUpPanel.tsx), kept apart from React so
// scripts/test-catch-up-rows.cjs runs them without the app. Building the
// rows parses no Markdown: a closed row shows its plain line. Only the one
// open row is read, once per item (a live line changing every minute does
// not read it again), into its headline and the Markdown drawn under it.

import type { CatchUpAsked, CatchUpLive, CatchUpNoteRef, CatchUpPane, CatchUpQuestion, CatchUpItem } from "@shared/catch-up";
import { catchUpExplainPending, catchUpListedQuestions, catchUpPlainText, unseenQuestionCount } from "@shared/catch-up";
import { catchUpAskedLine } from "@shared/catch-up-asked";
import { catchUpListMarkdown, parseCatchUpInline, splitCatchUpMarkdown, type CatchUpInline } from "@shared/catch-up-body";
import { formatAgentSpan } from "@shared/agent-board";
import type { NavigationTarget } from "@shared/types";

export interface CatchUpRow {
  key: string;
  target: NavigationTarget;
  /** The headline: the ask, what finished, or what the agent is doing. */
  text: string;
  /** A running agent's note, a quiet line under its step. */
  note?: string;
  meta: string;
  seen?: boolean;
  /** Result lines past the headline ("+3"). */
  more?: number;
  /** The open row's quiet last line: session, workspace, when. */
  where: string;
  /** The stored note a row's own Got it acts on; none for a live line or running work. */
  noteRef?: CatchUpNoteRef;
  /** Explain more was asked on it since its session's last report. */
  explaining?: boolean;
  /** The user's own question, still waiting for its answer. */
  waiting?: boolean;
  /** What the open row is read from: the stored item, or nothing but its line. */
  source:
    | { kind: "question"; item: CatchUpQuestion }
    | { kind: "finished"; item: CatchUpItem }
    | { kind: "asked"; item: CatchUpAsked }
    | { kind: "plain"; literal?: true };
}

export interface CatchUpRowDetail {
  /** The headline with its bold, code and links. */
  head: CatchUpInline[];
  /** What the open row shows under the headline, as Markdown ("" for nothing). */
  body: string;
  /** A report's Verified block, as Markdown. */
  proof: string;
  /** A running row's note under its step, read as the rail note it is. */
  note?: CatchUpInline[];
  /** The user's own question: what he typed in full (when the headline is not all of it), and the answer or why none came. */
  asked?: { question: string; answer: string; none: string };
}

export interface CatchUpRowGroups {
  needs: CatchUpRow[];
  /** The user's own questions, newest first. */
  asked: CatchUpRow[];
  finished: CatchUpRow[];
  running: CatchUpRow[];
}

function ago(at: number, now: number): string {
  const span = formatAgentSpan(now - at);
  return span === "<1m" ? "just now" : `${span} ago`;
}

/**
 * The rows of the three groups, from the list on screen and the live lines.
 * `named` puts each row's session in its closed line, for a list of several.
 */
export function catchUpRowGroups(
  shown: readonly CatchUpPane[],
  liveShown: readonly CatchUpLive[],
  workspaceName: string,
  now: number,
  named = true,
): CatchUpRowGroups {
  const needs: CatchUpRow[] = [];
  const asked: CatchUpRow[] = [];
  const finished: CatchUpRow[] = [];
  const running: CatchUpRow[] = [];
  const plain = { kind: "plain" } as const;
  // An agent mid-turn shows its live line; its last report's Running rows are old.
  const live = new Set(liveShown.filter((entry) => entry.kind === "running").map((entry) => entry.key));
  for (const entry of liveShown) {
    const target = entry.target;
    if (!target) continue;
    const where = `${entry.name} · ${workspaceName}`;
    if (entry.kind === "asking") {
      needs.push({ key: `live:${entry.key}`, target, text: entry.text, meta: named ? `${entry.name} · waiting now` : "waiting now", where: `${where} · waiting now`, source: plain });
    } else {
      const working = `working${entry.since ? ` for ${formatAgentSpan(now - entry.since)}` : ""}`;
      running.push({
        key: `live:${entry.key}`,
        target,
        text: entry.text,
        ...(entry.note ? { note: entry.note } : {}),
        meta: `${entry.name} · ${working}`,
        where: `${where} · ${working}`,
        // A step is the agent's input ("Searching for **/*.ts"): shown as written.
        source: entry.step ? { kind: "plain", literal: true } : plain,
      });
    }
  }
  for (const pane of shown) {
    const target: NavigationTarget = { type: "terminal", workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.paneId };
    const name = pane.title || "Agent";
    const where = (when: string) => `${name} · ${workspaceName} · ${when}`;
    const meta = (when: string) => (named ? `${name} · ${when}` : when);
    for (const question of catchUpListedQuestions(pane)) {
      const when = question.asked > 1 ? `asked ${question.asked} times since ${ago(question.firstAt, now)}` : ago(question.lastAt, now);
      needs.push({
        key: `${pane.paneId}:q:${question.key}`,
        target,
        text: catchUpPlainText(question.text),
        meta: meta(when),
        seen: question.seenAt !== null,
        where: where(when),
        noteRef: { paneId: pane.paneId, key: question.key },
        explaining: catchUpExplainPending(pane, question),
        source: { kind: "question", item: question },
      });
    }
    for (const entry of [...(pane.asked ?? [])].reverse()) {
      const waiting = entry.state === "waiting";
      const when = waiting ? `waiting for the answer · asked ${ago(entry.at, now)}` : entry.state === "answered" ? `answered ${ago(entry.doneAt ?? entry.at, now)}` : ago(entry.doneAt ?? entry.at, now);
      const line = catchUpAskedLine(entry);
      asked.push({
        key: `${pane.paneId}:a:${entry.key}`,
        target,
        text: entry.headline,
        ...(line ? { note: line } : {}),
        meta: meta(when),
        where: where(when),
        noteRef: { paneId: pane.paneId, key: entry.key },
        ...(waiting ? { waiting: true } : {}),
        source: { kind: "asked", item: entry },
      });
    }
    // One row per report: its first result is the headline, the rest a list.
    for (const item of [...pane.finished].reverse()) {
      finished.push({
        key: `${pane.paneId}:f:${item.key}`,
        target,
        text: catchUpPlainText(item.text),
        meta: meta(ago(item.at, now)),
        more: item.items ? item.items.length - 1 : 0,
        where: where(ago(item.at, now)),
        noteRef: { paneId: pane.paneId, key: item.key },
        explaining: catchUpExplainPending(pane, item),
        source: { kind: "finished", item },
      });
    }
    if (live.has(`pane:${pane.paneId}`)) continue;
    for (const item of pane.running) {
      running.push({ key: `${pane.paneId}:r:${item.key}`, target, text: item.text, meta: name, where: `${name} · ${workspaceName}`, source: plain });
    }
  }
  needs.sort((a, b) => Number(Boolean(a.seen)) - Number(Boolean(b.seen)));
  return { needs, asked, finished, running };
}

/** The open asks in the newest list, held or not: the panel's count. */
export function catchUpAskCount(latest: readonly CatchUpPane[], liveLatest: readonly CatchUpLive[]): { asks: number; unseen: number } {
  const live = liveLatest.filter((entry) => entry.kind === "asking" && entry.target).length;
  const asks = latest.reduce((sum, pane) => sum + catchUpListedQuestions(pane).length, 0) + live;
  return { asks, unseen: unseenQuestionCount(latest) + live };
}

/** A headline as written and what follows it, from an item's Markdown. */
function split(md: string | undefined, text: string): { head: CatchUpInline[]; body: string } {
  // Kept as one plain line: its addresses are still links.
  if (!md) return { head: parseCatchUpInline(text), body: "" };
  const { head, rest } = splitCatchUpMarkdown(md);
  return { head: parseCatchUpInline(head ?? text), body: rest };
}

const details = new WeakMap<object, CatchUpRowDetail>();
let parses = 0;

/** How many rows were parsed so far (the test's seam). */
export function catchUpRowParses(): number {
  return parses;
}

/** What an open row shows, parsed once per stored item. */
export function catchUpRowDetail(row: CatchUpRow): CatchUpRowDetail {
  const source = row.source;
  if (source.kind === "plain") {
    return {
      head: source.literal ? [{ kind: "text", text: row.text }] : parseCatchUpInline(row.text),
      body: "",
      proof: "",
      ...(row.note ? { note: parseCatchUpInline(row.note) } : {}),
    };
  }
  const cached = details.get(source.item);
  if (cached) return cached;
  parses += 1;
  let detail: CatchUpRowDetail;
  if (source.kind === "question") {
    detail = { ...split(source.item.body, catchUpPlainText(source.item.text)), proof: "" };
  } else if (source.kind === "asked") {
    const item = source.item;
    // The prompt in full only when the headline is not all of it.
    const whole = item.text.replace(/\s+/g, " ").trim() === item.headline ? "" : item.text;
    detail = {
      head: [{ kind: "text", text: item.headline }],
      body: "",
      proof: "",
      asked: { question: whole, answer: item.answer ?? item.answerLine ?? "", none: item.state === "answered" ? "" : catchUpAskedLine(item) },
    };
  } else {
    const item = source.item;
    const first = split(item.items?.[0], catchUpPlainText(item.text));
    const rest = item.items && item.items.length > 1 ? catchUpListMarkdown(item.items.slice(1)) : "";
    // Blank lines apart, so a list never runs on into the next part.
    detail = {
      head: first.head,
      body: [first.body, rest, item.body ?? ""].filter(Boolean).join("\n\n"),
      proof: item.proof?.length ? catchUpListMarkdown(item.proof) : "",
    };
  }
  details.set(source.item, detail);
  return detail;
}
