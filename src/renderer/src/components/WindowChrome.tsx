import React, { useEffect, useState } from "react";
import type { NavigationTarget, ResolvedRunQuestion } from "@shared/types";
import NotificationCenter from "../notifications/NotificationCenter";
import { useTip } from "./tooltip/Tooltip";
import type { CommandId } from "../shortcuts/commands";
import { IS_MAC } from "../shortcuts/platform";
import type { NavigateTo, NotifyTargetStatus } from "../notifications/routing";
import type { NotifyWorkspaceMeta } from "../notifications/center-view";

type AppRegionStyle = React.CSSProperties & {
  WebkitAppRegion?: "drag" | "no-drag";
};

function GearIcon({ size = 14 }: { size?: number }) {
  // Classic 8-tooth cog with a center hub. Strokes only — matches the chrome's
  // monoline aesthetic. Generated, not lifted, so it stays visually consistent
  // with the other window-chrome glyphs.
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

// Window control glyphs match the Windows 11 convention — single-stroke,
// 10px, centered in a 30×30 button. The maximize/restore glyph swaps
// between a single rounded rect and two overlapping rects when the window
// is maximized so the affordance reads as "restore" at a glance.
function MinimizeIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <line x1="0.5" y1="5" x2="9.5" y2="5" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function MaximizeIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <rect x="0.5" y="0.5" width="9" height="9" rx="0.5" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

function RestoreIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <rect x="0.5" y="2.5" width="7" height="7" rx="0.5" stroke="currentColor" strokeWidth="1" />
      <path d="M2.5 2.5V0.5H9.5V7.5H7.5" stroke="currentColor" strokeWidth="1" fill="none" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
      <line x1="0.5" y1="0.5" x2="9.5" y2="9.5" stroke="currentColor" strokeWidth="1" />
      <line x1="9.5" y1="0.5" x2="0.5" y2="9.5" stroke="currentColor" strokeWidth="1" />
    </svg>
  );
}

interface PanelToggleProps {
  on: boolean;
  side: "left" | "right";
  onClick: () => void;
  title: string;
  command: CommandId;
}

function PanelToggle({ on, side, onClick, title, command }: PanelToggleProps) {
  const fillColor = on ? "var(--accent)" : "currentColor";
  const fillOpacity = on ? 1 : 0.55;
  const [hover, setHover] = useState(false);
  const tip = useTip(title, command);
  return (
    <button
      type="button"
      data-window-control
      onClick={onClick}
      aria-label={title}
      {...tip}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={
        {
          appearance: "none",
          width: 30,
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: hover ? "var(--hover)" : "transparent",
          border: "none",
          color: on ? "var(--ink)" : "var(--ink-dim)",
          cursor: "default",
          padding: 0,
          WebkitAppRegion: "no-drag",
          transition:
            "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
        } as AppRegionStyle
      }
    >
      <svg width="15" height="12" viewBox="0 0 18 14" fill="none">
        <rect x="1.5" y="1.5" width="15" height="11" rx="2" stroke="currentColor" strokeWidth="1" />
        {side === "left" ? (
          <rect x="2.75" y="2.75" width="3.2" height="8.5" rx="0.8" fill={fillColor} fillOpacity={fillOpacity} />
        ) : (
          <rect
            x="12.05"
            y="2.75"
            width="3.2"
            height="8.5"
            rx="0.8"
            fill={fillColor}
            fillOpacity={fillOpacity}
          />
        )}
      </svg>
    </button>
  );
}

