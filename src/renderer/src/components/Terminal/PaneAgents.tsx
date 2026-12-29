import { memo, useEffect, useState } from "react";
import type { PaneAgentChild, PaneAgentTarget } from "@shared/pane-agent";
import { agentAtWork } from "@shared/pane-agent";
import { openAgentRow, publishPaneAgents, sameChildren } from "./paneAgentsStore";
import SubagentMenu from "./SubagentMenu";

function PaneAgents({ paneId, sessionId, runtime }: PaneAgentTarget) {
  const [rows, setRows] = useState<PaneAgentChild[]>([]);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const current = await window.spark.paneAgent.children({ paneId, sessionId, runtime, summaries: expanded }).catch(() => []);
      if (cancelled) return;
      setRows(previous => sameChildren(previous, current) ? previous : current);
      publishPaneAgents({ paneId, sessionId, runtime }, current);
      timer = setTimeout(read, expanded || current.some(agentAtWork) ? 1200 : 2400);
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [paneId, runtime, sessionId, expanded]);
  useEffect(() => () => publishPaneAgents({ paneId, sessionId, runtime }, []), [paneId, runtime, sessionId]);
  return <SubagentMenu rows={rows} onToggle={setExpanded}
    open={row => openAgentRow({ paneId, sessionId, runtime }, row)}
    stop={row => window.spark.chatStudio.stopChild({ paneId, sessionId, runtime }, row.id)}
    inspect={row => window.spark.paneAgent.inspectChild({ paneId, sessionId, runtime }, row.id.slice(7))}
    icon={<svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.25" aria-hidden>
      <circle cx="4" cy="3" r="2" /><circle cx="12" cy="8" r="2" /><circle cx="4" cy="13" r="2" />
      <path d="M4 5v6M4 6q0 2 3 2h3" />
    </svg>} />;
}

export default memo(PaneAgents);
