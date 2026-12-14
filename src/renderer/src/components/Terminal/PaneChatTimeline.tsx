import React, { useEffect, useState } from "react";
import { COMPACTING_CONTEXT, type PaneChatSnapshot, type PaneChatStep } from "@shared/pane-chat";
import type { SessionTranscriptMessage } from "@shared/session-search";
import { sessionResults } from "@shared/session-results";
import CopyMessageControl from "../chat/CopyMessageControl";
import { MarkdownWorkspaceContext } from "../chat/Markdown";
import ResultsButton from "../catch-up/ResultsButton";
import PaneChatFiles from "./PaneChatFiles";
import "./pane-chat-timeline.css";

const paths = {
  compact: "M3 3h14M3 17h14M10 4v4m-3-3 3 3 3-3M10 16v-4m-3 3 3-3 3 3",
  command: "m3 5 5 5-5 5m7 0h7",
  read: "M4 2h8l4 4v12H4z M11 2v5h5M7 10h6m-6 4h4",
  search: "M15 8.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Zm-2 5 5 5",
  edit: "m3 13 11-11 4 4L7 17l-5 1zM11 5l4 4",
  tool: "M18 6a5 5 0 0 1-6.5 6.5L6 18a2.8 2.8 0 0 1-4-4l5.5-5.5A5 5 0 0 1 14 2l-3.5 3.5L14 9z",
  message: "M3 3h14v11H8l-5 4zM7 7h6m-6 3h3",
};

export function ActivityIcon({ kind }: { kind: keyof typeof paths }) {
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.45" aria-hidden="true"><path d={paths[kind]} /></svg>;
}

const activities = {
  compact: "compacted context", command: "ran commands", read: "read files",
  edit: "edited files", search: "searched", tool: "used tools",
};

function workSummary(steps: PaneChatStep[]) {
  const kinds = new Set(steps.filter(step => step.status !== "error").map(step => step.kind));
  const text = [...kinds].map(kind => activities[kind]).join(", ") || "Activity details";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function duration(ms: number, precise = false) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return (precise ? (Math.max(0, ms) / 1000).toFixed(1) : seconds) + "s";
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + "m " + seconds % 60 + "s" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
}

