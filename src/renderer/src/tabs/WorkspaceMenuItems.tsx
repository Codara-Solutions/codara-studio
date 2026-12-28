import React from "react";
import { WORKSPACE_VIEWS, type WorkspaceView } from "../components/catch-up/workspace-views";

export interface PaneSource { tabId: string; paneId: string }
export const WorkspaceMenuContext = React.createContext<{
  open(view: WorkspaceView, source?: PaneSource): void;
  dock(view: WorkspaceView): void;
  resolve(tabId: string, paneId?: string): WorkspaceView | undefined;
} | null>(null);

let dragging: WorkspaceView | undefined;
export const draggedWorkspaceView = () => dragging;

const icons: Record<WorkspaceView, string> = {
  board: "M3 4h18v16H3z M8 8v7M12 8v4M16 8v8",
  notebook: "M5 3h14v14l-4 4H5z M15 21v-5h4M9 8h6M9 12h4",
  results: "M4 20V4m0 16h16M9 16v-5m5 5V6m5 10V9",
  catchUp: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
};

export function WorkspaceToolIcon({ view }: { view: WorkspaceView }) {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={icons[view]} />
  </svg>;
}

export default function WorkspaceMenuItems({ close, source }: { close(): void; source?: PaneSource }) {
  const reveal = React.useContext(WorkspaceMenuContext);
  if (!reveal) return null;
  return <div className="tab-strip-group" role="group" aria-label={source ? "Open in split" : "Workspace"}>
    {source ? <div className="tab-strip-heading" role="presentation">Open in split</div> : <hr />}
    {(["board", "notebook", "results", "catchUp"] as const).map(view => (
      <button type="button" className="spark-menu-item" role="menuitem" key={view}
        draggable
        onDragStart={event => {
          dragging = view;
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-codara-workspace-view", view);
        }}
        onDragEnd={() => { dragging = undefined; close(); }}
        onClick={() => { close(); reveal.open(view, source); }}>
        <WorkspaceToolIcon view={view} />
        <span>{view !== "notebook" ? WORKSPACE_VIEWS[view] : source ? "Workspace notebook" : "Notebook"}</span>
      </button>
    ))}
  </div>;
}
