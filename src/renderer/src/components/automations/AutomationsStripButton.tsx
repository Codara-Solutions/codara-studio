import type React from "react";
import { requestAutomationFocus } from "./focus-request";
import { AutomationsGlyph } from "./AutomationsGlyph";
import { useAutomationsStatus } from "./useAutomationsStatus";
import { useTip } from "../tooltip/Tooltip";

export default function AutomationsStripButton({
  workspaceId,
}: {
  workspaceId: string;
}): React.ReactElement {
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
        <span className="automation-label">Auto</span>
      </button>
    </div>
  );
}
