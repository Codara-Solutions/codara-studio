import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { CheckIcon } from "../Preview/toolbar/icons";
import { DockablePaneBar } from "../../tabs/dockChromeSlot";
import ZoomControl from "../zoom/ZoomControl";
import { MoreIcon } from "./icons";
import ViewMenu from "./ViewMenu";
import { focusToReturn, liftBarRows, rowShortcut, type MenuItemRow, type ViewMenuSpec } from "./menuModel";
import "../Preview/browser-pane.css";
import "./viewer-bar.css";

/** A word the "..." button shows for a moment after a row ran: "Copied", or "Copy failed". */
export interface BarNotice {
  text: string;
  /** Whether the row did what it said; only then does it show a check mark. */
  ok: boolean;
}

// The one bar every viewer has (DESIGN.md, "Viewer bar and View menu"):
// what the file is on the left, then on the right the type's own control, the
// zoom, Find, Full screen and "...", which opens the View menu. 32px, one line.
// Docked, its controls move into the pane's chrome band like any pane bar.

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
  const { menu: rest, rows } = liftBarRows(menu);
  return (
    <DockablePaneBar
      className="viewer-bar"
      // The open tab above has the file's own ground and runs straight into the bar.
      style={{ gap: 4, padding: "0 6px 0 8px", background: "var(--bg)", borderBottom: "1px solid var(--rule)" }}
      forceLocal={forceLocal}
    >
      {left}
      <span className="viewer-bar__spacer" />
      {control}
      {chip}
      {menu.zoom ? <ZoomControl zoom={menu.zoom} shown={shown} menuZIndex={menuZIndex} /> : null}
      {rows.map((row) => (
        <BarTool key={row.id} row={row} />
      ))}
      <ViewMenuButton
        menu={rest}
        viewButtonRef={viewButtonRef}
        boundsRef={boundsRef}
        notice={notice}
        menuZIndex={menuZIndex}
        shown={shown}
      />
    </DockablePaneBar>
  );
}

/** Find or Full screen, as an icon. A press leaves focus in the file, so typing and its keys still land there. */
function BarTool({ row }: { row: MenuItemRow }) {
  const keys = row.chord ? rowShortcut(row.chord) : null;
  return (
    <button
      type="button"
      className="bp-tool bp-tool--icon viewer-bar__tool"
      data-bar-tool={row.id}
      aria-label={row.label}
      aria-keyshortcuts={keys?.aria}
      title={keys ? `${row.label} (${keys.caps.join(" ")})` : row.label}
      disabled={row.disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={row.onSelect}
    >
      {row.icon}
    </button>
  );
}

/**
 * The "..." button and the View menu it opens. The viewer bar ends with it; the browser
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
  const done = () => {
    setOpen(false);
    const back = returnRef.current;
    const target = back instanceof HTMLElement && back.isConnected && back !== document.body ? back : anchorRef.current;
    target?.focus({ preventScroll: true });
  };
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`bp-tool viewer-bar__view${notice ? "" : " bp-tool--icon"}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="View"
        title="View, copy and more"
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
          setOpen(!open);
        }}
      >
        {notice?.ok ? <CheckIcon size={13} /> : <MoreIcon />}
        {notice ? <span className="bp-tool__label">{notice.text}</span> : null}
      </button>
      <span className="spark-sr-only" aria-live="polite">
        {notice?.text ?? ""}
      </span>
      <AnchoredMenu
        anchorRef={anchorRef}
        open={open && shown}
        onClose={(reason) => {
          // Escape: a keyboard user lands back on the button. A click elsewhere (another pane's View too) leaves
          // focus where that click puts it.
          const inside = menuRef.current?.contains(document.activeElement) ?? false;
          setOpen(false);
          if (inside && reason === "escape") anchorRef.current?.focus();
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
          <ViewMenu spec={menu} boundsRef={boundsRef} onDone={done} />
        </div>
      </AnchoredMenu>
    </>
  );
}
