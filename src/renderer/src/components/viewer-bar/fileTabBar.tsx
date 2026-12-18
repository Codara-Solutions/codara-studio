import { createContext, useContext, type ReactNode, type RefObject } from "react";
import { CopyIcon, ExitFullScreenIcon, FullScreenIcon } from "../Preview/toolbar/icons";
import { FIND_CHORD } from "../find/find-router";
import { zoomPercent } from "../zoom/zoom-math";
import { openInAppRow, revealLabel, type BackgroundChoice } from "./fileMenus";
import { FolderIcon, LinkIcon, SearchIcon } from "./icons";
import { ESCAPE, type MenuItemRow, type ViewMenuSpec, type ZoomRowSpec } from "./menuModel";
import ViewerBar, { ZoomChip, type BarNotice } from "./ViewerBar";
import type { ViewerZoomHandle } from "./viewerControls";
import "./file-tab-bar.css";

// What a file tab gives the viewers that draw their own bar (a spreadsheet,
// an image, a player, a board): the tab's full screen, whether it is on
// screen, and the rows every file has (Copy path, Reveal, Find). The viewer
// adds what only it knows: what the file is, its zoom, its own control.

export interface FileTabBar {
  background: BackgroundChoice;
  path: string;
  platform: string;
  /** The tab is on screen; its menu closes as it hides. */
  shown: boolean;
  fullscreen: boolean;
  toggleFullscreen: () => void;
  /** The pane, which a sub-menu stays inside. */
  boundsRef: RefObject<HTMLElement | null>;
  /** "Copied", for a moment after a copy. */
  notice: BarNotice | null;
  /**
   * Puts a word on View for a moment (`ms`, else the tab's usual moment);
   * the tab owns it, so two copies in a row share one timer.
   */
  say: (text: string, ok: boolean, ms?: number) => void;
  menuZIndex?: number;
  copyPath: () => void;
  /** Puts this text on the clipboard; the bar says "Copied" as for Copy path. */
  copyText: (text: string) => void;
  /** Open in default app: null for a remote file or a type not on the allow list. */
  openInApp: (() => void) | null;
  /** Reveal in the file manager: null for a remote file, which it cannot show. */
  reveal: (() => void) | null;
  find: () => void;
}

export const FileTabBarContext = createContext<FileTabBar | null>(null);

export function useFileTabBar(): FileTabBar | null {
  return useContext(FileTabBarContext);
}

/** Full screen, always the View section's last row. Esc leaves it; F11 is not bound for files. */
export function fullscreenRow(on: boolean, toggle: () => void): MenuItemRow {
  return {
    id: "fullscreen",
    icon: on ? <ExitFullScreenIcon size={13} /> : <FullScreenIcon size={13} />,
    label: on ? "Leave full screen" : "Full screen",
    chord: on ? ESCAPE : undefined,
    onSelect: toggle,
  };
}

export function copyPathRow(copy: () => void): MenuItemRow {
  return { id: "copy-path", icon: <LinkIcon />, label: "Copy path", onSelect: copy };
}

/** Copy as Markdown and Copy as Markdown table, first in Share. */
export function copyMarkdownRow(id: string, label: string, copy: () => void): MenuItemRow {
  return { id, icon: <CopyIcon size={13} />, label, onSelect: copy };
}

export function revealRow(platform: string, reveal: () => void): MenuItemRow {
  return { id: "reveal", icon: <FolderIcon />, label: revealLabel(platform), onSelect: reveal };
}

/** Copy path, Open in default app (where the tab offers it) and the reveal row, the end of Share. */
export function fileShareRows(tab: FileTabBar): MenuItemRow[] {
  const rows = [copyPathRow(tab.copyPath)];
  if (tab.openInApp) rows.push(openInAppRow(tab.openInApp));
  if (tab.reveal) rows.push(revealRow(tab.platform, tab.reveal));
  return rows;
}

export function findRow(find: () => void): MenuItemRow {
  return { id: "find", icon: <SearchIcon />, label: "Find", chord: FIND_CHORD, onSelect: find };
}

export function zoomRow(zoom: ViewerZoomHandle | null | undefined): ZoomRowSpec | null {
  if (!zoom) return null;
  return {
    text: zoomPercent(zoom.level),
    onZoomOut: () => zoom.apply("out"),
    onZoomIn: () => zoom.apply("in"),
    onReset: () => zoom.apply("reset"),
    focus: zoom.focus,
  };
}

/** The zoom chip: a click goes back to how the file opened, and the keys go back to the viewer. */
export function zoomChip(zoom: ViewerZoomHandle | null | undefined): ReactNode {
  if (!zoom) return null;
  return (
    <ZoomChip
      text={zoomPercent(zoom.level)}
      onReset={() => {
        zoom.apply("reset");
        zoom.focus();
      }}
    />
  );
}

/** The viewer bar of a file tab: full screen draws it in place, and its menu goes above. */
export function FileTabViewerBar({
  tab,
  left,
  control,
  chip,
  menu,
}: {
  tab: FileTabBar;
  left?: ReactNode;
  control?: ReactNode;
  chip?: ReactNode;
  menu: ViewMenuSpec;
}) {
  return (
    <ViewerBar
      left={left}
      control={control}
      chip={chip}
      menu={menu}
      boundsRef={tab.boundsRef}
      notice={tab.notice}
      forceLocal={tab.fullscreen}
      menuZIndex={tab.menuZIndex}
      shown={tab.shown}
    />
  );
}
