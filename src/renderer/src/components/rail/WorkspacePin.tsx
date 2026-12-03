import { Suspense, lazy, useMemo } from "react";
import { pinAgentAs, unpinAgent, workspacePinKey } from "@shared/agent-inbox";
import type { Workspace } from "@shared/types";
import { updateAgentInbox, useAgentInboxPrefs } from "../agent-board/agentInboxStore";
import { useAgentBoardSources } from "../agent-board/agentBoardSources";
import { pinHolders, useSessionPinRows, visiblePinKeys } from "../agent-board/agentPins";
import PinKey, { usePinChord } from "../agent-board/PinKey";

// Pin as on a workspace row (DESIGN.md, "Pinned sessions have numbers"): the
// same nine numbers as the Agents list, the same grid, the same swap. Alt+N
// then selects the workspace as a click on its row does. The grid loads
// with the first menu that shows it.

export const loadPinAsGrid = () => import("../agent-board/PinAsGrid");
const PinAsGrid = lazy(loadPinAsGrid);

/** The number this workspace holds, or null. */
export function useWorkspacePin(workspaceId: string): number | null {
  return useAgentInboxPrefs().pins[workspacePinKey(workspaceId)] ?? null;
}

/** A pinned workspace's key cap, after its name; nothing when unpinned. */
export function WorkspacePinKey({ workspaceId, color }: { workspaceId: string; color: string | null }) {
  const pin = useWorkspacePin(workspaceId);
  const chord = usePinChord(pin);
  if (pin === null) return null;
  return <PinKey pin={pin} color={color} chord={chord} className="rail-pin-key" />;
}

export function unpinWorkspace(workspaceId: string): void {
  updateAgentInbox((current) => unpinAgent(current, workspacePinKey(workspaceId)));
}

/** The Pin as grid for one workspace, in place of its row menu's list. */
export function WorkspacePinGrid({
  workspace,
  onBack,
  onDone,
}: {
  workspace: Pick<Workspace, "id" | "name">;
  onBack: () => void;
  onDone: () => void;
}) {
  const prefs = useAgentInboxPrefs();
  const rows = useSessionPinRows();
  const { workspaces } = useAgentBoardSources();
  const holders = useMemo(() => pinHolders(prefs, rows, workspaces), [prefs, rows, workspaces]);
  const key = workspacePinKey(workspace.id);
  return (
    <Suspense fallback={null}>
      <PinAsGrid
        name={workspace.name}
        own={prefs.pins[key] ?? null}
        holders={holders}
        onBack={onBack}
        onPick={(number) => {
          onDone();
          const visible = visiblePinKeys(rows, workspaces);
          updateAgentInbox((current) => pinAgentAs(current, key, number, { onBoard: (pinKey) => visible.has(pinKey) }));
        }}
      />
    </Suspense>
  );
}
