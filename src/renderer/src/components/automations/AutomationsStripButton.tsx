import React, { useRef, useState } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { HistoryIcon } from "../icons";
import { requestAutomationFocus } from "./focus-request";
import { AutomationsGlyph } from "./AutomationsGlyph";
import { useAutomationsStatus } from "./useAutomationsStatus";
import { useTip } from "../tooltip/Tooltip";

export default function AutomationsStripButton({
  workspaceId,
  onOpenRuns,
}: {
  workspaceId: string;
  onOpenRuns: () => void;
}): React.ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { running, blocked, live } = useAutomationsStatus(workspaceId);

  const open = (): void => {
    // Land the Automations page on the live automation when there is one.
    if (live) requestAutomationFocus(live.id);
    window.dispatchEvent(new CustomEvent("spark:open-automations-tab"));
  };

  const label = blocked
    ? `"${blocked.name}" needs you. Open the Automations tab`
    : running
      ? `"${running.name}" is running. Open the Automations tab`
      : "Open the Automations tab";
  const tip = useTip(label, "automations.open");

  return (
    <div className="tab-strip-automations">
      <button type="button" className="spark-tabbar-new tab-strip-automations__open" aria-label={label} {...tip} onClick={open}>
        {running && !blocked ? (
          <span className="st-spinner" aria-hidden />
        ) : blocked ? (
          <span className="tab-strip-automations__blocked" aria-hidden />
        ) : (
          <AutomationsGlyph size={12} />
        )}
        <span>Auto</span>
      </button>
      <button
        type="button"
        ref={trigger}
        className="spark-tabbar-new"
        aria-label="Automations menu"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        onClick={() => setMenuOpen((value) => !value)}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
          strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="m3 4.5 3 3 3-3" />
        </svg>
      </button>
      <AnchoredMenu
        anchorRef={trigger}
        open={menuOpen}
        onClose={(reason) => {
          setMenuOpen(false);
          if (reason === "escape") trigger.current?.focus();
        }}
        className="tab-strip-menu"
        role="menu"
        ariaLabel="Automations menu"
        placement="below"
        align="end"
        menuItems
      >
        <button type="button" className="spark-menu-item" role="menuitem" aria-label="Archived runs"
          aria-describedby="archived-runs-detail" onClick={() => { setMenuOpen(false); onOpenRuns(); }}>
          <HistoryIcon size={15} />
          <span>
            Archived runs
            <small id="archived-runs-detail">Read past Cora chats and view their boards</small>
          </span>
        </button>
      </AnchoredMenu>
    </div>
  );
}
