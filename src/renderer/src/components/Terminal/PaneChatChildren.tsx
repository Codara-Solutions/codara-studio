import { memo, useEffect, useRef, useState } from "react";
import "./pane-chat-children.css";
import type { PaneChatChild, PaneChatTarget } from "@shared/pane-chat";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import SessionAgentMark from "../session-search/SessionAgentMark";

const labels: Record<PaneChatChild["status"], string> = {
  available: "Available",
  starting: "Starting", working: "Working", needs_you: "Needs you",
  finished: "Finished", failed: "Failed", closed: "Closed",
};

function sameChildren(a?: PaneChatChild[], b?: PaneChatChild[]): boolean {
  return a === b || !!a && !!b && a.length === b.length && a.every((row, i) => {
    const next = b[i];
    return row.id === next.id && row.status === next.status && row.runtime === next.runtime && row.title === next.title &&
      row.summary === next.summary && row.tabId === next.tabId && row.workspace === next.workspace;
  });
}

function PaneChatChildren({ paneId, sessionId, runtime }: PaneChatTarget) {
  const [sessions, setSessions] = useState<PaneChatChild[]>([]);
  const ref = useRef<HTMLDetailsElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const current = await window.spark.paneChat.children({ paneId, sessionId, runtime, summaries: expanded }).catch(() => []);
      if (cancelled) return;
      setSessions(previous => sameChildren(previous, current) ? previous : current);
      if (!current.length) setExpanded(false);
      timer = setTimeout(read, current.length ? 1200 : 2400);
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [paneId, runtime, sessionId, expanded]);
  useEffect(() => {
    if (!expanded) return;
    function leave(event: PointerEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) ref.current.open = false;
    }
    document.addEventListener("pointerdown", leave, true);
    return () => document.removeEventListener("pointerdown", leave, true);
  }, [expanded]);
  if (!sessions.length) return null;
  const active = sessions.filter(row => row.status === "starting" || row.status === "working").length;
  const waiting = sessions.filter(row => row.status === "needs_you").length;
  const failed = sessions.filter(row => row.status === "failed").length;
  return (
    <details className="pane-chat-children" ref={ref} onToggle={event => setExpanded(event.currentTarget.open)}
      onKeyDown={event => {
        if (event.key === "Escape" && event.currentTarget.open) {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }
      }}>
      <summary aria-label={sessions.length + (sessions.length === 1 ? " subagent" : " subagents")}
        title={sessions.map(child => child.title).join("\n")}>
        <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.25" aria-hidden>
          <circle cx="4" cy="3" r="2" /><circle cx="12" cy="8" r="2" /><circle cx="4" cy="13" r="2" />
          <path d="M4 5v6M4 6q0 2 3 2h3" />
        </svg>
        {sessions.length}<span>{sessions.length === 1 ? "subagent" : "subagents"}</span>
        {!!waiting && <b className="needs-you">{waiting} waiting</b>}
      </summary>
      {expanded && <ul>
        <li className="roster-head">Subagents <span>{active} working{failed ? " · " + failed + " failed" : ""}</span></li>
        {(active > 0 || waiting > 0) && <li>Active subagents keep this session awake.</li>}
        {sessions.map(({ id, runtime, title, status, summary, tabId, workspace }) => (
          <li key={id} data-agent-state={status}>
            <SessionAgentMark agent={runtime} size={14} />
            <div>
              <strong>{title}</strong>
              <span className={status === "needs_you" ? "needs-you" : undefined}>
                {SESSION_SEARCH_AGENT_LABEL[runtime]} · {labels[status]}{workspace && " · " + workspace}
              </span>
              {summary && <p>{summary}</p>}
            </div>
            {tabId && <button type="button" aria-label={"Open " + title + " in its tab"}
              onClick={() => window.dispatchEvent(new CustomEvent("spark:focus-tab", { detail: { tabId } }))}>Open</button>}
          </li>
        ))}
      </ul>}
    </details>
  );
}

export default memo(PaneChatChildren);
