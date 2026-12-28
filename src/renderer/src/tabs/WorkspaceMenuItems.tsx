import React from "react";
import { WORKSPACE_VIEWS, type WorkspaceView } from "../components/catch-up/workspace-views";

export interface PaneSource { tabId: string; paneId: string }
export const WorkspaceMenuContext = React.createContext<{
  open(view: WorkspaceView, source?: PaneSource): void;
  browse(source: PaneSource): void;
  resolve(tabId: string, paneId?: string): WorkspaceView | undefined;
  dock(view: WorkspaceView): void;
} | null>(null);

const icons: Record<WorkspaceView, string> = {
  catchUp: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
};

export function WorkspaceToolIcon({ view }: { view: WorkspaceView }) {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={icons[view]} />
  </svg>;
}

/** `source` is the pane a view splits. Without one it opens as a tab. */
export default function WorkspaceMenuItems({ close, source }: { close(): void; source?: PaneSource }) {
  const reveal = React.useContext(WorkspaceMenuContext);
  if (!reveal) return null;
  return <div className="tab-strip-group" role="group" aria-label="Workspace">
    {!source && <hr />}
    {(Object.keys(WORKSPACE_VIEWS) as WorkspaceView[]).map(view => (
      <button type="button" className="spark-menu-item" role="menuitem" key={view}
        onClick={() => { close(); reveal.open(view, source); }}>
        <WorkspaceToolIcon view={view} />
        <span>{WORKSPACE_VIEWS[view]}</span>
      </button>
    ))}
  </div>;
}
