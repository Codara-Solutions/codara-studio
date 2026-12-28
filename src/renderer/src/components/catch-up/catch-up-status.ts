// Where a session stands, for the top of the Catch-up panel (DESIGN.md,
// "Catch-up panel"): its name, its state, what it does now, whether it needs
// the user and what is left. Every row comes from something the agent or
// Studio recorded (its task list, its rail note, its live step, its report);
// with no such source the row is absent. No model, nothing guessed. Kept
// apart from React so scripts/test-catch-up-status.cjs runs it without the app.

import type { AgentLine } from "@shared/agent-status";
import { catchUpAnswerMarkdown, type CatchUpLive, type CatchUpPane } from "@shared/catch-up";
import { catchUpRequest, catchUpToldToDo } from "@shared/catch-up-brief";
import { isDefaultTabTitle } from "@shared/agent-session-name";
import { catchUpIsFiller, catchUpTrivialRequest } from "@shared/catch-up-filler";
import { catchUpResultText } from "@shared/catch-up-summary";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import type { WorkspaceStatusEntry } from "@shared/workspace-status";
import { CATCH_UP_STATE_LABELS, catchUpAnswerState } from "./catch-up-thread";

export type CatchUpTone = "working" | "asked" | "failed" | "done" | "idle";

export interface CatchUpStatus {
  title: string;
  /** The rest of that request; null when the title is no request. */
  parts: string[] | null;
  /** The tab's or the program's name for the session, when the title is a request instead. */
  name: string | null;
  state: { tone: CatchUpTone; label: string; /** When it began, or when the turn ended. */ since: number | null; ended: boolean } | null;
  now: { text: string } | null;
  /** What it said it needs, or told the user to do; null: Studio knows nothing waits on the user; undefined: unknown. */
  needs: string | null | undefined;
  /** Every open item, and how many more have no words. */
  left: { items: string[]; more: number } | null;
}

// Escaped: String.raw text stays as written in the bundle, which must be ASCII.
const LEFT_WORDS = String.raw`(?:what(?:'s| is) left|(?:still )?left|remaining|(?:still )?to[- ]?do|pendientes?|(?:lo que |qu\u00e9 )?(?:queda|falta)|por hacer)`;
const LEFT_RE = new RegExp(String.raw`^\s*(?:#{1,6}\s*|[-*]\s+)?(?:\*\*|__)?${LEFT_WORDS}(?:\s*:)?(?:\*\*|__)?\s*(:?)\s*(.*)$`, "iu");
const NOTE_LEFT_RE = new RegExp(String.raw`(?:^|[;,.]\s+|\s[-\u2013\u2014]\s)${LEFT_WORDS}\s*:\s*(.+)$`, "iu");
const NOTHING_RE = /^(?:nothing|none|n\/?a|nada|ningun[oa])\b[^,;]{0,20}$/i;
const ITEM_RE = /^\s*(?:[-*+•]|\d{1,2}[.)])\s+(?:\[ \]\s*)?(.*)$/;

/** What a report lists under a heading of its own for it ("Left", "Pendiente"); none when it has no such heading. */
export function catchUpReportLeft(markdown: string): string[] {
  const lines = markdown.replace(/’/g, "'").replace(/```[\s\S]*?(?:```|$)/g, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const match = LEFT_RE.exec(line);
    if (!match) continue;
    const marked = /^\s*(?:#|\*\*|__)/.test(line) || line.includes(":");
    if (!marked) continue;
    const inline = match[2].trim();
    if (inline) {
      // "Left side padding" is prose, "**Left:** the docs" and "Left: the docs" are the heading.
      if (!new RegExp(String.raw`${LEFT_WORDS}\s*(?:\*\*|__)?\s*:|(?:\*\*|__)${LEFT_WORDS}(?:\*\*|__)`, "iu").test(line)) continue;
      return NOTHING_RE.test(inline.replace(/[.!]$/, "")) ? [] : [catchUpResultText(inline)].filter(Boolean);
    }
    const items: string[] = [];
    for (const next of lines.slice(index + 1)) {
      if (!next.trim()) { if (items.length) break; continue; }
      if (/^\s{2,}/.test(next) && items.length) continue;
      const item = ITEM_RE.exec(next)?.[1];
      if (item === undefined) break;
      if (!/^\[x\]/i.test(item)) items.push(catchUpResultText(item).replace(/\.$/, ""));
    }
    return items.filter((item) => item && !NOTHING_RE.test(item));
  }
  return [];
}

/** When the user last asked for something of its own: "resume!" goes on with the task before it. */
function taskSince(pane: CatchUpPane | null): number {
  const turns = pane?.asked ?? [];
  const asked = turns.findLast((turn) => turn.prompts > 0 && !catchUpTrivialRequest(turn.text));
  const request = pane?.highlights?.findLast((line) => line.kind === "request" && !catchUpTrivialRequest(line.text));
  return Math.max(asked?.at ?? 0, request?.at ?? 0);
}

/** The report that still stands: the newest answer, unless a new task came after it. */
function standingReport(pane: CatchUpPane | null): string {
  for (const turn of [...(pane?.asked ?? [])].reverse()) {
    if (turn.state === "answered" && turn.answer) return turn.answer;
    if (turn.prompts > 0 && !catchUpTrivialRequest(turn.text)) return "";
  }
  return "";
}

