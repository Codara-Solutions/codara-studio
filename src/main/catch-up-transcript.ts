import { createHash } from "node:crypto";
import { applyCatchUpPrompt, catchUpExternalQuestion, FINISHED_MAX, type CatchUpHighlight, type CatchUpPane } from "@shared/catch-up";
import { catchUpAnswerBrief, catchUpRequest, catchUpSentences } from "@shared/catch-up-brief";
import { catchUpStatement } from "@shared/catch-up-statement";
import { sessionResults } from "@shared/session-results";
import { applyCatchUpAsk, catchUpAskedAt, catchUpIsOwnPrompt } from "@shared/catch-up-asked";
import { foldAgentRuns } from "./pane-agent-runs";
import { foldPlan } from "./pane-plan";
import type { IndexedMessage } from "./session-search/transcript-parsers";
import type { PaneTranscript } from "./pane-transcript";

const LINES_MAX = 40;
/** How many of the newest keep their points. */
const DETAILED = 16;
const mark = (m: IndexedMessage) => m.at + ":" + m.role[0] + ":" +
  createHash("sha256").update(m.text).digest("base64url").slice(0, 16);

// Keep a bounded fingerprint of what actually reached the transcript. A hook
// can beat the file write, and a clipped tail cannot prove a turn disappeared.
function rewindAt(pane: CatchUpPane, transcript: PaneTranscript, ids: string[], oldest: number): number {
  const prior = pane.transcriptMarks;
  const active = new Set(ids);
  let cut = Infinity;
  if (transcript.complete && prior) {
    for (const id of prior) {
      const at = Number(id.split(":")[0]);
      if (at > oldest && !active.has(id)) cut = Math.min(cut, at);
    }
  }
  for (const message of transcript.removed) {
    const at = message.at;
    if (!at || at <= oldest) continue;
    const id = mark(message);
    if (active.has(id)) continue;
    // Explicit rollback records also cover a prompt undone before the next
    // refresh. Old rollback markers in an append-only log must not fire twice.
    if (prior?.includes(id)) {
      cut = Math.min(cut, at);
    } else if (message.role === "user") {
      const text = message.text.trim();
      const awaiting = pane.asked?.some((q) => q.at <= at + 5000 && q.lastAt >= at - 5000 && q.text.split("\n\n").includes(text));
      if (awaiting && !transcript.messages.some((m) => m.role === "user" && m.text.trim() === text)) cut = Math.min(cut, at);
    }
  }
  return cut;
}

// Native reports close turns and own the questions. This index can advance
// several times inside one turn without answering a question or ending work.
function highlightsFor(tail: IndexedMessage[]): CatchUpHighlight[] {
  const lines: CatchUpHighlight[] = [];
  let request = "";
  for (const { role, text, at } of tail) {
    if (!at) continue;
    if (role === "user") {
      if (!catchUpIsOwnPrompt(text)) continue;
      request = text;
      const { points, text: ask } = catchUpRequest(text);
      if (ask) lines.push({ kind: "request", text: ask, at, ...(points.length ? { points } : {}) });
      continue;
    }
    const brief = catchUpAnswerBrief(text.slice(0, 6000), request);
    if (!brief) continue;
    const { points, ...said } = brief;
    lines.push({ kind: "update", at, ...said, ...(points.length ? { points } : {}) });
  }
  return lines;
}

