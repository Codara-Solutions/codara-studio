import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { CheckIcon, ChevronDownIcon } from "../Preview/toolbar/icons";
import { DockablePaneBar } from "../../tabs/dockChromeSlot";
import { ViewIcon, ZoomIcon } from "./icons";
import ViewMenu from "./ViewMenu";
import { focusToReturn, RESET_TO_OPENED, type ViewMenuSpec } from "./menuModel";
import "../Preview/browser-pane.css";
import "./viewer-bar.css";

/** A word the View button shows for a moment after a row ran: "Copied", or "Copy failed". */
export interface BarNotice {
  text: string;
  /** Whether the row did what it said; only then does View show a check mark. */
  ok: boolean;
}

// The one bar every viewer has (DESIGN.md, "Viewer bar and View menu"):
// what the file is on the left, then on the right the type's own control,
// the zoom chip and View, which opens the View menu. 32px, one line. Docked,
// its controls move into the pane's chrome band like any pane bar.

export default function ViewerBar({
  left,
  control,
  chip,
  menu,
  viewButtonRef,
  boundsRef,
  notice,
  forceLocal,
  menuZIndex,
  shown,
}: {
  left?: ReactNode;
  /** The type's own control: Preview / Edit, Table / Source, the sheet. */
  control?: ReactNode;
  chip?: ReactNode;
  menu: ViewMenuSpec;
  viewButtonRef?: RefObject<HTMLButtonElement>;
  /** The pane, which a sub-menu stays inside. */
  boundsRef?: RefObject<HTMLElement | null>;
  notice?: BarNotice | null;
  forceLocal?: boolean;
  menuZIndex?: number;
  /**
   * Whether the bar's tab is on screen. A hidden tab stays mounted, and its
   * menu, drawn on the page body, would float over the next tab and keep
   * its keys: it closes as the tab hides. Required, so no viewer forgets it.
   */
  shown: boolean;
}) {
  return (
    <DockablePaneBar className="viewer-bar" style={{ gap: 6, padding: "0 6px 0 10px" }} forceLocal={forceLocal}>
      {left}
      <span className="viewer-bar__spacer" />
      {control}
      {chip}
      <ViewMenuButton
        menu={menu}
        viewButtonRef={viewButtonRef}
        boundsRef={boundsRef}
        notice={notice}
        menuZIndex={menuZIndex}
        shown={shown}
      />
    </DockablePaneBar>
  );
}

/**
 * View and the View menu it opens. The viewer bar ends with it; the browser
 * pane, which keeps its own address bar, puts it among its tools.
 */
export function ViewMenuButton({
  menu,
  viewButtonRef,
  boundsRef,
  notice,
  menuZIndex,
  shown,
}: {
  menu: ViewMenuSpec;
  viewButtonRef?: RefObject<HTMLButtonElement>;
  boundsRef?: RefObject<HTMLElement | null>;
  notice?: BarNotice | null;
  menuZIndex?: number;
  /** Whether its tab is on screen: the menu closes as the tab hides. */
  shown: boolean;
}) {
  const ownRef = useRef<HTMLButtonElement>(null);
  const anchorRef = viewButtonRef ?? ownRef;
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);
  // Where focus was before View took it: the editor or the page. A row that
  // ran gives it back there, so typing and the zoom keys still land.
  const returnRef = useRef<Element | null>(null);
  // A zoom step from the menu ran while it was open. As it closes, focus goes
  // to the zoomed viewer, so the next zoom key zooms the document and not the
  // window (the old toolbar's steps did the same).
  const zoomedRef = useRef(false);
  const zoom = menu.zoom;
  const step = (run: () => void) => () => {
    zoomedRef.current = true;
    run();
  };
  const spec: ViewMenuSpec = zoom
    ? { ...menu, zoom: { ...zoom, onZoomOut: step(zoom.onZoomOut), onZoomIn: step(zoom.onZoomIn), onReset: step(zoom.onReset) } }
    : menu;
  const focusZoomed = () => {
    if (!zoomedRef.current || !zoom?.focus) return false;
    zoom.focus();
    return true;
  };
  const done = () => {
    setOpen(false);
    if (focusZoomed()) return;
    const back = returnRef.current;
    const target = back instanceof HTMLElement && back.isConnected && back !== document.body ? back : anchorRef.current;
    target?.focus({ preventScroll: true });
  };
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="bp-tool viewer-bar__view"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="View"
        title="Zoom, view, share and tools"
        onMouseDown={(event) => {
          if (open) return;
          returnRef.current = focusToReturn(document.activeElement);
          // Given focus by the keyboard (Escape hands it back), View keeps that
          // focus through a click, and the first row would take its focus ring
          // as the menu opens. Blurred here, the click focuses it as a mouse does.
          if (document.activeElement === event.currentTarget) event.currentTarget.blur();
        }}
        onKeyDown={(event) => {
          if (!open && (event.key === "Enter" || event.key === " ")) returnRef.current = event.currentTarget;
        }}
        onClick={() => {
          if (!open) zoomedRef.current = false;
          setOpen(!open);
        }}
      >
        {notice?.ok ? <CheckIcon size={13} /> : <ViewIcon size={13} />}
        <span className="bp-tool__label">{notice?.text ?? "View"}</span>
        <ChevronDownIcon size={10} />
      </button>
      <span className="spark-sr-only" aria-live="polite">
        {notice?.text ?? ""}
      </span>
      <AnchoredMenu
        anchorRef={anchorRef}
        open={open && shown}
        onClose={(reason) => {
          // Escape: a keyboard user lands back on View, or on the viewer after
          // a zoom step. A click elsewhere (another pane's View too) leaves
          // focus where that click puts it.
          const inside = menuRef.current?.contains(document.activeElement) ?? false;
          setOpen(false);
          if (inside && reason === "escape" && !focusZoomed()) anchorRef.current?.focus();
        }}
        className="spark-menu bp-menu"
        role="menu"
        ariaLabel="View"
        placement="below"
        align="end"
        zIndex={menuZIndex}
        menuItems
      >
        <div ref={menuRef}>
          <ViewMenu spec={spec} boundsRef={boundsRef} onDone={done} />
        </div>
      </AnchoredMenu>
    </>
  );
}

/**
 * The zoom level, always shown, 100% too. A click goes back to how the file
 * opened; minus and plus are in the View menu and on the keys.
 */
export function ZoomChip({
  text,
  onReset,
  resetHint = RESET_TO_OPENED,
}: {
  text: string;
  onReset: () => void;
  /** What the click does, for the tooltip; a browser tab says "Click to reset to 100%". */
  resetHint?: string;
}) {
  return (
    <button
      type="button"
      className="bp-chip viewer-bar__chip"
      data-testid="viewer-zoom-level"
      title={`Zoom. Ctrl + wheel, Ctrl + and Ctrl −. ${resetHint}`}
      aria-label={`Zoom ${text}, reset`}
      onClick={onReset}
    >
      <ZoomIcon size={12} />
      <span>{text}</span>
    </button>
  );
}
