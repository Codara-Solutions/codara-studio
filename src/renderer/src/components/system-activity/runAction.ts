import { isAgentHibernationRuntime, sleepNowRefusalMessage } from "@shared/agent-hibernation";
import type { SystemQuitResult } from "@shared/types";
import { requestAgentSleep } from "../../lib/requestAgentSleep";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";
import type { RowAction } from "./actions";

const QUIT_REFUSALS: Record<Extract<SystemQuitResult, { ok: false }>["reason"], string> = {
  gone: "It is no longer running.",
  refused: "Studio may not quit this app.",
  failed: "It could not be asked to quit. Try again.",
};

export interface ActionAnswer {
  ok: boolean;
  text: string;
  freedBytes?: number;
}

/** Runs one row's action through the path it already has; always answers in words. */
export async function runAction(action: RowAction): Promise<ActionAnswer> {
  if (action.kind === "quit") {
    const result = await window.spark.system.quitApp(action.request).catch(() => ({ ok: false, reason: "failed" }) as const);
    return result.ok
      ? { ok: true, text: `Asked ${action.request.name} to quit. It may ask you to save first.` }
      : { ok: false, text: QUIT_REFUSALS[result.reason] };
  }
  if (action.kind === "stop-server") {
    return window.spark.servers
      .stop(action.workspaceId, action.serverId)
      .then(() => ({ ok: true, text: `Dev server ${action.serverId} stopped.` }))
      .catch(() => ({ ok: false, text: "It could not be stopped. Try again." }));
  }
  const { paneId, session, placement } = action.target;
  const { adoptPaneSession, markPaneAsleep } = getAgentBoardSources();
  const outcome = await requestAgentSleep({
    paneId,
    session,
    placement,
    manual: true,
    adoptSession: adoptPaneSession && ((next) => adoptPaneSession(paneId, next)),
  }).catch(() => null);
  if (outcome?.ok) {
    markPaneAsleep?.(paneId, outcome.hibernation);
    return { ok: true, text: "Asleep. Resume in its tab brings it back.", freedBytes: outcome.hibernation.freedBytes ?? 0 };
  }
  const runtime = [outcome?.runtime, session.runtime].find(isAgentHibernationRuntime) ?? "claude";
  return { ok: false, text: sleepNowRefusalMessage(outcome?.reason ?? "stop-failed", runtime) };
}
