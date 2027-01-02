import { useEffect, useState } from "react";
import type { DevServerStatus } from "@shared/servers";
import { serverUrl } from "./address";

/** The workspace's dev servers that have an address, while `on`: a hidden pane asks for nothing. */
export function useDevServers(workspaceId: string | null, on: boolean): DevServerStatus[] {
  const [servers, setServers] = useState<DevServerStatus[]>([]);
  useEffect(() => {
    const api = window.spark?.servers;
    if (!api || !workspaceId || !on) return;
    let cancelled = false;
    const load = () => {
      void api
        .status(workspaceId)
        .then((snapshot) => {
          if (!cancelled) setServers(snapshot.servers.filter((server) => serverUrl(server)));
        })
        .catch(() => {});
    };
    load();
    const off = api.onChanged((change) => {
      if (change.workspaceId === workspaceId) load();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [on, workspaceId]);
  return servers;
}

export function serverRuns(server: DevServerStatus): boolean {
  return server.state === "running" || server.state === "pane" || server.health === "up";
}
