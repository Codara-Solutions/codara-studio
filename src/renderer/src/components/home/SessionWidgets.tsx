import { useEffect, useMemo, useState } from "react";
import type { HomeWidget } from "@shared/home-layout";
import { relativeAge, type SessionSearchHit } from "@shared/session-search";
import { AGENT_CLI_LABELS } from "@shared/agent-cli-updates";
import { useAgentBoardSources } from "../agent-board/agentBoardSources";
import { layoutAgentPanes } from "../agent-board/useAgentBoard";
import { lastSessionView } from "../session-search/last-view";
import SessionAgentMark from "../session-search/SessionAgentMark";
import { useSessionSearchHost } from "../session-search/sessionSearchStore";
import { Card, Quiet } from "./card";
import { useWhileVisible } from "./feeds";

const ROWS = 5;

export function SessionsWidget({ workspaceCwd }: { workspaceCwd: string | null }) {
  const host = useSessionSearchHost();
  const [hits, setHits] = useState<SessionSearchHit[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const again = () => {
    setEpoch((value) => value + 1);
    // A search reads the index as it is; the status event reads it again once it is up to date.
    void window.spark.sessionSearch.refresh().catch(() => {});
  };
  useWhileVisible(again, 60_000);
  useEffect(() => { void window.spark.sessionSearch.refresh().catch(() => {}); }, []);
  useEffect(() => window.spark.sessionSearch.onStatus?.(() => setEpoch((value) => value + 1)), []);
  useEffect(() => {
    let current = true;
    window.spark.sessionSearch.search({ query: "", scope: workspaceCwd ? "workspace" : "all", cwd: workspaceCwd, limit: 12 }).then(
      (result) => {
        if (!current) return;
        setHits(result.hits.filter((hit) => !hit.kept && hit.cwd && hit.cwdExists).slice(0, ROWS));
        setFailed(false);
      },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [workspaceCwd, epoch]);
  const now = Date.now();
  return <Card icon="sessions" title="Recent sessions">
    {hits?.length ? <ul className="home-rows">{hits.map((hit) => <li key={hit.key}>
      <button type="button" onClick={() => host.openSession?.(hit, lastSessionView(hit.agent, hit.sessionId, hit.cwd))}>
        <SessionAgentMark agent={hit.agent} /><span>{hit.title}</span><small>{relativeAge(hit.lastAt, now)}</small></button></li>)}</ul>
      : <Quiet retry={failed ? again : undefined}>{failed ? "Could not read your sessions." : hits ? "Sessions you start here show up in this list." : "Reading your sessions…"}</Quiet>}
  </Card>;
}

const STATES: Record<string, string> = {
  launching: "Starting", working: "Working", background: "Working", blocked: "Needs you", idle: "Idle", done: "Done", error: "Error",
};

export function AgentsWidget({ item }: { item: HomeWidget }) {
  const { layouts, workspaces, navigate } = useAgentBoardSources();
  const panes = useMemo(() => layoutAgentPanes(layouts).filter((pane) => !pane.sleepingSince), [layouts]);
  const names = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
  const limit = item.size === "wide" ? ROWS * 2 : ROWS;
  return <Card icon="agents" title="Running agents" note={panes.length ? String(panes.length) : undefined}>
    {panes.length ? <ul className="home-rows">{panes.slice(0, limit).map((pane) => <li key={pane.paneId}>
      <button type="button" onClick={() => navigate?.({ type: "terminal", workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.paneId })}>
        <SessionAgentMark agent={pane.runtime as SessionSearchHit["agent"]} />
        <span>{pane.tabTitle || (AGENT_CLI_LABELS as Record<string, string>)[pane.runtime]} <em>{names.get(pane.workspaceId)}</em></span>
        <small>{STATES[pane.state ?? ""] ?? ""}</small></button></li>)}
      {panes.length > limit && <li className="home-quiet">and {panes.length - limit} more</li>}
    </ul> : <Quiet>No agent is running in any workspace.</Quiet>}
  </Card>;
}
