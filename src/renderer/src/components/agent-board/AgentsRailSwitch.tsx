import { Suspense, lazy, useMemo, useRef } from "react";
import type { KeyboardEvent } from "react";
import type { Workspace, WorkspaceGroup } from "@shared/types";
import { resolveWorkspaceAccent } from "../../lib/workspace-accent";
import { useTheme } from "../../theme/theme-context";
import { useAgentBoard } from "./useAgentBoard";
import { useAgentInbox } from "./useAgentInbox";
import { usePublishAgentSessionNames } from "./agentSessionNames";
import { usePublishAgentLines } from "../workspace-status/agentLinesStore";
import { HistoryIcon } from "../icons";
import { useTip } from "../tooltip/Tooltip";
import { requestSessionSearch } from "../session-search/sessionSearchStore";
import { RAIL_VIEW_PANEL_ID, type RailView } from "./railView";
import "./rail-view-switch.css";

// The top of the rail's Workspaces section: a switch between the workspace
// list in the user's own order and the Agents view, an inbox of every agent
// terminal and Cora chat of every workspace (Needs you, Working, Done and
// Settled). Beside it, the button that opens the session picker on this
// workspace's past sessions.
// The rail renders its own list under this when the switch says Workspaces.

const VIEWS: { id: RailView; label: string }[] = [
  { id: "workspaces", label: "Workspaces" },
  { id: "agents", label: "Agents" },
];

const loadAgentInboxList = () => import("./AgentInboxList");
const AgentInboxList = lazy(loadAgentInboxList);

const PRELOAD: Partial<Record<RailView, () => Promise<unknown>>> = {
  agents: loadAgentInboxList,
};

/** Keeps the agent lines and names current while the section is folded: Source Control and the jump palette read them too. */
export function AgentLinesPublisher(): null {
  const { model } = useAgentBoard(false);
  usePublishAgentLines(model);
  usePublishAgentSessionNames(model);
  return null;
}

export default function AgentsRailSwitch({
  view,
  onChange,
  workspaces,
  workspaceGroupById,
}: {
  view: RailView;
  onChange: (next: RailView) => void;
  workspaces: readonly Workspace[];
  workspaceGroupById: ReadonlyMap<string, WorkspaceGroup>;
}) {
  const live = view === "agents";
  const { resolvedTheme } = useTheme();
  const workspaceInks = useMemo(() => {
    const inks = new Map<string, string>();
    if (!live) return inks;
    // Folder tiles share one colour, inherited from the first member for legacy folders.
    const folderInks = new Map<string, string>();
    for (const workspace of workspaces) {
      const group = workspace.groupId ? workspaceGroupById.get(workspace.groupId) : undefined;
      const color = group?.color ?? workspace.color;
      if (!color) continue;
      const ink = (group && folderInks.get(group.id)) ?? resolveWorkspaceAccent(color).readable;
      if (group) folderInks.set(group.id, ink);
      inks.set(workspace.id, ink);
    }
    return inks;
  }, [live, workspaces, workspaceGroupById, resolvedTheme]);
  const board = useAgentBoard(live);
  // The workspace rows' agent lines come from the same board.
  usePublishAgentLines(board.model);
  // So does the name the jump palette gives each session.
  usePublishAgentSessionNames(board.model);
  const inbox = useAgentInbox(board.model, board.now);
  // Settled agents wait quietly: the badge counts Needs you only.
  const needsYou = inbox.needsYou;
  const tabRefs = useRef(new Map<RailView, HTMLButtonElement>());
  const sessionsTip = useTip("Resume a session", "sessions.openPicker");

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = VIEWS.findIndex((entry) => entry.id === view);
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % VIEWS.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + VIEWS.length) % VIEWS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = VIEWS.length - 1;
    if (next < 0) return;
    event.preventDefault();
    const id = VIEWS[next].id;
    onChange(id);
    tabRefs.current.get(id)?.focus();
  };

  return (
    <>
      <div className="rail-view-switch">
        <div className="spark-segmented is-wrap rail-view-switch__track" role="tablist" aria-label="Rail view">
          {VIEWS.map((entry) => {
            const selected = entry.id === view;
            const badge = entry.id === "agents" && needsYou > 0 ? needsYou : 0;
            return (
              <button
                key={entry.id}
                ref={(node) => {
                  if (node) tabRefs.current.set(entry.id, node);
                  else tabRefs.current.delete(entry.id);
                }}
                type="button"
                role="tab"
                id={`rail-view-tab-${entry.id}`}
                aria-selected={selected}
                aria-controls={entry.id !== "workspaces" && selected ? RAIL_VIEW_PANEL_ID : undefined}
                data-feature-tip={entry.id === "agents" ? "agent-board" : undefined}
                aria-label={badge ? `${entry.label}, ${badge} need${badge === 1 ? "s" : ""} you` : entry.label}
                tabIndex={selected ? 0 : -1}
                className={`spark-segmented-item${selected ? " is-selected" : ""}`}
                onClick={() => onChange(entry.id)}
                onKeyDown={onTabKey}
                // Fetch the view while the pointer or focus is on its way.
                onPointerEnter={PRELOAD[entry.id] ? () => void PRELOAD[entry.id]?.() : undefined}
                onFocus={PRELOAD[entry.id] ? () => void PRELOAD[entry.id]?.() : undefined}
              >
                {entry.label}
                {badge > 0 && (
                  <span className="rail-view-switch__badge" aria-hidden>
                    {badge > 99 ? "99+" : badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="spark-icon-btn rail-view-switch__sessions"
          aria-label="Resume a session"
          {...sessionsTip}
          data-testid="rail-sessions-button"
          onClick={() => requestSessionSearch("", "workspace")}
        >
          <HistoryIcon size={13} />
        </button>
      </div>
      {live && (
        <Suspense fallback={<div className="rail-view-switch__pending" />}>
          <AgentInboxList {...board} view={inbox} workspaceInks={workspaceInks} />
        </Suspense>
      )}
    </>
  );
}
