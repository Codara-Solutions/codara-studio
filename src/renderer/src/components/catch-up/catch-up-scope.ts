// A focused pane owns one thread. Elsewhere the rail has one short line per
// open session, without taking any of those sessions as read.
import { catchUpAskLead, catchUpListedQuestions, catchUpSessionKey, type CatchUpLive, type CatchUpPane } from "@shared/catch-up";
import { collectLeaves } from "../../tabs/paneTree";
import { isRemotePath } from "@shared/remote";
import type { PublicAgentRuntime } from "@shared/agent-patterns";
import type { Tab, TerminalLeaf } from "../../tabs/types";

/** Null is a known exit. Undefined can still be waiting for session discovery. */
export function catchUpAttachment(leaf: TerminalLeaf) {
  if (leaf.engineChat && !leaf.engineChat.handoff) {
    const { runtime, nativeSessionId } = leaf.engineChat;
    return nativeSessionId ? { runtime, sessionId: nativeSessionId } : undefined;
  }
  const session = leaf.agentSession;
  if (!session) return undefined;
  if (leaf.hibernation || leaf.restoreAsleep || session.active ||
      (session.active !== false && (leaf.bootResume || leaf.autorun ||
        (leaf.worker?.runtime === session.runtime && leaf.worker.agentRunning !== false && leaf.worker.state !== "done")))) {
    return { runtime: session.runtime, sessionId: session.sessionId };
  }
  return null;
}

export function catchUpRoutes(tabs: readonly Tab[] | undefined, workspaceId: string) {
  if (!tabs) return null;
  const routes = new Map<string, { key: string | null; title: string; tabId: string; chat: boolean; cwd: string | null; remote?: PublicAgentRuntime }>();
  for (const tab of tabs) {
    if (tab.kind !== "terminal" || tab.scope?.kind === "workers") continue;
    for (const leaf of collectLeaves(tab.root)) {
      if (leaf.worker?.source === "spark") continue;
      const session = catchUpAttachment(leaf);
      if (session === null) continue;
      const key = session ? catchUpSessionKey({ workspaceId, ...session }) : null;
      const remote = isRemotePath(leaf.cwd) && leaf.worker?.agentRunning !== false && leaf.worker?.runtime;
      routes.set(leaf.paneId, { key, title: tab.title, tabId: tab.id, chat: leaf.agentView === "chat",
        cwd: leaf.agentSession?.cwd ?? leaf.cwd ?? null,
        ...(remote && remote !== "antigravity" ? { remote } : {}) });
    }
  }
  return routes;
}

export function activePanes(panes: readonly CatchUpPane[], routes: ReturnType<typeof catchUpRoutes>) {
  return panes.filter((pane) => {
    const route = routes?.get(pane.paneId);
    return !routes || (route && (!route.key || route.key === catchUpSessionKey(pane)));
  });
}

export function catchUpScope(
  panes: readonly CatchUpPane[],
  live: readonly CatchUpLive[],
  focused: string | null,
  names: ReadonlyMap<string, string>,
  routes: ReturnType<typeof catchUpRoutes> = null,
) {
  const active = activePanes(panes, routes);
  const session = focused && (!routes || routes.has(focused)) && (routes?.get(focused)?.key || routes?.get(focused)?.remote || names.has(focused) ||
    active.some((pane) => pane.paneId === focused) || live.some((entry) => entry.key === `pane:${focused}`)) ? focused : null;
  const pane = active.find((entry) => entry.paneId === session) ?? null;
  const key = session && (routes?.get(session)?.key ?? (pane && catchUpSessionKey(pane)) ?? session);
  const own = live.filter((entry) => entry.key === `pane:${session}`);
  const overview: Array<{ paneId: string; tabId: string; name: string; text: string; asks: number; working: boolean }> = [];
  if (!session) {
    const rows = new Map(active.map((entry) => [entry.paneId, entry]));
    const lines = new Map(live.filter((entry) => entry.key.startsWith("pane:")).map((entry) => [entry.key.slice(5), entry]));
    for (const paneId of new Set([...rows.keys(), ...lines.keys()])) {
      const row = rows.get(paneId);
      const route = routes?.get(paneId);
      if (routes && !route) continue;
      const line = lines.get(paneId);
      const tabId = route?.tabId || row?.tabId || (line?.target?.type === "terminal" ? line.target.tabId : null);
      const questions = row ? catchUpListedQuestions(row) : [];
      const asks = questions.length + Number(line?.kind === "asking");
      const last = row?.asked?.at(-1);
      const text = (line?.kind === "asking" && line.text) || (questions[0] && catchUpAskLead(questions[0].text)) || line?.text ||
        row?.pin?.text || row?.highlights?.at(-1)?.text || last?.updates?.at(-1)?.line || last?.answerLine || last?.headline;
      if (!tabId || !text) continue;
      const name = names.get(paneId) || route?.title || row?.title || line?.name || "Agent";
      overview.push({ paneId, tabId, name, text, asks, working: line?.kind === "running" });
    }
    overview.sort((a, b) => b.asks - a.asks || Number(b.working) - Number(a.working));
  }
  return { session, key, pane, live: own, overview };
}
