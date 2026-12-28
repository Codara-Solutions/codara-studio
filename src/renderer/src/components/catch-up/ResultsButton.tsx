import { lazy, Suspense, useEffect, useState } from "react";
import type { SessionResultGroup } from "@shared/session-results";
import { getAgentBoardSources } from "../agent-board/agentBoardSources";

const ResultsDrawer = lazy(() => import("./ResultsDrawer"));

const PREVIEWS = 3;

// Small pictures of a turn's own images. Main decides which files it may
// read (resultFile), so a remote or missing one simply has no picture.
function usePreviews(paths: string[], workspaceId: string | undefined, cwd: string | null, paneId: string | undefined, at: number | null) {
  const [shown, setShown] = useState<Record<string, string | null>>({});
  const key = [workspaceId, cwd, paneId, at, ...paths].join("\u0000");
  useEffect(() => {
    if (!workspaceId) return;
    let alive = true;
    for (const path of paths) {
      void (async () => window.spark.catchUp.resultFile(workspaceId, cwd, path, true, paneId))().catch(() => null)
        .then(file => { if (alive) setShown(before => ({ ...before, [path]: file?.image ?? null })); });
    }
    return () => { alive = false; };
  }, [key]);
  return shown;
}

export default function ResultsButton({ groups, group, cwd, workspaceId, paneId, caption }: {
  caption?: string;
  groups: SessionResultGroup[];
  group: SessionResultGroup;
  cwd: string | null;
  workspaceId?: string;
  paneId?: string;
}) {
  const [open, setOpen] = useState<{ workspaceId: string | null } | null>(null);
  const items = group.items;
  const label = (["image", "report"] as const).map(kind => {
    const count = new Set(items.filter(item => item.kind === kind).map(item => item.text)).size;
    return count ? count + " " + kind + (count > 1 ? "s" : "") : "";
  }).filter(Boolean).join(" · ") || "View files";
  const images = workspaceId && !caption ? [...new Set(items.filter(item => item.kind === "image").map(item => item.text))] : [];
  const previews = usePreviews(images.slice(0, PREVIEWS), workspaceId, cwd, paneId, group.at);
  const pictures = images.slice(0, PREVIEWS).filter(path => previews[path] !== null);
  const rest = [images.length > pictures.length && "+" + (images.length - pictures.length), label.split(" · ").find(part => /report/.test(part))]
    .filter(Boolean).join(" · ");
  const show = () => setOpen({ workspaceId: workspaceId ?? getAgentBoardSources().activeWorkspaceId });
  return <>
    {pictures.length > 0 ? <button type="button" className="catch-up__previews" aria-haspopup="dialog"
      aria-label={label} title={label} onClick={show}>
      {pictures.map(path => <span key={path} className="catch-up__preview">
        {previews[path] && <img src={previews[path]} alt="" draggable={false} />}
      </span>)}
      {rest && <span className="catch-up__preview-rest">{rest}</span>}
    </button> : <button type="button" className={workspaceId ? "catch-up__switch" : "chat-diff-open"}
      aria-haspopup="dialog" onClick={show}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 2h12v12H2zM2 7h12M7 7v7" />
      </svg>{caption ?? label}
    </button>}
    {open && <Suspense fallback={<span role="status">Opening results…</span>}>
      <ResultsDrawer paneId={paneId} groups={groups} initial={group.index} workspaceId={open.workspaceId} cwd={cwd} close={() => setOpen(null)} />
    </Suspense>}
  </>;
}