// Generic chrome button used by the gear and the three window controls.
// `danger` reddens the hover background (used for Close to match the
// Windows 11 affordance).
function ChromeButton({
  title,
  command,
  onClick,
  danger,
  children,
}: {
  title: string;
  command?: CommandId;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  const [hover, setHover] = useState(false);
  // Close uses the Windows 11 red affordance; express it via the --danger
  // token (color-mixed darker for a solid hover plate) and place the ink on
  // it as a token mix so the glyph stays legible across the light themes too.
  const hoverBg = danger ? "color-mix(in oklch, var(--danger) 78%, var(--bg))" : "var(--hover)";
  const hoverFg = danger ? "color-mix(in oklab, var(--bg) 92%, var(--danger))" : "var(--ink)";
  const tip = useTip(title, command);
  return (
    <button
      type="button"
      data-window-control
      aria-label={title}
      {...tip}
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={
        {
          appearance: "none",
          width: 30,
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: hover ? hoverBg : "transparent",
          border: "none",
          color: hover ? hoverFg : "var(--ink-dim)",
          cursor: "default",
          padding: 0,
          WebkitAppRegion: "no-drag",
          transition:
            "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
        } as AppRegionStyle
      }
    >
      {children}
    </button>
  );
}

interface Props {
  platform?: string;
  leftOn: boolean;
  rightOn: boolean;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onOpenSettings?: () => void;
  // Notification-center wiring (bell + popover in the right-side controls).
  notifyNavigateTo?: NavigateTo;
  notifyResolveQuestion?: (runId: string) => ResolvedRunQuestion | null;
  notifyDescribeTarget?: (target: NavigationTarget) => NotifyTargetStatus;
  notifyWorkspaces?: readonly NotifyWorkspaceMeta[];
}

function CaptionButtons() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let pending = true;
    const controls = window.spark.windowControls;
    const off = controls.onStateChanged((state) => {
      pending = false;
      setMaximized(state.maximized);
    });
    void controls.isMaximized().then((value) => {
      if (pending) setMaximized(value);
    }).catch(() => undefined);
    return () => {
      pending = false;
      off();
    };
  }, []);

  const controls = window.spark.windowControls;
  return (
    <div className="window-caption-buttons">
      <ChromeButton title="Minimize" onClick={() => void controls.minimize().catch(() => undefined)}>
        <MinimizeIcon />
      </ChromeButton>
      <ChromeButton
        title={maximized ? "Restore" : "Maximize"}
        onClick={() => void controls.toggleMaximize().catch(() => undefined)}
      >
        {maximized ? <RestoreIcon /> : <MaximizeIcon />}
      </ChromeButton>
      <ChromeButton title="Close window" onClick={() => void controls.close().catch(() => undefined)} danger>
        <CloseIcon />
      </ChromeButton>
    </div>
  );
}

// The main shell may never mount if workspace loading fails.
export function StartupChrome() {
  return (
    <div className="window-chrome">
      <div className="window-drag" />
      {!IS_MAC && <CaptionButtons />}
    </div>
  );
}

// Memoized: App passes the `platform` state value, the two visibility
// booleans, and hoisted stable callbacks. So the title-bar chrome only
// re-renders when a panel is toggled — not on every unrelated App re-render.
function WindowChrome({
  platform,
  leftOn,
  rightOn,
  onToggleLeft,
  onToggleRight,
  onOpenSettings,
  notifyNavigateTo,
  notifyResolveQuestion,
  notifyDescribeTarget,
  notifyWorkspaces,
}: Props) {
  // The native buttons hide in full screen and stay the same physical size when the UI zooms.
  React.useLayoutEffect(() => {
    if (platform !== "darwin") return;
    const style = document.documentElement.style;
    const controls = window.spark.windowControls;
    let fullScreen = false;
    let pending = true;
    const reserve = () => style.setProperty("--mac-inset", fullScreen ? "0px" : `${82 / window.spark.view.getZoomFactor()}px`);
    const off = controls.onStateChanged((state) => {
      pending = false;
      fullScreen = state.fullScreen;
      reserve();
    });
    // A renderer reload may already be in full screen. A newer event wins.
    void controls.isFullScreen?.().then((value) => {
      if (!pending) return;
      fullScreen = value;
      reserve();
    }).catch(() => undefined);
    reserve();
    window.addEventListener("resize", reserve);
    return () => {
      pending = false;
      off();
      window.removeEventListener("resize", reserve);
      style.removeProperty("--mac-inset");
    };
  }, [platform]);

  return (
    <div className="window-chrome">
      <PanelToggle on={leftOn} side="left" onClick={onToggleLeft} title="Toggle workspaces" command="sidebar.toggleLeft" />
      <div data-titlebar-trailing>
        <PanelToggle on={rightOn} side="right" onClick={onToggleRight} title="Toggle right sidebar" command="sidebar.toggleRight" />
        <NotificationCenter
          navigateTo={notifyNavigateTo}
          resolveQuestion={notifyResolveQuestion}
          describeTarget={notifyDescribeTarget}
          workspaces={notifyWorkspaces}
        />
        <ChromeButton title="Settings" command="settings.open" onClick={() => onOpenSettings?.()}>
          <GearIcon size={12} />
        </ChromeButton>
        {platform !== "darwin" && <CaptionButtons />}
      </div>
    </div>
  );
}

export default React.memo(WindowChrome);
