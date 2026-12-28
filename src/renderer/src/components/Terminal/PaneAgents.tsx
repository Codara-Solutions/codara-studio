import { memo, useEffect, useRef, useState } from "react";
import "./pane-agents.css";
import type { PaneAgentChild, PaneAgentTarget } from "@shared/pane-agent";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { openSubagent } from "../../lib/subagentPanels";
import { DelegateForm } from "./DelegateForm";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import SessionAgentMark from "../session-search/SessionAgentMark";

const labels: Record<PaneAgentChild["status"], string> = {
  available: "Available",
  starting: "Starting", working: "Working", needs_you: "Needs you",
  finished: "Finished", failed: "Failed", closed: "Closed",
};

function liveChild(row: PaneAgentChild): boolean {
  return !row.parent && (row.status === "starting" || row.status === "working" || row.status === "needs_you");
}

function sameChildren(a?: PaneAgentChild[], b?: PaneAgentChild[]): boolean {
  return a === b || !!a && !!b && a.length === b.length && a.every((row, i) => {
    const next = b[i];
    return row.id === next.id && row.parent === next.parent && row.status === next.status && row.runtime === next.runtime && row.title === next.title &&
      row.summary === next.summary && row.tabId === next.tabId && row.workspace === next.workspace &&
      row.paneId === next.paneId && row.workspaceId === next.workspaceId && row.depth === next.depth && row.model === next.model &&
      row.startedAt === next.startedAt && row.endedAt === next.endedAt && row.panel === next.panel;
  });
}

function elapsed(start: number, end = Date.now()) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + "m " + seconds % 60 + "s" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
}

function NativeReply({ target, id }: { target: PaneAgentTarget; id: string }) {
  const [lines, setLines] = useState<string[] | null>(null);
  useEffect(() => {
    let active = true;
    void window.spark.paneAgent.inspectChild(target, id).catch(() => []).then(result => {
      if (active) setLines(result);
    });
    return () => { active = false; };
  }, [target.paneId, target.sessionId, target.runtime, id]);
  if (!lines) return <p>Reading recent replies…</p>;
  if (!lines.length) return <p>No recent reply available.</p>;
  return <div className="agent-replies">{lines.map((text, index) => <p key={index}>{text}</p>)}</div>;
}

