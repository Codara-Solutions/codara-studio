import { useState } from "react";
import type { ChatChild } from "@shared/agent-sessions";
import { SESSION_SEARCH_AGENT_LABEL } from "@shared/session-search";
import { AgentMark } from "./icons";
import { CHILD_LABEL, isLive } from "./sessions";

const RECENT = 5;

/** What Delegate lists above its form: the agents this chat started, those at work first. */
export function Subagents({ children, open, refresh }: { children: ChatChild[]; open(child: ChatChild): void; refresh(): void }) {
  const [error, setError] = useState<string | null>(null);
  const rows = children.filter(child => (child.panel || child.place) && child.status !== "closed").reverse();
  const live = rows.filter(isLive);
  const shown = [...live, ...rows.filter(child => !isLive(child)).slice(0, RECENT)];
  if (!shown.length) return null;
  return <>
    <li className="roster-head">Agents</li>
    {shown.map(child => <li key={child.id} data-agent-state={child.status}>
      <AgentMark runtime={child.runtime} size={14} />
      <div>
        <strong>{child.title}</strong>
        <span className={child.status === "needs_you" ? "needs-you" : undefined}>
          {[SESSION_SEARCH_AGENT_LABEL[child.runtime], child.model, CHILD_LABEL[child.status]].filter(Boolean).join(" · ")}
        </span>
      </div>
      {child.panel && !isLive(child) && <button type="button" aria-label={"Close " + child.title} onClick={() => {
        void window.spark.chatStudio.closeSession(child.id).catch(() => "Studio could not close it.").then(refusal => {
          setError(refusal);
          refresh();
        });
      }}>Close</button>}
      <button type="button" aria-label={"Open " + child.title} onClick={() => open(child)}>Open</button>
    </li>)}
    {error && <li role="alert">{error}</li>}
  </>;
}
