import { lazy, Suspense, useState } from "react";
import type { SessionResultGroup } from "@shared/session-results";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";

const ResultsDrawer = lazy(() => import("./ResultsDrawer"));

export default function ResultsButton({ groups, group, cwd, workspaceId, paneId }: {
  groups: SessionResultGroup[];
  group: SessionResultGroup;
  cwd: string | null;
  workspaceId?: string;
  paneId?: string;
}) {
  const [open, setOpen] = useState<{ workspaceId: string | null } | null>(null);
  const items = workspaceId ? groups.flatMap(entry => entry.items) : group.items;
  const label = (["image", "report"] as const).map(kind => {
    const count = new Set(items.filter(item => item.kind === kind).map(item => item.text)).size;
    return count ? count + " " + kind + (count > 1 ? "s" : "") : "";
  }).filter(Boolean).join(" · ") || "View files";
  return <>
    <button type="button" className={workspaceId ? "catch-up__switch" : "chat-diff-open"}
      aria-haspopup="dialog" onClick={() => setOpen({ workspaceId: workspaceId ?? getAgentBoardSources().activeWorkspaceId })}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 2h12v12H2zM2 7h12M7 7v7" />
      </svg>{label}
    </button>
    {open && <Suspense fallback={<span role="status">Opening results…</span>}>
      <ResultsDrawer paneId={paneId} groups={groups} initial={group.index} workspaceId={open.workspaceId} cwd={cwd} close={() => setOpen(null)} />
    </Suspense>}
  </>;
}
