import { useCallback, useEffect, useRef, useState } from "react";
import { AGENT_CLI_TOOL_IDS, type AgentCliToolId } from "@shared/agent-cli-updates";
import type { MachineAgentTools } from "@shared/machines";
import { AGENT_TOOLS_CHANGED } from "../agent-install/setupToolsStore";

// The last answer, shown while it is read again.
let known: AgentCliToolId[] | null = null;

/** This computer's tools, read again after an external install. Without `local` nothing is read or filtered. */
export function useInstalledAgentTools(local: boolean): readonly AgentCliToolId[] | null {
  const [tools, setTools] = useState(known);
  useEffect(() => {
    if (!local) return;
    let request = 0;
    const refresh = () => {
      const current = ++request;
      void window.spark.agentCliUpdates.installed().then((found) => {
        known = found;
        if (request === current) setTools(found);
      }).catch(() => {
        if (request === current) setTools([]);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(AGENT_TOOLS_CHANGED, refresh);
    return () => {
      request++;
      window.removeEventListener("focus", refresh);
      window.removeEventListener(AGENT_TOOLS_CHANGED, refresh);
    };
  }, [local]);
  return local ? tools : AGENT_CLI_TOOL_IDS;
}

/**
 * The agents a workspace can start: this computer's, or the SSH host's own.
 * `tools` is null while the answer is unknown, and never another machine's.
 */
export function useWorkspaceAgentTools(hostId: string | null): {
  tools: readonly AgentCliToolId[] | null;
  /** The host's connection, or null while it is being read. */
  state: MachineAgentTools["state"] | null;
  refresh: () => void;
} {
  const local = useInstalledAgentTools(hostId === null);
  const [read, setRead] = useState<(MachineAgentTools & { hostId: string }) | null>(null);
  const reload = useRef<() => void>(() => {});
  useEffect(() => {
    if (hostId === null) return;
    let request = 0;
    const load = (refresh: boolean) => {
      const current = ++request;
      void window.spark.machines.tools(hostId, refresh)
        // The call failed, which says nothing about the connection: offer Refresh, not Connect.
        .catch((): MachineAgentTools => ({ state: "connected", tools: null }))
        .then((result) => { if (request === current) setRead({ hostId, ...result }); });
    };
    const onFocus = () => load(false);
    const offStatus = window.spark.remote.onStatus((status) => {
      if (status.hostId !== hostId) return;
      if (status.state === "connected") return load(false);
      request++;
      setRead({ hostId, state: status.state, tools: null });
    });
    reload.current = () => {
      setRead(null);
      load(true);
    };
    load(false);
    window.addEventListener("focus", onFocus);
    return () => {
      request++;
      reload.current = () => {};
      offStatus();
      window.removeEventListener("focus", onFocus);
    };
  }, [hostId]);
  const refresh = useCallback(() => reload.current(), []);
  if (hostId === null) return { tools: local, state: "connected", refresh };
  // A switch renders once before its effect runs: drop the previous host's answer.
  const current = read?.hostId === hostId ? read : null;
  return { tools: current?.tools ?? null, state: current?.state ?? null, refresh };
}
