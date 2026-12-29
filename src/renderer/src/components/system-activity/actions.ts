import { isAgentHibernationRuntime, type AgentHibernationPlacement } from "@shared/agent-hibernation";
import type { SystemMemoryLevel, SystemQuitRequest } from "@shared/types";
import { collectLeaves } from "../../tabs/paneTree";
import type { TerminalAgentSession } from "../../tabs/types";
import { formatBytes, type GroupView, type OwnerLayout } from "./model";

// What a row of the System activity popover can do about its app or session,
// and the one thing worth suggesting when memory runs out. Pure, so
// scripts/test-system-activity-model.cjs runs it without React. Main decides
// again for each of them when it is asked.

export interface SleepTarget {
  paneId: string;
  session: TerminalAgentSession;
  placement: AgentHibernationPlacement;
  /** Pinned "Keep running": still sleeps by its own button, never by the suggestion. */
  pinned: boolean;
}

export type RowAction =
  | { kind: "sleep"; target: SleepTarget }
  | { kind: "stop-server"; workspaceId: string; serverId: string }
  | { kind: "quit"; request: SystemQuitRequest };

// "launching" can outlive the launch on a hidden pane; main knows better.
const BUSY = new Set(["working", "background", "blocked", "stalled", "error"]);

/** The agents Sleep now could take: a session Studio can resume, not working, not a worker's or a phone's. */
export function sleepTargets(
  layouts: readonly OwnerLayout[],
  shown: { workspaceId: string | null; paneId: string | null },
): Map<string, SleepTarget> {
  const targets = new Map<string, SleepTarget>();
  for (const { workspaceId, tabs } of layouts) {
    for (const tab of tabs) {
      if (tab.kind !== "terminal" || tab.scope?.kind === "workers") continue;
      const leaves = collectLeaves(tab.root);
      const placement: AgentHibernationPlacement =
        workspaceId !== shown.workspaceId
          ? "background-workspace"
          : leaves.some((leaf) => leaf.paneId === shown.paneId)
            ? "visible"
            : "hidden-tab";
      for (const leaf of leaves) {
        const session = leaf.agentSession;
        if (!session?.sessionId || session.active !== true || !isAgentHibernationRuntime(session.runtime)) continue;
        if (leaf.hibernation || leaf.engineChat || leaf.origin?.kind === "phone" || leaf.worker?.source === "spark") continue;
        if (leaf.worker?.runtimeState && BUSY.has(leaf.worker.runtimeState)) continue;
        targets.set(leaf.paneId, { paneId: leaf.paneId, session, placement, pinned: leaf.keepAwake === true });
      }
    }
  }
  return targets;
}

export function rowAction(view: GroupView, sleepers: ReadonlyMap<string, SleepTarget>): RowAction | null {
  if (view.kind === "app") return view.quit ? { kind: "quit", request: { ...view.quit, name: view.name } } : null;
  if (view.kind !== "pane") return null;
  const { serverId, workspaceId, paneId } = view.group;
  if (serverId) return workspaceId ? { kind: "stop-server", workspaceId, serverId } : null;
  const target = paneId ? sleepers.get(paneId) : undefined;
  return target ? { kind: "sleep", target } : null;
}

/** Less than this is not worth a line. */
const MIN_FREED_BYTES = 100 * 1024 * 1024;

export interface MemoryHelp {
  text: string;
  button: string;
  actions: RowAction[];
}

/**
 * What frees the most among what Studio can do, only under real pressure.
 * `finished` are the panes main has just checked: turn over, nothing unread,
 * nothing else running in them. An agent outside it is never counted.
 */
export function memoryHelp(
  views: readonly GroupView[],
  sleepers: ReadonlyMap<string, SleepTarget>,
  now: { level: SystemMemoryLevel; finished: ReadonlySet<string>; focusedPaneId: string | null },
): MemoryHelp | null {
  if (now.level === "ok") return null;
  const agents: RowAction[] = [];
  let agentBytes = 0;
  let server: { action: RowAction; id: string; bytes: number } | null = null;
  for (const view of views) {
    const action = rowAction(view, sleepers);
    const bytes = view.group.memoryBytes;
    if (action?.kind === "stop-server" && bytes > (server?.bytes ?? 0)) server = { action, id: action.serverId, bytes };
    if (action?.kind !== "sleep" || action.target.pinned) continue;
    if (action.target.paneId === now.focusedPaneId || !now.finished.has(action.target.paneId)) continue;
    agents.push(action);
    agentBytes += bytes;
  }
  if (server && server.bytes > agentBytes) {
    if (server.bytes < MIN_FREED_BYTES) return null;
    return { text: `Stop the dev server ${server.id}: frees about ${formatBytes(server.bytes)}`, button: "Stop", actions: [server.action] };
  }
  if (agentBytes < MIN_FREED_BYTES) return null;
  const who = agents.length === 1 ? "1 idle agent" : `${agents.length} idle agents`;
  return { text: `Put ${who} to sleep: frees about ${formatBytes(agentBytes)}`, button: "Put to sleep", actions: agents };
}
