// What the Catch-up panel says of one session (DESIGN.md, "Catch-up panel"):
// its name and state, what it needs, does now, has done and has next, and
// what the user asked, one short statement a line. Every line comes from
// something the agent or Studio recorded: its task list, its subagents, its
// rail note, its live step, else its own messages. With no such source the
// section is empty. No model, nothing guessed. Kept apart from React so
// scripts/test-catch-up-story.cjs runs it without the app.

import type { AgentLine } from "@shared/agent-status";
import { catchUpAnswerMarkdown, questionKey, type CatchUpHighlight, type CatchUpLive, type CatchUpPane } from "@shared/catch-up";
import { catchUpAnswerBrief, catchUpCutAtWord, catchUpRequest, catchUpSentences, catchUpToldToDo } from "@shared/catch-up-brief";
import { isDefaultTabTitle } from "@shared/agent-session-name";
import { catchUpIsFiller, catchUpIsProgress, catchUpTrivialRequest } from "@shared/catch-up-filler";
import { catchUpAdds, catchUpNoteParts, catchUpSameTopic, catchUpStatement } from "@shared/catch-up-statement";
import { catchUpResultText } from "@shared/catch-up-summary";
import type { PaneAgentChild } from "@shared/pane-agent";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import type { NavigationTarget } from "@shared/types";
import type { WorkspaceStatusEntry } from "@shared/workspace-status";
import { CATCH_UP_STATE_LABELS, catchUpAnswerState } from "./catch-up-thread";

export interface CatchUpStoryLine {
  key: string;
  text: string;
  detail?: string;
  /** Its source words in whole, when the line is a part of them. */
  full?: string;
  /** 0 when its time is not known. */
  at?: number;
  failed?: boolean;
  /** What to look for in the conversation, the first match wins. */
  needles: string[];
  /** Where it ran, when that is a tab of its own. */
  target?: NavigationTarget;
  /** A subagent without a tab: its id, for the panel beside this session. */
  panel?: string;
}

export interface CatchUpStory {
  title: string;
  /** The request the title is the start of. */
  request: string | null;
  state: { tone: "working" | "asked" | "failed" | "done" | "idle"; label: string; /** When it began, or when the turn ended. */ since: number | null; ended: boolean } | null;
  needs: CatchUpStoryLine[];
  now: CatchUpStoryLine[];
  /** Newest first. */
  done: CatchUpStoryLine[];
  /** How many of those came since the user last looked; 0 when nothing did while they were away. */
  fresh: number;
  /** The open items, and how many more have no words. */
  next: { items: CatchUpStoryLine[]; more: number };
  /** Newest first. */
  asked: CatchUpStoryLine[];
}

const LINE_MAX = 90;
// Past this a line gives its second clause to the line under it.
const SPLIT_AT = 60;

// Escaped: String.raw text stays as written in the bundle, which must be ASCII.
const LEFT_WORDS = String.raw`(?:what(?:'s| is) left|(?:still )?left|remaining|(?:still )?to[- ]?do|pendientes?|(?:lo que |qu\u00e9 )?(?:queda|falta)|por hacer)`;
const LEFT_RE = new RegExp(String.raw`^\s*(?:#{1,6}\s*|[-*]\s+)?(?:\*\*|__)?${LEFT_WORDS}(?:\s*:)?(?:\*\*|__)?\s*(:?)\s*(.*)$`, "iu");
const NOTE_LEFT_RE = new RegExp(String.raw`(?:^|[;,.]\s+|\s[-\u2013\u2014]\s)(?:${LEFT_WORDS}|next|luego|siguiente)\s*:\s*(.+)$`, "iu");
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

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const bare = (text: string) => capital(text.trim().replace(/(?<!\.)[.:;,]$/, ""));
// A clause is dropped from the line only where the rest cannot take it back.
const TURN_RE = /^(?:but|except|although|though|however|only|not|pero|aunque|salvo|excepto|sin embargo)\b/i;

