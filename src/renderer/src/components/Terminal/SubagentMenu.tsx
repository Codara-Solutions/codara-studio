import { useEffect, useRef, useState, type ReactNode } from "react";
import "./pane-agents.css";
import { agentAtWork, endedAgents, type PaneAgentChild } from "@shared/pane-agent";
import { relativeAge } from "@shared/session-search";
import { agentEngine } from "../chat-engine/agentMemory";
import SessionAgentMark from "../session-search/SessionAgentMark";

const labels: Record<PaneAgentChild["status"], string> = {
  available: "Available",
  starting: "Starting", working: "Working", needs_you: "Needs you",
  finished: "Finished", failed: "Failed", closed: "Closed",
};

function elapsed(start: number, end = Date.now()) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + "m " + seconds % 60 + "s" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
}

function Replies({ read }: { read(): Promise<string[]> }) {
  const [lines, setLines] = useState<string[] | null>(null);
  useEffect(() => {
    let active = true;
    void read().catch(() => []).then(result => { if (active) setLines(result); });
    return () => { active = false; };
  }, []);
  if (!lines) return <p>Reading recent replies…</p>;
  if (!lines.length) return <p>No recent reply available.</p>;
  return <div className="agent-replies">{lines.map((text, index) => <p key={index}>{text}</p>)}</div>;
}

/** The subagents of one agent, over its terminal or under its chat's composer: those at work, and behind one row those that ended. */
export default function SubagentMenu({ rows, icon, className, open, stop, inspect, onToggle }: {
  rows: readonly PaneAgentChild[];
  icon: ReactNode;
  className?: string;
  open(row: PaneAgentChild): void;
  /** Resolves to why it did not, if it did not. */
  stop(row: PaneAgentChild): Promise<string | null | void>;
  /** The latest replies of one of the agent's own that is still loaded. */
  inspect?(row: PaneAgentChild): Promise<string[]>;
  onToggle?(open: boolean): void;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [showEnded, setShowEnded] = useState(false);
  const [inspecting, setInspecting] = useState("");
  const [stopping, setStopping] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [, tick] = useState(0);
  const parent = rows.find(row => row.parent);
  const live = rows.filter(agentAtWork);
  const ended = expanded ? endedAgents(rows) : [];
  const waiting = live.filter(row => row.status === "needs_you").length;
  const count = live.length;
  const word = !count ? "Subagents" : count === 1 ? "subagent" : "subagents";
  const running = expanded && count > 0;

  useEffect(() => {
    if (!expanded) return;
    function leave(event: PointerEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) ref.current.open = false;
    }
    document.addEventListener("pointerdown", leave, true);
    return () => document.removeEventListener("pointerdown", leave, true);
  }, [expanded]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);

  function close() {
    if (!ref.current) return;
    // What opens next gives the focus back here when it closes.
    ref.current.querySelector("summary")?.focus();
    ref.current.open = false;
  }

  function item(row: PaneAgentChild) {
    const { id, runtime, title, status, summary, tabId, workspace, workspaceId, model, effort, panel, startedAt, endedAt, depth, stopped, activity } = row;
    const atWork = agentAtWork(row);
    const at = atWork ? startedAt : endedAt;
    const own = !panel && (atWork || status === "available") && id.startsWith("native-");
    return <li key={id} data-agent-state={status} style={depth ? { marginInlineStart: Math.min(depth, 5) * 14 } : undefined}>
      <SessionAgentMark agent={runtime} size={14} />
      <div>
        <strong>{title}</strong>
        <span>
          {[agentEngine(runtime, model, effort), workspace].filter(Boolean).join(" · ")}
          {" · "}<span className={status === "needs_you" ? "needs-you" : undefined}>{row.parent ? "Parent" : stopped ? "Stopped" : labels[status]}</span>
          {!!at && <time title={new Date(at).toLocaleString()}> · {atWork ? elapsed(at) : relativeAge(at, Date.now())}</time>}
        </span>
        {status === "needs_you" && summary && <p>{summary}</p>}
        {status === "working" && activity && <p className="now" title={activity}>{activity}</p>}
        {inspect && inspecting === id && <Replies read={() => inspect(row)} />}
      </div>
      {own && inspect && <button type="button" aria-expanded={inspecting === id}
        onClick={() => setInspecting(inspecting === id ? "" : id)}>{inspecting === id ? "Hide" : "Inspect"}</button>}
      {(panel || tabId && workspaceId) && <button type="button"
        aria-label={row.parent ? "Return to parent agent" : "Open " + title + (panel ? "" : " in its tab")}
        onClick={() => { close(); open(row); }}>{row.parent ? "Return" : "Open"}</button>}
      {row.canStop && atWork && <button type="button" aria-label={"Stop " + title} disabled={stopping === id} onClick={() => {
        setStopping(id);
        setError(null);
        void stop(row).catch(() => "Studio could not stop this agent.").then(refusal => {
          setStopping("");
          setError(refusal ?? null);
        });
      }}>Stop</button>}
    </li>;
  }

  return (
    <details className="pane-subagents" ref={ref} onToggle={event => {
      const next = event.currentTarget.open;
      setExpanded(next);
      onToggle?.(next);
      setInspecting("");
      setShowEnded(false);
      setError(null);
    }}
      onMouseDown={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key !== "Escape" || !event.currentTarget.open) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      <summary className={className} data-feature-tip="delegate" aria-label={(count ? count + " " : "") + word + (waiting ? ", " + waiting + " waiting for you" : "")}
        title={live.map(row => row.title + " · " + labels[row.status]).join("\n") || "The agents this one started"}>
        {icon}{count || null}<span>{word}</span>
        {!!waiting && <><i className="waiting-dot" /><b className="needs-you">{waiting} waiting</b></>}
      </summary>
      {expanded && <ul className="spark-glass">
        {parent && item(parent)}
        {live.map(item)}
        {!count && <li className="quiet">{ended.length ? "None are running." : "No subagents yet. Ask the agent to start one, for example “ask Codex to check this”."}</li>}
        {!!ended.length && <li>
          <button type="button" className="ended" aria-expanded={showEnded} onClick={() => setShowEnded(value => !value)}>Finished · {ended.length}</button>
        </li>}
        {showEnded && ended.map(item)}
        {error && <li role="alert">{error}</li>}
      </ul>}
    </details>
  );
}
