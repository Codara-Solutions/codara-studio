import type { ReactNode } from "react";
import { RangeControl } from "../settings/SettingsPrimitives";
import { copyMarkdownRow, copyPathRow, findRow, fullscreenRow, revealRow, zoomRow, type FileTabBar } from "./fileTabBar";
import type { MenuCustomRow, MenuItemRow, ViewMenuSpec } from "./menuModel";
import type { ViewerZoomHandle } from "./viewerControls";

// The View menus of the media viewers and the board: an image, a video, a
// sound and a .coraboard. Each holds only what the viewer could already do:
// an image's actual pixels (its double-click), a player's volume, picture in
// picture and full screen (the player's own controls and the old floating
// button), a board's zoom (its plus, minus and fit buttons).

/** "86 KB", "1.2 MB": a file's size as the bar says it. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  const shown = (value: number) => (value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value)));
  let value = bytes / 1024;
  let unit = 0;
  // Rounded first: 1,048,575 bytes is "1 MB", not "1024 KB".
  while (Number(shown(value)) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${shown(value)} ${units[unit]}`;
}

/** "PNG · 86 KB": the file's type, from its name, and its size when known. */
export function typeAndSize(path: string, size: number | null | undefined): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  const type = dot > 0 ? name.slice(dot + 1).toUpperCase() : "";
  return [type, size != null ? formatSize(size) : ""].filter(Boolean).join(" · ");
}

/** "0:08", "1:02:03": a player's time. */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** "1×", "1.5×": a player's speed. */
export function formatSpeed(rate: number): string {
  return `${Number(rate.toFixed(2))}×`;
}

export function imageViewMenu({
  zoom,
  actualPixels,
  tab,
}: {
  zoom: ViewerZoomHandle | null;
  actualPixels: () => void;
  tab: FileTabBar;
}): ViewMenuSpec {
  return {
    zoom: zoomRow(zoom),
    view: [
      {
        id: "actual-pixels",
        icon: <ActualPixelsIcon />,
        label: "Actual pixels",
        title: "One image pixel per screen pixel. A double-click on the image does it too",
        onSelect: actualPixels,
      },
      fullscreenRow(tab.fullscreen, tab.toggleFullscreen),
    ],
    share: [copyPathRow(tab.copyPath), revealRow(tab.platform, tab.reveal)],
  };
}

export interface PlayerMenuInput {
  video: boolean;
  tab: FileTabBar;
  volume: MenuCustomRow;
  /** Picture in picture: null where the player cannot have it (a sound, or not supported). */
  pip: { on: boolean; toggle: () => void } | null;
}

export function playerViewMenu({ video, tab, volume, pip }: PlayerMenuInput): ViewMenuSpec {
  const view: MenuItemRow[] = [];
  if (pip) {
    view.push({ id: "pip", icon: <PipIcon />, label: "Picture in picture", checked: pip.on, onSelect: pip.toggle });
  }
  // A sound has nothing to see bigger.
  if (video) view.push(fullscreenRow(tab.fullscreen, tab.toggleFullscreen));
  return {
    playback: [volume],
    view,
    share: [copyPathRow(tab.copyPath), revealRow(tab.platform, tab.reveal)],
  };
}

export function boardViewMenu({
  zoom,
  tab,
  markdown,
}: {
  zoom: ViewerZoomHandle | null;
  tab: FileTabBar;
  /** The board's cards and links as an outline (boardMarkdown). */
  markdown?: () => string;
}): ViewMenuSpec {
  const share: MenuItemRow[] = [];
  if (markdown) {
    share.push({
      ...copyMarkdownRow("copy-markdown", "Copy as Markdown", () => tab.copyText(markdown())),
      title: "The cards and their links as an outline, for an agent or a note",
    });
  }
  share.push(copyPathRow(tab.copyPath), revealRow(tab.platform, tab.reveal));
  return {
    zoom: zoomRow(zoom),
    view: [fullscreenRow(tab.fullscreen, tab.toggleFullscreen)],
    share,
    tools: [findRow(tab.find)],
  };
}

/** The speed chip of a player: what speed it plays at; a click goes back to 1×. */
export function SpeedChip({ rate, onReset }: { rate: number; onReset: () => void }) {
  const text = formatSpeed(rate);
  return (
    <button
      type="button"
      className="bp-chip viewer-bar__chip"
      data-testid="viewer-speed"
      title="Playback speed (the player's own menu sets it). Click to go back to 1×"
      aria-label={`Speed ${text}, reset`}
      onClick={onReset}
    >
      <SpeedIcon />
      <span>{text}</span>
    </button>
  );
}

/**
 * The volume, as a slider row of the menu. The row is a menu item, so the
 * arrows up and down reach it; left and right change the volume.
 */
export function volumeRow(volume: number, setVolume: (next: (current: number) => number) => void): MenuCustomRow {
  const percent = Math.round(volume * 100);
  // From the player's volume now, not this render's: two quick presses are two steps.
  const step = (delta: number) => setVolume((current) => Math.min(1, Math.max(0, Math.round((current + delta) * 20) / 20)));
  return {
    kind: "custom",
    id: "volume",
    render: () => (
      <div
        role="menuitem"
        tabIndex={-1}
        className="spark-menu-item view-menu__slider"
        aria-label={`Volume, ${percent}%`}
        title="Left and right arrows change it"
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          event.stopPropagation();
          step(event.key === "ArrowRight" ? 0.05 : -0.05);
        }}
      >
        <span className="bp-menu__icon">
          <VolumeIcon />
        </span>
        <span className="bp-menu__label">Volume</span>
        <RangeControl
          ariaLabel="Volume"
          tabIndex={-1}
          hidden
          valueClassName="view-menu__value"
          min={0}
          max={100}
          step={1}
          value={percent}
          display={`${percent}%`}
          onChange={(next) => setVolume(() => next / 100)}
        />
      </div>
    ),
  };
}

// The glyphs, as the design round drew them on the 14px grid with the 1.2
// stroke of ../Preview/toolbar/icons.tsx.

function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

function ActualPixelsIcon() {
  return (
    <Glyph>
      <path d="M3 4.4 L4.6 3.2 V10.8" />
      <circle cx="7" cy="5.6" r="0.75" fill="currentColor" stroke="none" />
      <circle cx="7" cy="8.6" r="0.75" fill="currentColor" stroke="none" />
      <path d="M9.4 4.4 L11 3.2 V10.8" />
    </Glyph>
  );
}

function PipIcon() {
  return (
    <Glyph>
      <rect x="1.8" y="2.5" width="10.4" height="9" rx="1" />
      <rect x="6.8" y="6.8" width="4" height="3.2" rx="0.5" fill="currentColor" stroke="none" opacity="0.6" />
    </Glyph>
  );
}

function VolumeIcon() {
  return (
    <Glyph>
      <path d="M2 5.4 H4.2 L7 3 V11 L4.2 8.6 H2 Z" />
      <path d="M9.2 5.1 a2.7 2.7 0 0 1 0 3.8" />
      <path d="M10.8 3.5 a5 5 0 0 1 0 7" />
    </Glyph>
  );
}

function SpeedIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth={1.2} strokeLinecap="round" aria-hidden>
      <path d="M2.2 10 a4.8 4.8 0 1 1 9.6 0" />
      <path d="M7 10 L9.4 6.4" />
      <circle cx="7" cy="10" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}