export function projectTranscript(
  before: CatchUpPane | undefined,
  transcript: PaneTranscript,
  empty: (at: number) => CatchUpPane,
  answer: (pane: CatchUpPane, text: string, at: number) => CatchUpPane,
  oldest: number,
  append: boolean,
): { pane: CatchUpPane; rewind: boolean; visible: boolean } | null {
  const recent = transcript.messages.filter((m) => m.at && m.at > oldest && m.text.trim());
  const ids = recent.map(mark);
  const cut = before ? rewindAt(before, transcript, ids, oldest) : Infinity;
  const rewind = Number.isFinite(cut);
  const observed = ids.slice(-40);
  const marks = transcript.complete || rewind || !before?.transcriptMarks ? observed
    : [...new Set([...before.transcriptMarks, ...observed])].slice(-40);
  const since = before && !rewind ? Math.max(before.updatedAt, catchUpAskedAt(before)) : oldest;
  let next = rewind ? undefined : before;
  const tail = recent.slice(-40);
  if (before && rewind) {
    const floor = Math.min(cut, tail[0]?.at ?? cut);
    next = empty(floor);
    next.sessionSince = before.sessionSince;
    // Keep notes older than a clipped replay window, including questions
    // whose only reply was in the turn that just disappeared.
    next.questions = before.questions.filter((q) => q.lastAt < floor).map((q) =>
      q.answeredAt !== undefined && q.answeredAt >= cut ? { ...q, answeredAt: undefined } : q);
    next.closed = before.closed?.filter((q) => q.lastAt < floor);
    next.finished = before.finished.filter((item) => item.at < floor);
    next.asked = before.asked?.filter((q) => (q.doneAt ?? q.lastAt) < floor);
    next.notes = before.notes?.filter((note) => note.at < cut);
  }
  if (rewind || append || !before) {
    for (const [index, m] of tail.entries()) {
      if (!m.at || m.at <= since) continue;
      if (m.role === "assistant" && tail[index + 1]?.role === "assistant") continue;
      next ??= empty(m.at);
      if (m.role === "user") {
        const asked = applyCatchUpAsk(next, { prompt: m.text, at: m.at, sessionId: next.sessionId, typed: true });
        if (asked !== next) next = applyCatchUpPrompt(asked, m.at);
      } else {
        next = answer(next, m.text, m.at);
      }
    }
  }
  if (before && rewind && next) {
    // Replay the surviving turns so an unsent reply can reopen the question
    // it had answered. Preserve explicit acknowledgements of surviving notes.
    next.asked = next.asked?.filter((q) => q.lastAt >= cut ||
      before.asked?.some((prior) => prior.at === q.at || prior.text === q.text || prior.text.startsWith(q.text + "\n\n"))) ?? [];
    const old = before.questions.concat(before.closed ?? []);
    next.questions = next.questions.map((q) => {
      const match = old.find((prev) => prev.key === q.key && prev.firstAt < cut && q.firstAt < cut);
      return match ? { ...q, seenAt: match.seenAt, gotItAt: match.gotItAt, explainAt: match.explainAt } : q;
    });
    next.finished = [...before.finished.filter((item) => item.at < cut), ...next.finished.filter((item) => item.at >= cut)].slice(-FINISHED_MAX);
    next.acks = before.acks?.filter((item) => item.at !== undefined && item.at < cut);
    next.gotItAt = before.gotItAt;
    if (before.pin && before.pin.at < cut) next.pin = before.pin;
  }
  if (!next) return null;
  // Old snapshots sometimes recorded the prompt again at the exact instant
  // Codex finished. Repair only a pair confirmed by the original turn.
  if (next.runtime === "codex" && next.asked?.some((q) => q.prompts === 2 && q.lastAt === q.doneAt)) {
    const asked = next.asked.map((q) => {
      if (q.prompts !== 2 || q.lastAt !== q.doneAt || q.lastAt <= q.at) return q;
      const i = recent.findIndex((m) => m.at === q.at && m.role === "user");
      if (i < 0) return q;
      const text = recent[i].text.trim();
      const replies = recent.slice(i + 1).filter((m) => m.at && m.at <= q.lastAt);
      if (q.text !== text + "\n\n" + text || !replies.length || replies.some((m) => m.role !== "assistant")) return q;
      return { ...q, text, lastAt: q.at, prompts: 1 };
    });
    if (asked.some((entry, index) => entry !== next?.asked?.[index])) next = { ...next, asked };
  }
  const turnChanged = next !== before;
  // An old hook can have saved the last bullet of a third-party checklist
  // as a question. Only repair an exact, single occurrence when we have
  // its source turn. A clipped tail alone cannot clear an open decision.
  if (next.questions.length) {
    const questions = next.questions.filter(q =>
      q.asked !== 1 || q.body || q.answeredAt !== undefined || q.gotItAt !== undefined ||
      !tail.some(m => m.role === "assistant" && m.at !== null && Math.abs(m.at - q.lastAt) <= 2_000 &&
        m.text.length <= 6_000 && catchUpExternalQuestion(m.text) === q.text));
    if (questions.length !== next.questions.length) next = { ...next, questions };
  }
  const visible = next !== before;
  const unchanged = JSON.stringify(before?.transcriptMarks ?? []) === JSON.stringify(marks);
  const earlier = !transcript.complete && !rewind
    ? before?.results?.filter(group => group.at && group.at > oldest && group.at < (recent[0]?.at ?? Infinity)) ?? [] : [];
  const active = sessionResults(transcript.messages, transcript.turns).filter(group => group.at && group.at > oldest);
  const results = [...earlier, ...active].slice(-8).map((group, index) => ({ ...group, index }));
  const resultsChanged = JSON.stringify(before?.results ?? []) !== JSON.stringify(results);
  // A clipped read starts after some tasks were named: keep their words.
  const known = transcript.complete || rewind ? undefined : before;
  const plan = foldPlan(known?.plan, transcript.plan ?? []);
  const agents = foldAgentRuns(known?.agents, transcript.agents ?? []);
  const planChanged = JSON.stringify([before?.plan, before?.agents]) !== JSON.stringify([plan, agents]);
  if (!visible && unchanged && before?.highlights && !rewind && !resultsChanged && !planChanged) return null;
  // A clipped read can lose the start of a turn while tools fill the log.
  const prefix = !transcript.complete && !rewind
    ? before?.highlights?.filter((line) => line.at < (tail[0]?.at ?? Infinity)) ?? [] : [];
  // A long turn can push its own request out of the tail: the brief keeps it.
  const asked = tail.some((m) => m.role === "user") ? undefined : [...recent].reverse().find((m) => m.role === "user" && catchUpIsOwnPrompt(m.text));
  const lines = [...prefix.filter((line) => line.at !== asked?.at), ...highlightsFor(asked ? [asked, ...tail] : tail)];
  const opening = lines.map((line) => line.kind).lastIndexOf("request");
  const kept = opening >= 0 && opening < lines.length - LINES_MAX ? [lines[opening], ...lines.slice(1 - LINES_MAX)] : lines.slice(-LINES_MAX);
  // Older entries show as one line each, so only the newest keep their points,
  // but for a message whose opening names nothing: its line comes from them.
  const highlights = kept.map(({ points, ...line }, index) =>
    (points && (index >= kept.length - DETAILED || line.at === lines[opening]?.at) ? { ...line, points }
      : points && line.kind === "update" && !catchUpSentences(line.text).some((sentence) => catchUpStatement(sentence)?.weak === false) ? { ...line, points: points.slice(0, 3) }
        : line));
  const changed = JSON.stringify(before?.highlights ?? []) !== JSON.stringify(highlights);
  return { pane: { ...next, transcriptMarks: marks, highlights, results, plan, agents, ...(turnChanged ? { running: [] } : {}) },
    rewind, visible: visible || changed || resultsChanged || planChanged };
}