/** One sentence as a line, and what was cut off its end. */
function lineOf(sentence: string, splitAt = LINE_MAX): { text: string; rest: string } {
  const said = sentence.replace(/^(?:(?:I|We)(?:'ve|’ve| have) (?=\p{L}+(?:ed|t|n|de)\b)|(?:I|We) (?:also )?(?=(?!need)\p{L}+ed\b|found\b|made\b|built\b|wrote\b))/u, "");
  if (said.length > splitAt) {
    for (const match of said.matchAll(/[;:]\s+|\s+[-\u2013\u2014]\s+/g)) {
      const at = match.index ?? 0;
      const rest = said.slice(at + match[0].length);
      if (at >= 25 && at <= LINE_MAX && !TURN_RE.test(rest)) return { text: bare(said.slice(0, at)), rest: bare(rest) };
    }
    const reason = /^(.{25,}?),?\s+(?:because|so that|which|porque|para que|ya que)\s/iu.exec(said)?.[1];
    if (reason && reason.length <= LINE_MAX) return { text: bare(reason), rest: bare(said.slice(reason.length).replace(/^[,\s]+/, "")) };
  }
  return { text: bare(catchUpCutAtWord(said, LINE_MAX)), rest: "" };
}

function detailOf(sentence: string | undefined): { detail?: string } {
  const text = sentence && lineOf(sentence).text;
  return text ? { detail: text } : {};
}

/** Whether these words say that something failed. */
const saysFailed = (text: string | undefined) => !!text && catchUpAnswerState(text, false) === "failed";

/** A message as a thing done: its first sentence that names one, and one more that adds to it. */
function outcome(line: CatchUpHighlight): (CatchUpStoryLine & { weak: boolean }) | null {
  const says = [line.text, ...(line.points ?? []).slice(0, 3), line.checks ?? ""]
    .flatMap(catchUpSentences).flatMap((sentence) => sentence.split(/;\s+/)).filter(Boolean);
  const named = says.map(catchUpStatement);
  const strong = named.findIndex((entry) => entry && !entry.weak);
  const at = strong >= 0 ? strong : named.findIndex(Boolean);
  const lead = named[at];
  if (!lead) return null;
  const { text, rest } = lineOf(lead.text, SPLIT_AT);
  const more = [rest, says[at + 1], line.checks].find((entry) => entry && catchUpAdds(entry, text, lead.part && entry !== rest));
  const { detail } = detailOf(more);
  // "It failed because ..." under a line that says it passes now is history.
  const failed = saysFailed(text) || (saysFailed(detail) && catchUpAnswerState(text, false) !== "done");
  return { key: "m" + line.at, text, ...(detail ? { detail } : {}), at: line.at, needles: [says[at], line.text], weak: lead.weak,
    full: more && more !== rest ? says[at] + "\n" + more : says[at], ...(failed ? { failed: true } : {}) };
}

/** What the agent's rail notes say was done, oldest first; notes in a row about one thing are its newest. */
function noteLines(pane: CatchUpPane | null): CatchUpStoryLine[] {
  const lines: CatchUpStoryLine[] = [];
  for (const { at, text: note } of pane?.notes ?? []) {
    const named = catchUpNoteParts(note.replace(NOTE_LEFT_RE, "")).done.flatMap((part) => catchUpStatement(part) ?? []);
    const lead = named.find((entry) => !entry.weak);
    // "Tests pass" alone is evidence for the note before it.
    if (!lead) continue;
    const { text, rest } = lineOf(lead.text, SPLIT_AT);
    const { detail } = detailOf([rest, ...named.filter((entry) => entry !== lead).map((entry) => entry.text)].find((entry) => entry && catchUpAdds(entry, text)));
    const last = lines.at(-1);
    if (last && catchUpSameTopic(last.text, text)) lines.pop();
    lines.push({ key: "w" + at, text, ...(detail ? { detail } : {}), at, full: note, needles: [], ...(saysFailed(text) ? { failed: true } : {}) });
  }
  return lines;
}

/** The requests and messages, oldest first. Hooks supply them when a harness has no readable transcript. */
function history(pane: CatchUpPane | null): CatchUpHighlight[] {
  if (!pane) return [];
  if (pane.highlights?.length) return pane.highlights;
  return (pane.asked ?? []).flatMap((turn) => [
    ...(turn.prompts > 0 ? [{ kind: "request" as const, ...catchUpRequest(turn.text), at: turn.at }] : []),
    ...(turn.doneAt && turn.answerLine && !turn.askedBack
      ? [{ kind: "update" as const, ...(catchUpAnswerBrief(turn.answer ?? "", turn.text) ?? { text: catchUpResultText(turn.answerLine) }), at: turn.doneAt }] : []),
    ...(turn.updates ?? []).filter((update) => !update.asks).map((update) => ({ kind: "update" as const, text: catchUpResultText(update.line), at: update.at })),
  ]);
}

/** When the user last asked for something of its own: "resume!" goes on with the task before it. */
function taskSince(pane: CatchUpPane | null): number {
  const turns = pane?.asked ?? [];
  const turn = turns.findLast((entry) => entry.prompts > 0 && !catchUpTrivialRequest(entry.text));
  const request = pane?.highlights?.findLast((line) => line.kind === "request" && !catchUpTrivialRequest(line.text));
  // Several prompts before an answer are one turn, from its first.
  return request && request.at > (turn?.lastAt ?? 0) ? request.at : turn?.at ?? 0;
}

/** The report that still stands: the newest answer, unless a new task came after it. */
function standingReport(pane: CatchUpPane | null): string {
  for (const turn of [...(pane?.asked ?? [])].reverse()) {
    if (turn.state === "answered" && turn.answer) return turn.answer;
    if (turn.prompts > 0 && !catchUpTrivialRequest(turn.text)) return "";
  }
  return "";
}

const ASKING_RE = /^(?:(?:please|also|and|so|now|hey|ok(?:ay)?|can|could|would|will|you|i(?:'d like| want| need)|we (?:need|want|should)|let's|to|por favor|tambi\u00e9n|y|quiero|necesito|puedes|podr\u00edas|que|me)(?:,\s*|\s+))+/iu;
const DANGLING_RE = /(?:[\s,]+(?:the|a|an|of|and|or|to|in|on|for|with|that|is|el|la|los|las|un|una|de|del|y|o|en|con|para|que))+$/iu;

const ADDS_RE = /^(?:also|and|plus|too|tambi\u00e9n|adem\u00e1s|y)\b/iu;

/** The first few words of a request, as a name. */
function shortName(request: string): string {
  const said = request.replace(/^\d{1,2}[.)]?\s+/, "").replace(ASKING_RE, "") || request;
  const clause = /^.{12,}?(?=[,.;:!?](?:\s|$)|\s(?:[-\u2013\u2014(]|(?:and|so|because|while|when|but|y|porque|para que|mientras|cuando|pero)\s))/iu.exec(said)?.[0] ?? said;
  const words = clause.split(/\s+/);
  let name = words.slice(0, 7).join(" ");
  while (name.length > 48 && name.includes(" ")) name = name.slice(0, name.lastIndexOf(" "));
  if (name.length < clause.trim().length) name = name.replace(DANGLING_RE, "") + "\u2026";
  return capital(name.replace(/[.,;:]$/, ""));
}

/** A name given to the agent, else a title of the session, else the start of its main request. */
export function catchUpTitle(pane: CatchUpPane | null, line: AgentLine | null, tabTitle: string | null | undefined, renamed?: string): Pick<CatchUpStory, "title" | "request"> {
  const requests = history(pane).filter((entry) => entry.kind === "request" && entry.text.trim() && !catchUpTrivialRequest(entry.text) && !catchUpIsFiller(entry.text));
  // A question, an addition or a remark in passing does not rename the work.
  const request = requests.findLast((entry) => entry.text.split(/\s+/).length > 4 && !/\?$/.test(entry.text) && !ADDS_RE.test(entry.text)) ?? requests.at(0);
  // Some tabs are named after the prompt itself: that is no title.
  const fits = (title: string | null | undefined) => !!title && title.length <= 60 && !isDefaultTabTitle(title) && !/^new (?:chat|session|conversation)$/i.test(title) &&
    !catchUpTrivialRequest(title) && !requests.some((entry) => questionKey(entry.text).startsWith(questionKey(title.replace(/\u2026$/, ""))));
  const named = renamed || (line?.taskSource === "program-rename" && line.task) ||
    [line?.taskSource === "tab" || line?.taskSource === "program" ? line.task : null, tabTitle, line?.tabTitle, pane?.title].find(fits);
  if (named) return { title: named, request: null };
  if (request) return { title: shortName(request.text), request: request.text };
  return { title: (pane?.runtime ? SESSION_SEARCH_AGENT_LABEL[pane.runtime] : line?.name) || "Agent", request: null };
}

/** What the newest answer told the user to do. An ask it made is a card of its own, or was dismissed. */
function toldToDo(pane: CatchUpPane | null): string | null {
  const turn = pane?.asked?.at(-1);
  if (turn?.state !== "answered") return null;
  const update = turn.updates?.at(-1);
  return (update && !update.asks && catchUpToldToDo(update.line)) || (turn.answer ? catchUpToldToDo(catchUpAnswerMarkdown(turn.answer)) : null);
}

/** What to do in bold, the rest of its words under it. */
function needOf(text: string): CatchUpStoryLine {
  const [first, ...more] = catchUpSentences(text);
  const order = first.replace(/^(?:(?:now|then|first|ahora|luego),?\s+)?(?:you(?:'ll| will)? (?:still |also |just )?(?:need|have) to|you must|tienes que|debes)\s+/i, "");
  const at = order.search(/:\s/);
  const parts = at > 0 ? [order.slice(0, at), order.slice(at + 1).trim(), ...more] : [order, ...more];
  const detail = parts.slice(1).join(" ");
  return { key: "need", text: bare(parts[0]), ...(detail ? { detail } : {}), needles: [text, first] };
}

const live = (row: PaneAgentChild) => !row.parent && (row.status === "starting" || row.status === "working" || row.status === "needs_you");

function childLine(row: PaneAgentChild): CatchUpStoryLine {
  return { key: "s" + row.id, text: bare(row.title), needles: [row.title],
    ...(row.panel ? { panel: row.id } : row.workspaceId && row.tabId && row.paneId ? { target: { type: "terminal" as const, workspaceId: row.workspaceId, tabId: row.tabId, paneId: row.paneId } } : {}) };
}

/** One line per thing: the first says it, a later one only adds the detail it lacks, or the panel that shows it. */
function once(lines: CatchUpStoryLine[]): CatchUpStoryLine[] {
  const seen = new Map<string, CatchUpStoryLine>();
  for (const line of lines) {
    const key = questionKey(line.text);
    const before = seen.get(key);
    if (!before) seen.set(key, line);
    else if (!before.detail && line.detail || !before.panel && line.panel) {
      seen.set(key, { ...before, ...(line.panel ? { panel: line.panel } : {}), ...(!before.detail && line.detail ? { detail: line.detail, ...(line.failed ? { failed: true } : {}) } : {}) });
    }
  }
  return [...seen.values()];
}

/** What was found out, which no word for a finished change says. */
const FOUND_RE = /^(?:found|the (?:cause|reason|problem|bug)|it turns out|encontr\u00e9|encontrado|la causa|el (?:problema|fallo|motivo))(?!\p{L})/iu;

function doneLines(pane: CatchUpPane | null, children: readonly PaneAgentChild[], working: boolean): CatchUpStoryLine[] {
  const running = new Set(children.filter(live).map((row) => row.id));
  const runs = new Set((pane?.agents ?? []).map((run) => "native-" + run.id));
  const facts: CatchUpStoryLine[] = [
    ...(pane?.plan?.items ?? []).filter((item) => item.state === "done" && item.text)
      .map((item, index) => ({ key: "p" + (item.id ?? index), text: bare(item.text), at: item.doneAt ?? 0, needles: [item.text] })),
    ...(pane?.agents ?? []).filter((run) => !running.has("native-" + run.id)).map((run) => {
      const { detail } = detailOf(run.detail && !catchUpIsProgress(run.detail) ? run.detail : undefined);
      return { key: "a" + run.id, text: bare(run.title), ...(detail ? { detail } : {}), at: run.at,
        ...(run.state === "failed" || saysFailed(detail) ? { failed: true } : {}), needles: [run.title, ...(run.detail ? [run.detail] : [])] };
    }),
    ...children.filter((row) => !row.parent && !runs.has(row.id) && row.endedAt && (row.status === "finished" || row.status === "failed"))
      .map((row) => ({ ...childLine(row), at: row.endedAt!, ...(row.status === "failed" ? { failed: true } : {}) })),
  ];
  // Its rail notes speak for a request where its list does not, and its
  // messages only where nothing else does, but for the report that closed it.
  const noted = noteLines(pane);
  const said: CatchUpStoryLine[] = [];
  let updates: CatchUpHighlight[] = [];
  let from = 0;
  const close = (until: number, over: boolean) => {
    const within = (line: CatchUpStoryLine) => line.at! > from && line.at! <= until;
    const notes = facts.some((line) => line.key.startsWith("p") && within(line)) ? [] : noted.filter(within);
    const own = notes.length > 0 || facts.some(within);
    said.push(...notes);
    for (const [index, update] of updates.entries()) {
      const last = over && index === updates.length - 1;
      const state = catchUpAnswerState(update.text, false);
      const line = outcome(update);
      const tells = state !== "answered" || (!!line && (catchUpAnswerState(line.text, false) !== "answered" || FOUND_RE.test(line.text)));
      if (last ? own && state === "answered" : own || !tells) continue;
      if (line && !(notes.length && !line.failed && (line.weak || notes.some((note) => catchUpSameTopic(note.text, line.text))))) said.push(line);
    }
    updates = [];
    from = until;
  };
  for (const line of history(pane)) {
    if (line.kind === "update") updates.push(line);
    else close(line.at, true);
  }
  close(Infinity, !working);
  return once([...facts, ...said].sort((a, b) => b.at! - a.at!));
}

export function catchUpStory({ pane, line, live: lines, note, asks, blocker, tabTitle, renamed, children = [], since = null, until = 0 }: {
  pane: CatchUpPane | null;
  line: AgentLine | null;
  live: readonly CatchUpLive[];
  note: WorkspaceStatusEntry | null;
  /** Open Your move cards and pinned blockers: they say what is needed themselves. */
  asks: number;
  /** What the newest report names as its blocker. */
  blocker?: string | null;
  tabTitle?: string | null;
  renamed?: string;
  /** Its subagents and the sessions started from it. */
  children?: readonly PaneAgentChild[];
  /** When the user last looked, and when they came back. */
  since?: number | null;
  until?: number;
}): CatchUpStory {
  const own = line ? line.ownState ?? line.state : null;
  const started = children.filter(live);
  const active = own === "working" && !line?.asleep;
  const working = active || started.length > 0;
  const task = taskSince(pane);
  const last = pane?.asked?.findLast((turn) => turn.state === "answered" && !!turn.answerLine);
  const newest = last?.updates?.at(-1);

  // A note or a list from an earlier task says nothing about this one. One
  // kept in this stretch of work stands while more messages queue up.
  const stretch = active && line!.since ? line!.since : Infinity;
  const current = note?.note && note.updatedAt >= (active ? line!.since : task) ? note : null;
  const plan = pane?.plan && pane.plan.at >= Math.min(task, stretch) ? pane.plan : null;
  const noteText = current?.note ?? "";
  const noteLeft = NOTE_LEFT_RE.exec(noteText);
  const said = (noteLeft ? noteText.slice(0, noteLeft.index) : noteText).trim();

  const needsYou = asks > 0 || (own === "needs-you" && !line?.fromOpenQuestion);
  const waits = needsYou ? null : current?.status === "blocked" ? catchUpNoteParts(said).doing || said || noteText : active ? null : blocker || toldToDo(pane);

  const doingNow = catchUpNoteParts(said).doing;
  const news = !waits && doingNow && !catchUpIsFiller(doingNow) ? doingNow : null;
  const doing = working ? (plan?.items ?? []).filter((item) => item.state === "active" && (item.active || item.text)) : [];
  let now = once([
    ...doing.map((item, index) => ({ key: "p" + (item.id ?? index), text: bare(item.active || item.text), needles: [item.text, item.active ?? ""].filter(Boolean),
      ...(doing.length === 1 && news && current!.updatedAt > plan!.at ? { detail: bare(news) } : {}) })),
    ...started.map((row) => ({ ...childLine(row), ...(row.status === "needs_you" ? { detail: "Waiting for an answer" } : {}) })),
    // Studio counts the agents in the background too: they have lines above.
    ...(line?.background && !started.length ? [{ key: "background", text: line.background, needles: [] }] : []),
  ]);
  const step = active ? lines.find((entry) => entry.kind === "running" && entry.step) : undefined;
  if (!now.length && active && (news || step)) now = [{ key: "now", text: news ? bare(news) : step!.text, needles: [] }];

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

  const answer = last ? catchUpAnswerState(newest?.line ?? last.answerLine!, false) : null;
  let state: CatchUpStory["state"] = null;
  if (needsYou || waits) state = { tone: "asked", label: "Needs you", since: null, ended: false };
  else if (line?.asleep) state = { tone: "idle", label: "Asleep", since: null, ended: false };
  else if (working) state = { tone: "working", label: "Working", since: (active && line!.since) || null, ended: false };
  else if (last) state = { tone: answer === "failed" ? "failed" : "done", label: CATCH_UP_STATE_LABELS[answer!], since: newest?.at ?? last.doneAt ?? null, ended: true };

  const done = doneLines(pane, children, active);
  // Things that came while the user watches do not turn the list into news.
  const away = since !== null && done.some((entry) => entry.at! > since && entry.at! <= until);
  return {
    ...catchUpTitle(pane, line, tabTitle, renamed),
    state,
    needs: waits ? [needOf(waits)] : [],
    now,
    done,
    fresh: away ? done.filter((entry) => entry.at! > since).length : 0,
    next: { items: once(items.map((text, index) => ({ key: "n" + index, text: bare(text), needles: [text] }))), more: total - items.length },
    asked: history(pane).filter((entry) => entry.kind === "request" && entry.text.trim() && !catchUpTrivialRequest(entry.text))
      .map((entry, index) => ({ key: "q" + index + "." + entry.at, text: lineOf(entry.text).text, at: entry.at, needles: [entry.text] })).reverse(),
  };
}
