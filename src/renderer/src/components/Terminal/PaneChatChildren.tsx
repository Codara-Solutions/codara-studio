import { memo, useEffect, useRef, useState } from "react";
import "./pane-chat-children.css";
import type { PaneChatChild, PaneChatTarget } from "@shared/pane-chat";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { AGENT_SESSION_BRIEF_MAX_CHARS, AGENT_SESSION_RUNTIMES } from "@shared/agent-sessions";
import { harnessEfforts } from "@shared/automation-harness";
import { EFFORT_LABELS } from "@shared/chat-models";
import type { AgentEffortLevel } from "@shared/types";
import { DelegateModelPicker, useDelegateModels } from "./DelegateModelPicker";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import { useInstalledAgentTools } from "../agent-cli-updates/useInstalledAgentTools";
import SessionAgentMark from "../session-search/SessionAgentMark";

const labels: Record<PaneChatChild["status"], string> = {
  available: "Available",
  starting: "Starting", working: "Working", needs_you: "Needs you",
  finished: "Finished", failed: "Failed", closed: "Closed",
};

function liveChild(row: PaneChatChild): boolean {
  return !row.parent && (row.status === "starting" || row.status === "working" || row.status === "needs_you");
}

function sameChildren(a?: PaneChatChild[], b?: PaneChatChild[]): boolean {
  return a === b || !!a && !!b && a.length === b.length && a.every((row, i) => {
    const next = b[i];
    return row.id === next.id && row.parent === next.parent && row.status === next.status && row.runtime === next.runtime && row.title === next.title &&
      row.summary === next.summary && row.tabId === next.tabId && row.workspace === next.workspace &&
      row.paneId === next.paneId && row.workspaceId === next.workspaceId && row.depth === next.depth && row.model === next.model &&
      row.startedAt === next.startedAt && row.endedAt === next.endedAt;
  });
}

function elapsed(start: number, end = Date.now()) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + "m " + seconds % 60 + "s" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
}

function NativeReply({ target, id }: { target: PaneChatTarget; id: string }) {
  const [lines, setLines] = useState<string[] | null>(null);
  useEffect(() => {
    let active = true;
    void window.spark.paneChat.inspectChild(target, id).catch(() => []).then(result => {
      if (active) setLines(result);
    });
    return () => { active = false; };
  }, [target.paneId, target.sessionId, target.runtime, id]);
  if (!lines) return <p>Reading recent replies…</p>;
  if (!lines.length) return <p>No recent reply available.</p>;
  return <div className="agent-replies">{lines.map((text, index) => <p key={index}>{text}</p>)}</div>;
}

function Delegate({ target, onEdit, close }: { target: PaneChatTarget; onEdit(): void; close(): void }) {
  const [runtime, setRuntime] = useState(target.runtime);
  const installed = useInstalledAgentTools(true);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<AgentEffortLevel | "">("");
  const catalog = useDelegateModels(runtime);
  const selected = catalog.models.find(row => row.id === (model || catalog.defaultModel));
  const needsCatalog = runtime === "pi" || runtime === "omp";
  const efforts = selected?.efforts ?? (needsCatalog ? [] : harnessEfforts(runtime));
  const defaultEffort = catalog.defaultEffort && efforts.includes(catalog.defaultEffort) ? catalog.defaultEffort : "";
  const unavailable = needsCatalog && !!model && !selected;
  const [brief, setBrief] = useState("");
  const [identity, setIdentity] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void window.spark.paneChat.delegateIdentity(target).catch(() => null).then(id => {
      if (!active) return;
      if (id) setIdentity(id);
      else setError("Studio couldn’t verify this conversation. Check Terminal and reopen Delegate.");
    });
    return () => { active = false; };
  }, [target.paneId, target.runtime, target.sessionId]);
  const ready = !!identity && !!brief.trim() && !busy && !unavailable;
  async function launch() {
    if (!ready || !identity) return;
    setBusy(true);
    setError("");
    const refusal = await window.spark.paneChat.delegate({
      target, identity, runtime, model: model || undefined, brief,
      effort: effort && efforts.includes(effort) ? effort : undefined,
    }).catch(() => "Check the open tabs before trying again.");
    setBusy(false);
    if (refusal) setError(refusal);
    else close();
  }
  return <li className="delegate-form" onChange={onEdit}>
    <div>
      <label>Agent
        <select value={runtime} onChange={event => {
          setRuntime(event.target.value as typeof runtime);
          setModel("");
          setEffort("");
        }} disabled={busy}>
          {AGENT_SESSION_RUNTIMES.filter(id => id !== "omp" || id === target.runtime || installed?.includes(id)).map(id => <option value={id} key={id}>{SESSION_SEARCH_AGENT_LABEL[id]}</option>)}
        </select>
      </label>
      <label>Model
        <DelegateModelPicker key={catalog.pinned ? "pinned" : runtime} runtime={runtime} model={model} selected={selected}
          defaultModel={catalog.defaultModel}
          models={catalog.models} disabled={busy || (catalog.pinned && !model)}
          onSelect={id => { onEdit(); setModel(id); setEffort(""); }} />
      </label>
      {(catalog.status || unavailable) && <p role="status">
        {catalog.status || "Model unavailable. Choose another model or reset it."}
        {catalog.refresh && <button type="button" onClick={catalog.refresh}>Retry</button>}
      </p>}
      {!!efforts.length && <label>Effort
        <select value={effort && efforts.includes(effort) ? effort : defaultEffort}
          onChange={event => setEffort(event.target.value === defaultEffort ? "" : event.target.value as typeof effort)} disabled={busy}>
          {!defaultEffort && <option value="">Choose effort</option>}
          {efforts.map(level => <option key={level} value={level}>{EFFORT_LABELS[level]}</option>)}
        </select>
      </label>}
      <textarea autoFocus aria-label="Task for the agent" placeholder="What should this agent do?" value={brief} rows={3}
        maxLength={AGENT_SESSION_BRIEF_MAX_CHARS} onChange={event => setBrief(event.target.value)} disabled={busy} />
      <p>Opens a tab in this workspace. Results go to the {SESSION_SEARCH_AGENT_LABEL[target.runtime]} parent’s inbox.</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={close} disabled={busy}>Cancel</button>
        <button type="button" disabled={!ready} onClick={launch}>
          {busy ? "Starting…" : "Start " + SESSION_SEARCH_AGENT_LABEL[runtime]}
        </button>
      </footer>
    </div>
  </li>;
}

