import { useEffect, useRef, useState } from "react";
import type { SessionChatOpening } from "@shared/agent-sessions";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { getAgentBoardSources } from "../components/agent-board/agentBoardSources";
import EngineChat from "../components/chat-engine/EngineChat";
import { AgentMark, Icon } from "../components/chat-engine/icons";
import { CHILD_LABEL, useChatChildren } from "../components/chat-engine/sessions";
import { showSubagent, type SubagentView } from "../lib/subagentPanels";
import { ResizeHandle } from "../panels/ResizeHandle";
import "./subagent-panel.css";

/** A subagent that has no tab, in the chat view, beside the pane that started it. */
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
  const { id, parent, from } = view;
  const [shown, setShown] = useState<(SessionChatOpening & { id: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const { children, refresh } = useChatChildren(parent, visible, true);
  const root = useRef<HTMLElement>(null);
  const start = useRef(width);
  const child = children?.find((row) => row.id === id);
  const others = children?.filter((row) => row.id === id || row.panel && row.status !== "closed") ?? [];

  useEffect(() => {
    const before = document.activeElement;
    root.current?.focus({ preventScroll: true });
    return () => { if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    let over = false;
    setError(null);
    setStopping(false);
    void window.spark.chatStudio.openSession(id).catch(() => "Studio could not open this session.").then((found) => {
      if (over) return;
      if (typeof found === "string") setError(found);
      else setShown({ ...found, id });
    });
    return () => { over = true; };
  }, [id]);
  // Its tab shows it now, wherever it was opened from.
  const moved = !!child?.place;
  useEffect(() => { if (moved) showSubagent(paneId, undefined); }, [moved, paneId]);

  const close = () => showSubagent(paneId, undefined);
  const opening = shown?.id === id ? shown : null;
  const runtime = child?.runtime ?? opening?.opening.runtime;
  const title = child?.title ?? opening?.title ?? "Subagent";
  const model = child?.model ?? opening?.opening.settings?.model;
  const about = [runtime && SESSION_SEARCH_AGENT_LABEL[runtime], model !== "default" && model].filter(Boolean).join(" ");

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
            <small>{about}{child && <span data-status={child.status}>{about && " · "}{CHILD_LABEL[child.status]}</span>}</small>
          </div>
          {child?.canStop && <button type="button" aria-label={"Stop " + title} title="Stop" disabled={stopping} onClick={() => {
            setStopping(true);
            void window.spark.chatStudio.stopChild(parent, id).catch(() => "Studio could not stop this agent.").then((refusal) => {
              setError(refusal);
              setStopping(false);
              refresh();
            });
          }}><Icon name="stopped" size={15} /></button>}
          {opening && <button type="button" aria-label="Open as tab" title="Open as tab" onClick={() => {
            getAgentBoardSources().openChatTab?.(opening.opening, title, id);
            close();
          }}><Icon name="external" size={15} /></button>}
          <button type="button" aria-label="Close panel" title="Close panel (Esc)" onClick={close}><Icon name="close" size={15} /></button>
        </header>
        {error && <p role="alert" className="subagent-panel-error">{error}{child?.answer && !opening && <span>{child.answer}</span>}</p>}
        {opening && <div className="subagent-panel-chat">
          <EngineChat key={id} chatId={null} opening={opening.opening} visible={visible} active={visible} draftKey={id} onOpened={refresh}
            onForked={(nativeSessionId) => getAgentBoardSources().openChatTab?.({ ...opening.opening, nativeSessionId }, title)} />
        </div>}
      </div>
    </aside>
  );
}

