import { useEffect, useState } from "react";
import { AGENT_CLI_TOOL_IDS, type AgentCliToolId } from "@shared/agent-cli-updates";

/** A remote shell has its own PATH. Local launchers refresh after an external install. */
export function useInstalledAgentTools(local: boolean): readonly AgentCliToolId[] | null {
  const [tools, setTools] = useState<AgentCliToolId[] | null>(null);
  useEffect(() => {
    if (!local) return;
    let request = 0;
    const refresh = () => {
      const current = ++request;
      void window.spark.agentCliUpdates.installed().then((found) => {
        if (request === current) setTools(found);
      }).catch(() => {
        if (request === current) setTools([]);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      request++;
      window.removeEventListener("focus", refresh);
    };
  }, [local]);
  return local ? tools : AGENT_CLI_TOOL_IDS;
}
