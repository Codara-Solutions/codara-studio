import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatChild, SessionChatOpening } from "@shared/agent-sessions";
import { getAgentBoardSources } from "../components/agent-board/agentBoardSources";
import { agentEngine } from "../components/chat-engine/agentMemory";
import AgentSteps from "../components/chat-engine/AgentSteps";
import { canContinue } from "../components/chat-engine/continueAgents";
import EngineChat from "../components/chat-engine/EngineChat";
import { AgentMark, Icon } from "../components/chat-engine/icons";
import { useOpenChat } from "../components/chat-engine/openChats";
import { AGENT_STATE, Elapsed } from "../components/chat-engine/rows";
import { CHILD_LABEL, isLive, useChatChildren } from "../components/chat-engine/sessions";
import { agentSince, duration, type ToolItem } from "../components/chat-engine/turns";
import { openSubagent, panelSession, showSubagent, type SubagentView } from "../lib/subagentPanels";
import { ResizeHandle } from "../panels/ResizeHandle";
import "./subagent-panel.css";

/** What the header says and offers, for a session and for an agent's own subagent alike. */
interface Shown {
  title: string;
  runtime?: ChatChild["runtime"];
  model?: string | null;
  effort?: string;
  state?: string;
  needsYou?: boolean;
  running: boolean;
  since?: number;
  endedAt?: number;
  stop?(): Promise<unknown>;
  resume?(): Promise<unknown>;
  asked?: boolean;
}

