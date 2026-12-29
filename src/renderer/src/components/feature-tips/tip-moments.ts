import type { TipMoment } from "@shared/feature-tips";
import { runtimeStateIsBusy } from "@shared/types";
import type { AgentBoardSources } from "../agent-board/agentBoardSources";
import { layoutAgentPanes, unseenPanes } from "../agent-board/useAgentBoard";

const MANY_TABS = 8;
const MANY_WORKTREES = 4;

/** Which tip moments hold right now, from what App already publishes. */
export function tipMoments(sources: AgentBoardSources): Set<TipMoment> {
  const moments = new Set<TipMoment>(["any"]);
  const { workspaces, layouts, activeWorkspaceId } = sources;
  const unseen = Object.values(unseenPanes(sources.attention));
  if (unseen.includes("blocked")) moments.add("waiting");
  if (unseen.includes("complete")) moments.add("finished");

  const busy = layoutAgentPanes(layouts).filter((pane) => runtimeStateIsBusy(pane.state));
  if (busy.length > 0) moments.add("working");
  const active = workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  // Only a local git project has worktrees to offer.
  if (active && !active.remote && sources.branches[active.id] &&
    busy.filter((pane) => pane.workspaceId === active.id).length > 1) moments.add("together");

  if ((layouts.find((layout) => layout.workspaceId === activeWorkspaceId)?.tabs.length ?? 0) >= MANY_TABS) moments.add("many-tabs");
  if (workspaces.filter((workspace) => workspace.copyBranch).length >= MANY_WORKTREES) moments.add("many-worktrees");
  return moments;
}