/**
 * A name given to this agent stands. The program's own title comes from the
 * session's first messages and is never renewed, and a tab opened by resuming
 * a session takes that title too, so the newest request goes before both and
 * they are only named beside it.
 */
export function catchUpTitle(pane: CatchUpPane | null, line: AgentLine | null, tabTitle: string | null | undefined, renamed?: string): Pick<CatchUpStatus, "title" | "parts" | "name"> {
  const chosen = renamed || (line?.taskSource === "program-rename" && line.task) || null;
  const label = (line?.taskSource === "tab" || line?.taskSource === "program" ? line.task : null) ||
    [tabTitle, line?.tabTitle, pane?.title].find((title) => !isDefaultTabTitle(title)) || null;
  const requests = [
    ...(pane?.highlights ?? []).filter((entry) => entry.kind === "request").map(({ text, points = [], at }) => ({ text, points, at })),
    ...(pane?.asked ?? []).filter((turn) => turn.prompts > 0).map((turn) => ({ ...catchUpRequest(turn.text), at: turn.at })),
  ].sort((a, b) => a.at - b.at);
  const request = requests.findLast((entry) => entry.text.trim() && !catchUpTrivialRequest(entry.text) && !catchUpIsFiller(entry.text));
  const title = chosen || request?.text || label || (pane?.runtime ? SESSION_SEARCH_AGENT_LABEL[pane.runtime] : line?.name) || "Agent";
  return { title, parts: request?.text === title ? request.points : null, name: !chosen && label !== title ? label : null };
}

/** What the newest answer told the user to do. An ask it made is a card of its own, or was dismissed. */
function toldToDo(pane: CatchUpPane | null): string | null {
  const turn = pane?.asked?.at(-1);
  if (turn?.state !== "answered") return null;
  const update = turn.updates?.at(-1);
  return (update && !update.asks && catchUpToldToDo(update.line)) || (turn.answer ? catchUpToldToDo(catchUpAnswerMarkdown(turn.answer)) : null);
}

export function catchUpStatus({ pane, line, live, note, asks, blocked, tabTitle, renamed }: {
  pane: CatchUpPane | null;
  line: AgentLine | null;
  live: readonly CatchUpLive[];
  note: WorkspaceStatusEntry | null;
  /** Open Your move cards: they say what is needed themselves. */
  asks: number;
  /** A blocker or a decision the panel already shows. */
  blocked: boolean;
  tabTitle?: string | null;
  renamed?: string;
}): CatchUpStatus {
  const own = line ? line.ownState ?? line.state : null;
  const working = own === "working" && !line?.asleep;
  const since = taskSince(pane);
  const last = pane?.asked?.findLast((turn) => turn.state === "answered" && !!turn.answerLine);
  const newest = last?.updates?.at(-1);

  // A note or a list from an earlier task says nothing about this one.
  const current = note?.note && note.updatedAt >= (working ? line!.since : since) ? note : null;
  const plan = pane?.plan && pane.plan.at >= since ? pane.plan : null;
  const noteText = current?.note ?? "";
  const noteLeft = NOTE_LEFT_RE.exec(noteText);
  const said = (noteLeft ? noteText.slice(0, noteLeft.index) : noteText).trim();

  const needsYou = asks > 0 || (own === "needs-you" && !line?.fromOpenQuestion);
  const waits = needsYou ? null : current?.status === "blocked" ? said || noteText : !working && !blocked ? toldToDo(pane) : null;
  const known = !!line && !!pane?.runtime && pane.runtime !== "antigravity" && own !== "needs-you" && (working || !!last);

  const active = plan?.items.find((item) => item.state === "active" && (item.active || item.text));
  const step = live.find((entry) => entry.kind === "running" && entry.step);
  let now: CatchUpStatus["now"] = null;
  if (working && !waits) {
    if (said && !catchUpIsFiller(said) && !(active && plan!.at > current!.updatedAt)) now = { text: said };
    else if (active) now = { text: active.active || active.text };
    else if (step) now = { text: step.text };
  }

  const open = plan?.items.filter((item) => item.state === "open" || (item.state === "active" && !working)) ?? [];
  let items = open.map((item) => item.text).filter(Boolean);
  let total = open.length;
  if (!total && noteLeft && !NOTHING_RE.test(noteLeft[1].replace(/[.!]$/, ""))) {
    items = noteLeft[1].replace(/\.$/, "").split(/,\s+/);
    total = items.length;
  }
  // A list worked to its end has nothing left, whatever an older report said.
  if (!total && !plan?.items.length && !noteLeft) {
    items = catchUpReportLeft(standingReport(pane));
    total = items.length;
  }

  let state: CatchUpStatus["state"] = null;
  if (needsYou || waits) state = { tone: "asked", label: "Needs you", since: null, ended: false };
  else if (line?.asleep) state = { tone: "idle", label: "Asleep", since: null, ended: false };
  else if (working) state = { tone: "working", label: "Working", since: line!.since || null, ended: false };
  else if (last) {
    const answer = catchUpAnswerState(newest?.line ?? last.answerLine!, false);
    state = { tone: answer === "failed" ? "failed" : "done", label: CATCH_UP_STATE_LABELS[answer], since: newest?.at ?? last.doneAt ?? null, ended: true };
  }
  return {
    ...catchUpTitle(pane, line, tabTitle, renamed),
    state,
    now,
    needs: waits ?? (known && !needsYou && !blocked ? null : undefined),
    left: total ? { items, more: total - items.length } : null,
  };
}
