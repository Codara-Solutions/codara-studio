import type { AgentSessionStatus } from "@shared/agent-sessions";
import type { PaneChatChild } from "@shared/pane-chat";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import SessionAgentMark from "../session-search/SessionAgentMark";

const labels: Record<AgentSessionStatus, string> = {
  starting: "Starting", working: "Working", needs_you: "Needs you",
  finished: "Finished", failed: "Failed", closed: "Closed",
};

export function sameChildren(a?: PaneChatChild[], b?: PaneChatChild[]): boolean {
  return a === b || !!a && !!b && a.length === b.length && a.every((row, i) => {
    const next = b[i];
    return row.id === next.id && row.status === next.status && row.runtime === next.runtime && row.title === next.title &&
      row.summary === next.summary && row.tabId === next.tabId && row.workspace === next.workspace;
  });
}

export default function PaneChatChildren({ sessions }: { sessions: PaneChatChild[] }) {
  const active = sessions.filter(row => row.status === "starting" || row.status === "working").length;
  const waiting = sessions.filter(row => row.status === "needs_you").length;
  const failed = sessions.filter(row => row.status === "failed").length;
  return (
    <details className="pane-chat-children">
      <summary>
        {sessions.length} delegated {sessions.length === 1 ? "session" : "sessions"}
        {active > 0 && <span> · {active} running</span>}
        {waiting > 0 && <span className="needs-you"> · {waiting} waiting for you</span>}
        {failed > 0 && <span> · {failed} failed</span>}
      </summary>
      <ul>
        {sessions.map(({ id, runtime, title, status, summary, tabId, workspace }) => (
          <li key={id}>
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
      </ul>
    </details>
  );
}