function PaneAgents({ paneId, sessionId, runtime }: PaneAgentTarget) {
  const [sessions, setSessions] = useState<PaneAgentChild[]>([]);
  const ref = useRef<HTMLDetailsElement>(null);
  const [menu, setMenu] = useState<"roster" | "empty" | "delegate" | null>(null);
  const expanded = menu !== null;
  const delegating = menu === "delegate" || menu === "empty";
  const [showRecent, setShowRecent] = useState(false);
  const [inspecting, setInspecting] = useState("");
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const current = await window.spark.paneAgent.children({ paneId, sessionId, runtime, summaries: expanded }).catch(() => []);
      if (cancelled) return;
      setSessions(previous => sameChildren(previous, current) ? previous : current);
      // Only an untouched empty form gives way to new arrivals. Closing
      // the last agent must not reopen that form or steal keyboard focus.
      if (expanded && current.some(row => row.parent || liveChild(row))) {
        setMenu(view => view === "empty" ? "roster" : view);
      }
      timer = setTimeout(read, expanded || current.some(liveChild) ? 1200 : 2400);
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [paneId, runtime, sessionId, expanded]);
  useEffect(() => {
    if (!expanded) return;
    function leave(event: PointerEvent) {
      // AnchoredMenu portals the model list to the workbench root.
      if (event.target instanceof Element && event.target.closest(".pane-delegate-models")) return;
      if (ref.current && !ref.current.contains(event.target as Node)) ref.current.open = false;
    }
    document.addEventListener("pointerdown", leave, true);
    return () => document.removeEventListener("pointerdown", leave, true);
  }, [expanded]);
  useEffect(() => {
    if (!expanded) return;
    const timer = setInterval(() => setSessions(rows => rows.some(row => row.startedAt && !row.endedAt) ? [...rows] : rows), 1000);
    return () => clearInterval(timer);
  }, [expanded]);
  const parent = sessions.find(row => row.parent);
  const live = sessions.filter(liveChild);
  const recent = sessions.filter(row => !row.parent && !liveChild(row) && row.status !== "closed");
  const count = live.length;
  const roster = parent ? [parent, ...live] : live;
  useEffect(() => {
    if (!recent.length) setShowRecent(false);
    if (menu === "roster" && !count && !parent && !(showRecent && recent.length) && ref.current) ref.current.open = false;
  }, [menu, count, parent, showRecent, recent.length]);
  const label = count ? count + (count === 1 ? " subagent" : " subagents") : parent ? "Parent agent" : "Delegate";
  function show(id: string) {
    openSubagent({ paneId, sessionId, runtime }, id);
    if (ref.current) ref.current.open = false;
  }
  async function visit(id: string) {
    const roster = await window.spark.paneAgent.children({ paneId, sessionId, runtime }).catch(() => []);
    const row = roster.find(child => child.id === id);
    if (row?.workspaceId && row.tabId && row.paneId && ref.current?.open) {
      getAgentBoardSources().navigate?.({ type: "terminal", workspaceId: row.workspaceId, tabId: row.tabId, paneId: row.paneId });
    }
  }
  const waiting = live.filter(row => row.status === "needs_you").length;
  const active = count - waiting;
  return (
    <details className="pane-delegates" ref={ref} onToggle={event => {
      setMenu(event.currentTarget.open ? (roster.length ? "roster" : "empty") : null);
      setInspecting("");
      setShowRecent(false);
    }}
      onMouseDown={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === "Escape" && event.currentTarget.open) {
          if (event.currentTarget.querySelector('.automation-model-trigger[aria-expanded="true"]')) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }
      }}>
      <summary data-feature-tip="delegate" aria-label={label} title={roster.map(row => row.title + " · " + (row.parent ? "Parent" : labels[row.status])).join("\n") || label}>
        <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.25" aria-hidden>
          <circle cx="4" cy="3" r="2" /><circle cx="12" cy="8" r="2" /><circle cx="4" cy="13" r="2" />
          <path d="M4 5v6M4 6q0 2 3 2h3" />
        </svg>
        {count || null}<span>{count ? count === 1 ? "subagent" : "subagents" : label}</span>
        {!!waiting && <><i className="waiting-dot" /><b className="needs-you">{waiting} waiting</b></>}
      </summary>
      {expanded && <ul className="spark-glass">
        <li className="roster-head">{delegating ? "Delegate task" : "Agents"}
          {!delegating && <><span>{[active && active + " working", waiting && waiting + " waiting"].filter(Boolean).join(" · ")}</span>
            <button type="button" onClick={() => setMenu("delegate")}>Delegate</button></>}
        </li>
        {!delegating && (active > 0 || waiting > 0) && <li>Active subagents keep this session awake.</li>}
        {delegating && <DelegateForm target={{ paneId, sessionId, runtime }} onEdit={() => setMenu("delegate")} close={() => {
          if (ref.current) ref.current.open = false;
        }} />}
        {!!recent.length && <li>
          <button type="button" aria-expanded={showRecent} onClick={() => setShowRecent(value => !value)}>
            {showRecent ? "Hide recent tasks" : "Recent tasks"}
          </button>
        </li>}
        {(showRecent ? [...roster, ...recent] : roster).map(({ id, runtime, title, status, summary, tabId, workspace, workspaceId, model, panel,
          startedAt, endedAt, depth, parent }) => (
          <li key={id} data-agent-state={status} style={depth ? { marginInlineStart: Math.min(depth, 5) * 14 } : undefined}>
            <SessionAgentMark agent={runtime} size={14} />
            <div>
              <strong>{title}</strong>
              <span className={status === "needs_you" ? "needs-you" : undefined}>
                {SESSION_SEARCH_AGENT_LABEL[runtime]} · {parent ? "Parent" : labels[status]}
                {id.startsWith("native-") ? " · Native" : tabId && !parent ? " · Studio tab" : null}
                {workspace && " · " + workspace}
                {startedAt && <time title={new Date(startedAt).toLocaleString()}> · {elapsed(startedAt, endedAt)}</time>}
              </span>
              {model && <p>{model}</p>}
              {summary && <p>{summary}</p>}
              {inspecting === id && <NativeReply target={{ paneId, runtime, sessionId }} id={id.slice(7)} />}
            </div>
            {id.startsWith("native-") && <button type="button" aria-expanded={inspecting === id}
              onClick={() => setInspecting(inspecting === id ? "" : id)}>{inspecting === id ? "Hide" : "Inspect"}</button>}
            {panel && (status === "finished" || status === "failed") && <button type="button" aria-label={"Close " + title}
              onClick={() => void window.spark.chatStudio.closeSession(id).then(refusal => { if (!refusal) setSessions(rows => rows.filter(row => row.id !== id)); }, () => {})}>Close</button>}
            {panel && <button type="button" aria-label={"Open " + title} onClick={() => show(id)}>Open</button>}
            {tabId && workspaceId && <button type="button" aria-label={parent ? "Return to parent agent" : "Open " + title + " in its tab"}
              onClick={() => visit(id)}>{parent ? "Return" : "Open"}</button>}
          </li>
        ))}
      </ul>}
    </details>
  );
}

export default memo(PaneAgents);
