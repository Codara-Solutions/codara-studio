import { useMemo } from "react";
import { catchUpSessionKey, type CatchUpPane } from "@shared/catch-up";
import { isResultLink, type SessionResult } from "@shared/session-results";
import { activePanes, type catchUpRoutes } from "./catch-up-scope";
import { paneResults, resultLinkLabel } from "./workspace-views";
import ResultsButton from "./ResultsButton";

function artifactName(item: SessionResult) {
  return isResultLink(item) ? resultLinkLabel(item) : item.text.split(/[\\/]/).at(-1);
}

export default function WorkspaceResults({ workspaceId, panes, routes, names }: {
  workspaceId: string;
  panes: CatchUpPane[];
  routes: ReturnType<typeof catchUpRoutes>;
  names: Map<string, string>;
}) {
  // Keep the whole request history in the viewer. A repeated file across
  // turns shows once here, and a rollback removes it at the next revision.
  const sessions = useMemo(() => activePanes(panes, routes).flatMap(pane => {
    if (pane.workspaceId !== workspaceId) return [];
    const groups = paneResults(pane).filter(group => group.items.some(item =>
      item.kind === "report" || item.kind === "image" || item.kind === "file" || isResultLink(item)));
    const latest = groups.at(-1);
    if (!latest) return [];
    const first = latest.items.find(item => item.kind === "report" || item.kind === "image")
      ?? latest.items.find(isResultLink) ?? latest.items.find(item => item.kind === "file")!;
    return [{ pane, groups, latest, first, at: latest.at ?? pane.updatedAt }];
  }).sort((a, b) => b.at - a.at), [workspaceId, panes, routes]);

  return <div className="catch-up__scroll workspace-view" data-testid="workspace-results">
    {!sessions.length && <p>Files and links from open agent sessions will appear here.</p>}
    {sessions.map(({ pane, groups, latest, first }) => {
      const route = routes?.get(pane.paneId);
      const name = names.get(pane.paneId) || route?.title || pane.title;
      return <section key={pane.paneId + ":" + catchUpSessionKey(pane)} className="catch-up__group">
        <h3>{name}</h3>
        {latest.request && <div className="workspace-view__request" title={latest.request}>{latest.request}</div>}
        <div className="catch-up__results">
          <ResultsButton workspaceId={workspaceId} cwd={route?.cwd ?? null} paneId={pane.paneId}
            groups={groups} group={latest} caption={artifactName(first) + (latest.items.length > 1 ? " +" + (latest.items.length - 1) : "")} />
          {groups.length > 1 && <span>{groups.length} requests</span>}
        </div>
      </section>;
    })}
  </div>;
}
