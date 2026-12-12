import type { ReactNode } from "react";
import { chordToAria, chordToDisplay, type Chord } from "../../shortcuts/chord";
import { IS_MAC } from "../../shortcuts/platform";

// The View menu of every viewer, as data (DESIGN.md, "Viewer bar and View
// menu"). A viewer lists its rows by section; the order of the sections is
// fixed here, so it is the same in every type: the zoom row (or a media
// viewer's playback rows), View, the type's own section (Data, Present),
// Share, Tools.

export interface MenuOption {
  id: string;
  label: string;
  /** Muted text after the label, as "comma" after Auto-detect. */
  hint?: string;
  selected?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface MenuItemRow {
  kind?: "item";
  id: string;
  icon: ReactNode;
  label: string;
  /**
   * The keys that run it, as the shortcuts table holds them (a binding's
   * chord). Shown one cap per key and said as aria-keyshortcuts. Only keys
   * that work today.
   */
  chord?: Chord;
  /** A toggle: checked or not. */
  checked?: boolean;
  /** The current choice of a list, shown before its sub-menu arrow. */
  value?: string;
  /** Muted monospace text after the label, cut short when long, as the id a row copies. */
  hint?: string;
  /** A list to choose from: the row opens a sub-menu. */
  options?: MenuOption[];
  /**
   * Its options are toggles, several on at once (the columns shown): each is
   * checked or not, and a pick leaves the list open for the next one.
   */
  multiple?: boolean;
  disabled?: boolean;
  title?: string;
  /** Leaves the menu open after the row runs (a toggle someone may flip back). */
  keepOpen?: boolean;
  onSelect?: () => void;
}

/** Anything else that is one row: a speed or volume slider. */
export interface MenuCustomRow {
  kind: "custom";
  id: string;
  render: () => ReactNode;
}

export type MenuRow = MenuItemRow | MenuCustomRow;

export interface ZoomRowSpec {
  /** The level as shown, as "125%". */
  text: string;
  onZoomOut: () => void;
  onZoomIn: () => void;
  /** Back to how the file opened. */
  onReset: () => void;
  /** What a click on the level does, for its tooltip; a browser tab says "Click to reset to 100%". */
  resetHint?: string;
  /**
   * Gives the zoomed viewer focus. Called as the menu closes after a step, so
   * the zoom keys reach the document and not the whole window.
   */
  focus?: () => void;
}

/** What a click on a file's zoom level does: the chip's and the zoom row's tooltip. */
export const RESET_TO_OPENED = "Click to go back to how the file opened";

export interface ViewMenuSpec {
  zoom?: ZoomRowSpec | null;
  /** Video and audio: the speed and volume sliders, in place of the zoom row. */
  playback?: MenuRow[];
  view?: MenuRow[];
  /** The type's own section, between View and Share. */
  extra?: { title: string; rows: MenuRow[] };
  share?: MenuRow[];
  tools?: MenuRow[];
  /** A line at the foot of the menu. */
  note?: string;
}

export type MenuSection =
  | { id: "zoom"; zoom: ZoomRowSpec }
  | { id: "playback" | "view" | "extra" | "share" | "tools"; title: string | null; rows: MenuRow[] };

/** The sections to draw, in the one order every menu follows; empty ones drop. */
export function menuSections(spec: ViewMenuSpec): MenuSection[] {
  const sections: MenuSection[] = [];
  if (spec.zoom) sections.push({ id: "zoom", zoom: spec.zoom });
  else if (spec.playback?.length) sections.push({ id: "playback", title: "Playback", rows: spec.playback });
  if (spec.view?.length) sections.push({ id: "view", title: "View", rows: spec.view });
  if (spec.extra?.rows.length) sections.push({ id: "extra", title: spec.extra.title, rows: spec.extra.rows });
  if (spec.share?.length) sections.push({ id: "share", title: "Share", rows: spec.share });
  if (spec.tools?.length) sections.push({ id: "tools", title: "Tools", rows: spec.tools });
  return sections;
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SubmenuPlacement {
  /** "left": beside the menu; "below": under its row, inside the menu (a narrow pane). */
  side: "left" | "below";
  /** Viewport coordinates of the sub-menu's top left corner. */
  left: number;
  top: number;
}

/** How far a sub-menu beside the menu overlaps the menu's edge, and rises above its row. */
const SIDE_OVERLAP = 2;
const SIDE_RISE = 5;
/** Inset of a dropped sub-menu from the menu's right edge, and its gap under the row. */
const BELOW_INSET = 10;
const BELOW_GAP = 2;

/**
 * Where a sub-menu opens. The View button sits at the pane's right end, so a
 * sub-menu opens to the left of the menu, level with its row. When the pane
 * leaves no room there (a narrow pane), it drops under its row inside the
 * menu, as a menu does at a screen edge. It never leaves `bounds` (the pane)
 * when it fits in it, and rises to stay above the bounds' bottom.
 */
export function placeSubmenu(
  menu: Box,
  row: Box,
  size: { width: number; height: number },
  bounds: Box,
): SubmenuPlacement {
  const sideLeft = menu.left - size.width + SIDE_OVERLAP;
  const fitTop = (top: number) => Math.max(bounds.top, Math.min(top, bounds.bottom - size.height));
  if (sideLeft >= bounds.left) {
    return { side: "left", left: sideLeft, top: fitTop(row.top - SIDE_RISE) };
  }
  const left = Math.max(bounds.left, menu.right - size.width - BELOW_INSET);
  return { side: "below", left, top: fitTop(row.bottom + BELOW_GAP) };
}

/** Escape, as a chord: the key that leaves full screen. */
export const ESCAPE: Chord = { ctrl: false, meta: false, alt: false, shift: false, key: "Escape" };

/**
 * A row's keys, through the shortcuts table's own display and aria helpers:
 * the caps on screen and the aria-keyshortcuts value.
 */
export function rowShortcut(chord: Chord, mac: boolean = IS_MAC): { caps: string[]; aria: string } {
  return { caps: chordToDisplay(chord, mac), aria: chordToAria(chord) };
}

/**
 * Where focus goes back after a row ran: where it was when View was pressed,
 * unless that was inside another menu or on another View button (a click on
 * pane B's View while pane A's menu was open), which would send typing to
 * the wrong pane. Null means View itself.
 */
export function focusToReturn(active: Element | null): Element | null {
  if (!active || active.nodeName === "BODY" || active.nodeName === "HTML") return null;
  if (active.closest('[role="menu"], .viewer-bar__view')) return null;
  return active;
}
