import React, { useMemo } from "react";
import type { SourceLane } from "@shared/source-lanes";
import type { WorktreeRailCleanupResult } from "@shared/worktree-cleanup";
import type { RailCleanUpAnswer } from "../../rail/RailCleanUp";
import { setRailFold, useRailFold } from "../../rail/railFolds";
import { MergedFold } from "../../rail/WorkspaceChildren";

/** Worktrees whose work already joined main: one line under the tree, with Clean up. */
export default function MergedWorktrees({
  merged,
  projectKey,
  onOpen,
  onCleanUpWorkspace,
}: {
  merged: readonly SourceLane[];
  projectKey: string;
  onOpen: (lane: SourceLane) => void;
  onCleanUpWorkspace?: (id: string, answer?: RailCleanUpAnswer) => Promise<WorktreeRailCleanupResult | null>;
}): React.ReactElement {
  const open = useRailFold(`lanes-merged:${projectKey}`, false);
  const cleanUps = useMemo(
    () =>
      merged.flatMap((lane) =>
        lane.workspaceId && onCleanUpWorkspace
          ? [
              {
                id: lane.workspaceId,
                name: lane.branch ?? lane.path,
                cleanUp: (answer?: RailCleanUpAnswer) => onCleanUpWorkspace(lane.workspaceId!, answer),
              },
            ]
          : [],
      ),
    [merged, onCleanUpWorkspace],
  );
  // Mounted with no merged worktree too: its line about one that just left stays.
  return (
    <div className="lane-merged" role="listitem">
      <MergedFold
        merged={{
          count: merged.length,
          targets: merged.map((lane) => lane.mergedInto),
          open,
          onToggle: () => setRailFold(`lanes-merged:${projectKey}`, !open),
          cleanUps,
          rows: merged.map((lane) => (
            <div key={lane.id} className="tree-facts" data-testid="source-lane-merged" data-lane-branch={lane.branch ?? undefined}>
              <span className="tree-branch scm-truncate" title={lane.path}>{lane.branch ?? lane.path}</span>
              <button type="button" className="tree-link" onClick={() => onOpen(lane)}>
                Open worktree
              </button>
            </div>
          )),
        }}
      />
    </div>
  );
}