/** A subagent beside the pane that started it: a session without a tab as its chat, an agent's own as its steps. */
export default function SubagentPanel({ paneId, view, visible, width, min, max, covers, onWidth }: {
  paneId: string;
  view: SubagentView;
  visible: boolean;
  width: number;
  min: number;
  max: number;
  /** No room beside the pane: the panel lies over it. */
  covers: boolean;
  onWidth(width: number, done: boolean): void;
}) {
  const { id, parent, from, native } = view;
  // A session's own subagents are read from its chat, which stays open under them.
  const session = panelSession(view);
  const sessionId = session?.id ?? null;
  const [opened, setOpened] = useState<(SessionChatOpening & { id: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { children, refresh } = useChatChildren(session?.parent ?? null, visible, true);
  const root = useRef<HTMLElement>(null);
  const start = useRef(width);
  const child = children?.find((row) => row.id === sessionId);
  const others = native ? [] : children?.filter((row) => row.id === id || row.panel && row.status !== "closed") ?? [];
  const chat = useOpenChat(native ? parent.paneId : null);
  const item = chat?.items.find((entry): entry is ToolItem => entry.id === id && entry.type === "tool");

  useEffect(() => {
    const before = document.activeElement;
    root.current?.focus({ preventScroll: true });
    return () => { if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    setError(null);
    setBusy(false);
    // The button that led here may be gone, and with it Escape.
    if (document.activeElement === document.body) root.current?.focus({ preventScroll: true });
  }, [id]);
  useEffect(() => {
    if (!sessionId) return;
    let over = false;
    void window.spark.chatStudio.openSession(sessionId).catch(() => "Studio could not open this session.").then((found) => {
      if (over) return;
      if (typeof found === "string") setError(found);
      else setOpened({ ...found, id: sessionId });
    });
    return () => { over = true; };
  }, [sessionId]);
  // Its tab shows it now, wherever it was opened from. One that just came back
  // from its tab is still placed there for a moment.
  const placed = child && !!child.place;
  const untabbed = useRef<string | null>(null);
  useEffect(() => {
    if (placed === false) untabbed.current = sessionId;
    else if (placed && untabbed.current === sessionId) showSubagent(paneId, undefined);
  }, [placed, sessionId, paneId]);

  const openInside = useCallback((next: ToolItem) => {
    if (next.session?.place) getAgentBoardSources().navigate?.({ type: "terminal", ...next.session.place });
    else openSubagent(parent, next.session?.id ?? next.id, { native: !next.session, inside: true });
  }, [parent]);

  const close = () => showSubagent(paneId, undefined);
  const opening = opened?.id === sessionId ? opened : null;
  const actions = chat?.rows.actions;
  const shown: Shown = native ? {
    title: item?.title ?? "Subagent", runtime: item?.agent?.runtime ?? parent.runtime, model: item?.agent?.model, effort: item?.agent?.effort,
    ...(item ? {
      state: AGENT_STATE[item.status], running: item.status === "running", since: agentSince(item), endedAt: item.endedAt,
      ...(actions && item.status === "running" && item.background && chat.rows.canStopBackground ? { stop: () => actions.stopAgents([item]) } : {}),
      ...(actions && canContinue(item) ? chat.rows.asked.has(id) ? { asked: true } : { resume: () => actions.continueAgents([item]) } : {}),
      ...(item.status === "running" && chat?.rows.asking.has(id) ? { state: CHILD_LABEL.needs_you, needsYou: true } : {}),
    } : { running: false }),
  } : {
    title: child?.title ?? opening?.title ?? "Subagent", runtime: child?.runtime ?? opening?.opening.runtime,
    model: child?.model ?? opening?.opening.settings?.model, effort: child ? child.effort : opening?.opening.settings?.effort, running: !!child && isLive(child),
    ...(child ? {
      state: child.stopped ? AGENT_STATE.stopped : CHILD_LABEL[child.status], needsYou: child.status === "needs_you",
      since: child.promptAt, endedAt: child.endedAt,
      ...(child.canStop ? { stop: () => window.spark.chatStudio.stopChild(parent, id).catch(() => "Studio could not stop this agent.").then(setError) } : {}),
      ...(child.stopped ? { resume: () => window.spark.chatStudio.continueChild(parent, id).catch(() => "Studio could not continue this agent.").then(setError) } : {}),
    } : {}),
  };
  const { title, runtime, model, effort, state, running, since, endedAt, stop, resume } = shown;
  const about = runtime && agentEngine(runtime, model, effort);
  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    void action().finally(() => {
      setBusy(false);
      refresh();
    });
  };

  return (
    <aside ref={root} tabIndex={-1} className="subagent-panel" data-covers={covers || undefined} aria-label={"Subagent: " + title}
      style={{ width: covers ? "100%" : width, visibility: visible ? "visible" : "hidden" }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      {!covers && <ResizeHandle orientation="col" ariaLabel="Resize subagent panel" onResizeStart={() => { start.current = width; }}
        onResize={(delta) => onWidth(start.current - delta, false)} onResizeEnd={() => onWidth(width, true)}
        keyboard={{ value: width, min, max, onStep: (delta) => onWidth(width - delta, true) }} />}
      <div className="subagent-panel-body">
        <header>
          {from && <button type="button" aria-label="Back" title="Back" onClick={() => showSubagent(paneId, from)}><Icon name="chevron" size={14} className="is-back" /></button>}
          {runtime && <AgentMark runtime={runtime} />}
          <div>
            {others.length > 1 ? <select aria-label="Subagent" value={id} onChange={(event) => showSubagent(paneId, { ...view, id: event.target.value })}>
              {others.map((row) => <option key={row.id} value={row.id}>{row.title}{row.status === "needs_you" ? " (needs you)" : ""}</option>)}
            </select> : <strong title={title}>{title}</strong>}
            <small>{about}{state && <span data-needs-you={shown.needsYou || undefined}>{about && " · "}{shown.asked ? "Stopped, asked to continue" : state}</span>}
              {since ? running ? <> · <Elapsed since={since} /></> : endedAt && endedAt >= since ? <span> · {duration(endedAt - since)}</span> : null : null}</small>
          </div>
          {stop && <button type="button" className="has-text" aria-label={"Stop " + title} disabled={busy} onClick={() => run(stop)}>{busy ? "Stopping…" : "Stop"}</button>}
          {resume && <button type="button" className="has-text" aria-label={"Continue " + title} title={native ? "Asks the agent to start it again" : undefined}
            disabled={busy} onClick={() => run(resume)}>Continue</button>}
          {!native && opening && <button type="button" aria-label="Open as tab" title="Open as tab" onClick={() => {
            getAgentBoardSources().openChatTab?.(opening.opening, title, id);
            close();
          }}><Icon name="external" size={15} /></button>}
          <button type="button" aria-label="Close panel" title="Close panel (Esc)" onClick={close}><Icon name="close" size={15} /></button>
        </header>
        {error && <p role="alert" className="subagent-panel-error">{error}{child?.answer && !opening && <span>{child.answer}</span>}</p>}
        {native && item && chat && <div className="subagent-panel-chat"><AgentSteps key={id} chat={chat} item={item} visible={visible} open={openInside} /></div>}
        {native && !item && <p className="subagent-panel-note">{chat && !chat.ready || session && !chat && !error ? "Reading the conversation…"
          : !chat ? "Its steps are in the chat that started it. Show that chat to read them."
          : chat.earlier ? "This part of the conversation is not loaded. Load earlier turns in the chat, then open it again."
          : "The chat no longer has this subagent."}</p>}
        {opening && <div className="subagent-panel-chat" hidden={native}>
          <EngineChat key={opening.id} chatId={null} opening={opening.opening} visible={visible} active={visible && !native} draftKey={opening.id} onOpened={refresh}
            saved={opening.saved} live={!!child && isLive(child)}
            onForked={(nativeSessionId) => getAgentBoardSources().openChatTab?.({ ...opening.opening, nativeSessionId }, title)} />
        </div>}
      </div>
    </aside>
  );
}