export function Elapsed({ start, precise }: { start: number; precise?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="chat-elapsed" aria-live="off">{!precise && now - start < 1000 ? "<1s" : duration(now - start, precise)}</span>;
}

function repeats(step: PaneChatStep, next: PaneChatStep) {
  return !step.output && !next.output && step.status === next.status && (step.status === "done" || step.status === "unknown") &&
    step.kind === next.kind && step.title === next.title && step.detail === next.detail && step.after === next.after;
}

const Step = React.memo(function Step({ step, live, count }: { step: PaneChatStep; live: boolean; count: number }) {
  const [open, setOpen] = useState(false);
  const title = [step.title, step.detail].filter(Boolean).join(" ");
  const running = live && step.status === "running";
  const error = step.status === "error";
  const output = step.output?.trim() !== title ? step.output : undefined;
  const summary = <>
    <ActivityIcon kind={step.kind} />
    <span className="chat-step-text">{step.title}{step.detail && <span> {step.detail}</span>}</span>
    {count > 1 && <span className="chat-step-count">×{count}</span>}
    {error && <span className="chat-step-error">Failed</span>}
    {running && <span className="chat-step-running">Running</span>}
    {count === 1 && step.durationMs != null && step.durationMs >= 100 &&
      <span className="chat-elapsed">{duration(step.durationMs, true)}</span>}
  </>;
  if (!output) return <div className="chat-step-label" title={title}>{summary}</div>;
  return <div className="chat-step">
    <button type="button" className="chat-step-title" onClick={() => setOpen(!open)} aria-expanded={open} title={title}>
      {summary}
      <span className="chat-step-more" aria-hidden="true" />
    </button>
    {open && <div className="chat-step-detail">
      <CopyMessageControl text={output} />
      <pre>{output}</pre>
    </div>}
  </div>;
});

interface Props {
  paneId?: string;
  messages: SessionTranscriptMessage[];
  turns: PaneChatSnapshot["turns"];
  live: boolean;
  visible?: boolean;
  offset?: number;
  start?: number;
  activity?: string | null;
  onDraft?: (text: string) => void;
  renderMessage(message: SessionTranscriptMessage, index: number): React.ReactNode;
}

export function Working({ start, activity }: Pick<Props, "start" | "activity">) {
  const compacting = activity === COMPACTING_CONTEXT;
  return <div className="chat-working">
    <div className="chat-work-heading" role="status">
      {compacting ? COMPACTING_CONTEXT
        : <>Working{start ? <> for <Elapsed start={start} /></> : "…"}</>}
    </div>
    {activity && !compacting && <div className="chat-step-current"><ActivityIcon kind="tool" />{activity}</div>}
  </div>;
}

export default function PaneChatTimeline({ paneId, messages, turns, live, visible = true, offset = 0, activity, start, onDraft, renderMessage }: Props) {
  const cwd = React.useContext(MarkdownWorkspaceContext);
  const groups = React.useMemo(() => sessionResults(messages, turns), [messages, turns]);
  const byIndex = new Map(turns?.map(turn => [turn.index, turn]));
  const rows: React.ReactNode[] = [];
  for (let i = 0; i < messages.length;) {
    const user = messages[i];
    rows.push(renderMessage(user, i));
    if (user.role !== "user") { i++; continue; }
    const turn = byIndex.get(i);
    const steps = turn?.steps ?? [];
    let end = i + 1;
    while (messages[end]?.role === "assistant") end++;
    const active = live && end === messages.length;
    const final = end - 1;
    const first = i + 1;
    const key = offset + i + ":" + user.at;
    if (!active && (end > first || steps.length)) {
      rows.push(<div className="chat-activity" key={"activity:" + key}>Activity</div>);
    }
    const work: React.ReactNode[] = [];
    let cursor = 0;
    let grouped = 0;
    const last = steps.at(-1);
    const compacting = active && (activity === COMPACTING_CONTEXT || last?.kind === "compact" && last.status === "running");
    for (let j = i; j < end; j++) {
      if (j === first && (j < final || active)) rows.push(renderMessage(messages[j], j));
      else if (j > i && (j < final || active)) work.push(
        <div className="chat-step-message" key={"note:" + (offset + j)}>
          <ActivityIcon kind="message" />{renderMessage(messages[j], j)}
        </div>
      );
      while (cursor < steps.length && (steps[cursor].after ?? i) <= j) {
        const from = cursor;
        const step = steps[cursor++];
        if (compacting && step === last && step.kind === "compact" && step.status === "running") continue;
        while (cursor < steps.length && repeats(step, steps[cursor])) cursor++;
        grouped += cursor - from - 1;
        work.push(<Step key={"step:" + step.id} step={step} live={active} count={cursor - from} />);
      }
    }
    const ended = messages[final].at;
    const elapsed = ended && user.at && ended - user.at >= 1000 ? duration(ended - user.at) : null;
    const count = work.length;
    const total = count + grouped;
    const label = total + (total === 1 ? " step" : " steps");
    const failed = steps.filter(s => s.status === "error").length;
    if (active) {
      rows.push(<div className="chat-work" key={"live" + key}>
        {visible && <Working start={start || user.at || undefined}
          activity={compacting ? COMPACTING_CONTEXT : steps.length ? null : activity} />}
        {count > 5 && <details className="chat-work-fold" key="earlier">
          <summary>{count - 4} earlier steps</summary>{work.slice(0, -4)}
        </details>}
        {count > 5 ? work.slice(-4) : work}
        {compacting && <div className="chat-step-current">
          <ActivityIcon kind="compact" />Summarizing earlier messages to make room.
        </div>}
      </div>);
    } else {
      if (count) rows.push(<details className="chat-work chat-work-fold" key={"past" + key}>
        <summary>
          <ActivityIcon kind={steps[0]?.kind ?? "message"} />
          <span>{steps.length ? workSummary(steps) : "Progress updates"}</span>
          <span className="chat-work-count">{label}{elapsed && " · " + elapsed}</span>
          {failed > 0 && <span className="chat-step-error">{failed} failed</span>}
        </summary>
        <div className="chat-work-list">{work}</div>
      </details>);
      if (final > i) rows.push(renderMessage(messages[final], final));
    }
    const group = groups.find(row => row.index === i && row.items.some(item =>
      item.kind === "image" || item.kind === "report" ||
      (item.kind === "file" && !turn?.files?.some(file => file.path === item.text))));
    if (!active && (turn?.files?.length || group)) rows.push(
      <PaneChatFiles key={"files" + key} files={turn?.files ?? []} onDraft={onDraft}>
        {group && <ResultsButton paneId={paneId} groups={groups} group={group} cwd={cwd} />}
      </PaneChatFiles>
    );
    i = end;
  }
  return <>{rows}</>;
}
