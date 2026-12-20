import { useRef, useState } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { WORKSPACE_VIEWS, type WorkspaceView } from "./workspace-views";

export default function WorkspaceViewPicker({ view, choose }: { view: WorkspaceView; choose(view: WorkspaceView): void }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" ref={anchor} className="catch-up__switch workspace-view-picker"
      aria-label="Workspace view" title="Choose a view for this workspace" aria-expanded={open} aria-haspopup="listbox"
      onClick={() => setOpen(!open)}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      View
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
        <path d="M2 4l4 4 4-4" />
      </svg>
    </button>
    <AnchoredMenu anchorRef={anchor} open={open} align="end" placement="below" className="spark-menu"
      role="listbox" ariaLabel="Workspace view" onClose={reason => {
        setOpen(false);
        if (reason === "escape") anchor.current?.focus();
      }}>
      <div style={{ minWidth: 146, padding: 4 }}>
        {(Object.keys(WORKSPACE_VIEWS) as WorkspaceView[]).map(key => (
          <button type="button" key={key} role="option" aria-selected={view === key} className="spark-menu-item"
            onClick={() => { choose(key); setOpen(false); anchor.current?.focus(); }}>
            {WORKSPACE_VIEWS[key]}
            {view === key && <span aria-hidden style={{ marginLeft: "auto" }}>✓</span>}
          </button>
        ))}
      </div>
    </AnchoredMenu>
  </>;
}