function PaneChatChildren({ paneId, sessionId, runtime, chat }: PaneChatTarget & { chat?: boolean }) {
  const [sessions, setSessions] = useState<PaneChatChild[]>([]);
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
      const current = await window.spark.paneChat.children({ paneId, sessionId, runtime, summaries: expanded }).catch(() => []);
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
  async function visit(id: string) {
    const roster = await window.spark.paneChat.children({ paneId, sessionId, runtime }).catch(() => []);
    const row = roster.find(child => child.id === id);
    if (row?.workspaceId && row.tabId && row.paneId && ref.current?.open) {
      getAgentBoardSources().navigate?.({ type: "terminal", workspaceId: row.workspaceId, tabId: row.tabId, paneId: row.paneId });
    }
  }
  const waiting = live.filter(row => row.status === "needs_you").length;
  const active = count - waiting;
  const current = chat ? live.find(row => row.status === "needs_you") ?? live[0] : null;
  return (
    <details className={"pane-delegates" + (count ? " pane-chat-children" : "")} ref={ref} onToggle={event => {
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
      <summary aria-label={label} aria-description={current ? current.title + " · " + labels[current.status] : undefined}
        title={roster.map(row => row.title + " · " + (row.parent ? "Parent" : labels[row.status])).join("\n") || label}>
        <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.25" aria-hidden>
          <circle cx="4" cy="3" r="2" /><circle cx="12" cy="8" r="2" /><circle cx="4" cy="13" r="2" />
          <path d="M4 5v6M4 6q0 2 3 2h3" />
        </svg>
        {current ? <>
          <span className="pane-agent-name">{current.title}</span>
          <span className="pane-agent-state" data-state={current.status}>{labels[current.status]}</span>
          {count > 1 && <span>+{count - 1}</span>}
        </> : <>
          {count || null}<span>{count ? count === 1 ? "subagent" : "subagents" : label}</span>
          {!!waiting && <b className="needs-you">{waiting} waiting</b>}
        </>}
      </summary>
      {expanded && <ul className={chat ? "spark-glass--strong spark-overlay-surface" : "spark-glass"}>
        <li className="roster-head">{delegating ? "Delegate task" : "Agents"}
          {!delegating && <><span>{[active && active + " working", waiting && waiting + " waiting"].filter(Boolean).join(" · ")}</span>
            <button type="button" onClick={() => setMenu("delegate")}>Delegate</button></>}
        </li>
        {!delegating && (active > 0 || waiting > 0) && <li>Active subagents keep this session awake.</li>}
        {delegating && <Delegate target={{ paneId, sessionId, runtime }} onEdit={() => setMenu("delegate")} close={() => {
          if (ref.current) ref.current.open = false;
        }} />}
        {!!recent.length && <li>
          <button type="button" aria-expanded={showRecent} onClick={() => setShowRecent(value => !value)}>
            {showRecent ? "Hide recent tasks" : "Recent tasks"}
          </button>
        </li>}
        {(showRecent ? [...roster, ...recent] : roster).map(({ id, runtime, title, status, summary, tabId, workspace, workspaceId, model,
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
            {tabId && workspaceId && <button type="button" aria-label={parent ? "Return to parent agent" : "Open " + title + " in its tab"}
              onClick={() => visit(id)}>{parent ? "Return" : "Open"}</button>}
          </li>
        ))}
      </ul>}
    </details>
  );
}

export default memo(PaneChatChildren);
