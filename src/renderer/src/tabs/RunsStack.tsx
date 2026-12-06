import React, { useMemo, useRef } from "react";
import RunsView from "../components/RunsView";
import type { RunState, Workspace } from "@shared/types";
import type { RunsTab, Tab, TabId } from "./types";

// RunsStack mirrors the other stacks even though there is generally only
// one runs tab: a single RunsView mounted absolutely at inset 0. We still
// loop the filtered list so users could (in a future iteration) pin two
// run canvases side-by-side via tab duplication.

interface Props {
  tabs: Tab[];
  activeId: TabId | null;
  workspace: Workspace | null;
  validWorkspaceIds?: ReadonlySet<string>;
  runs: RunState[];
  // Which workspace `runs` belongs to. During a workspace switch the lifted
  // payload still holds the LEAVING workspace's list until listRuns resolves;
  // deriving empty states from it would flash "No runs yet" for a workspace
  // that has runs (mirrors ChatStack's runsWorkspaceId ownership gate).
  runsWorkspaceId: string | null;
  activeRunId: string | null;
  onSelectRun: (id: string | null) => void;
  // Returns whether a terminal pane was actually focused, so surfaces with
  // their own notice (the Inspector's Open terminal button) can explain a miss.
  onOpenWorkerTerminal?: (workerTaskId: string) => boolean;
}

// React.memo so RunsStack only re-renders when one of its real inputs
// changes (tab list, active id, workspace, runs, selection). With the
// useTabs API object memoized, an unrelated App state change no longer
// drags RunsView through a re-render.
const MAX_RETAINED_RUNS_WORKSPACES = 2;

function RunsStack({
  tabs,
  activeId,
  workspace,
  validWorkspaceIds,
  runs,
  runsWorkspaceId,
  activeRunId,
  onSelectRun,
  onOpenWorkerTerminal,
}: Props) {
  // Memoize the filtered list so it isn't reallocated on every render.
  const runsTabs = useMemo(
    () => tabs.filter((t): t is RunsTab => t.kind === "runs"),
    [tabs],
  );
  // Retain each workspace's last OWNED payload up to a small LRU cap so the
  // stale window renders the workspace's own runs without keeping deleted or
  // long-idle workspaces in memory forever.
  const retainedByWorkspaceRef = useRef(
    new Map<string, { runs: RunState[]; activeRunId: string | null }>(),
  );
  const retainedMap = retainedByWorkspaceRef.current;
  if (validWorkspaceIds) {
    for (const id of Array.from(retainedMap.keys())) {
      if (!validWorkspaceIds.has(id)) retainedMap.delete(id);
    }
  }
  const ownsRunPayload = workspace !== null && runsWorkspaceId === workspace.id;
  if (ownsRunPayload) {
    // Refresh LRU position by deleting and re-inserting.
    retainedMap.delete(workspace.id);
    retainedMap.set(workspace.id, { runs, activeRunId });
    while (retainedMap.size > MAX_RETAINED_RUNS_WORKSPACES) {
      const oldest = retainedMap.keys().next().value;
      if (oldest === undefined || oldest === workspace.id) break;
      retainedMap.delete(oldest);
    }
  }
  const retained = workspace ? retainedMap.get(workspace.id) : undefined;
  const effectiveRuns = ownsRunPayload ? runs : (retained?.runs ?? null);
  const effectiveActiveRunId = ownsRunPayload
    ? activeRunId
    : (retained?.activeRunId ?? null);
  if (runsTabs.length === 0) return null;
  return (
    // pointer-events:none on the outer so this stack's empty space doesn't
    // absorb clicks meant for whichever stack is paint-order below it. The
    // active inner wrapper re-enables pointer-events:auto.
    <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      {runsTabs.map((t) => {
        const visible = t.id === activeId;
        // A runs tab with a pinned runId selects that run; the default
        // "all runs" tab tracks whatever's selected from the right panel.
        const selectedRunId = t.runId ?? effectiveActiveRunId;
        return (
          <div
            key={t.id}
            aria-hidden={!visible}
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              visibility: visible ? "visible" : "hidden",
              pointerEvents: visible ? "auto" : "none",
            }}
          >
            {effectiveRuns ? (
              <RunsView
                workspace={workspace}
                runs={effectiveRuns}
                activeRunId={selectedRunId}
                onSelectRun={onSelectRun}
                onOpenWorkerTerminal={onOpenWorkerTerminal}
              />
            ) : (
              // No owned payload yet for this workspace (first visit, list
              // still loading): a blank surface, never empty states derived
              // from another workspace's runs.
              <div style={{ flex: 1, background: "var(--bg)" }} />
            )}
          </div>
        );
      })}
    </div>
  );
}

export default React.memo(RunsStack);
