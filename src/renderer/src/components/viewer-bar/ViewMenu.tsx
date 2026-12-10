import { Fragment, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CheckIcon } from "../Preview/toolbar/icons";
import { ChevronRightIcon, ZoomIcon } from "./icons";
import {
  menuSections,
  placeSubmenu,
  RESET_TO_OPENED,
  rowShortcut,
  type MenuItemRow,
  type MenuRow,
  type SubmenuPlacement,
  type ViewMenuSpec,
  type ZoomRowSpec,
} from "./menuModel";

// The View menu's content, drawn inside an AnchoredMenu (which walks the rows
// with the arrows, closes on Escape and on a click outside). Rows are the
// browser menus' parts (spark-menu-item, bp-menu__*, spark-kbd): an icon, the
// words, then values and keys, then one end column that holds the check of a
// toggle or the arrow of a sub-menu, so every row ends on one line.

const SUB_ROWS = '[role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])';
/** Where a list starts: its ticked choice, unless that one cannot change (the last shown column). */
export const SUB_START = '[aria-checked="true"]:not([disabled])';

export default function ViewMenu({
  spec,
  onDone,
  boundsRef,
}: {
  spec: ViewMenuSpec;
  /** Closes the menu after a row ran. */
  onDone: () => void;
  /** The pane: a sub-menu stays inside it. */
  boundsRef?: RefObject<HTMLElement | null>;
}) {
  const [openSub, setOpenSub] = useState<string | null>(null);
  const run = (row: MenuItemRow) => {
    if (row.options) {
      setOpenSub((current) => (current === row.id ? null : row.id));
      return;
    }
    if (!row.keepOpen) onDone();
    row.onSelect?.();
  };
  const rootRef = useRef<HTMLDivElement>(null);
  const subId = useId();
  const closeSub = () => {
    const parent = openSub;
    setOpenSub(null);
    if (parent) rootRef.current?.querySelector<HTMLElement>(`[data-view-row="${CSS.escape(parent)}"]`)?.focus();
  };

  const item = (row: MenuItemRow) => {
    const toggle = row.checked !== undefined;
    const keys = row.chord ? rowShortcut(row.chord) : null;
    return (
      <button
        key={row.id}
        type="button"
        role={toggle ? "menuitemcheckbox" : "menuitem"}
        aria-checked={toggle ? row.checked : undefined}
        aria-haspopup={row.options ? "menu" : undefined}
        aria-expanded={row.options ? openSub === row.id : undefined}
        aria-controls={row.options && openSub === row.id ? subId : undefined}
        className={`spark-menu-item${openSub === row.id ? " is-active" : ""}`}
        data-view-row={row.id}
        // The name is the action; the keys are said as its shortcut.
        aria-label={row.value ? `${row.label}, ${row.value}` : row.label}
        aria-description={row.hint}
        aria-keyshortcuts={keys?.aria}
        disabled={row.disabled}
        title={row.title}
        onClick={() => run(row)}
        onFocus={() => {
          if (openSub && openSub !== row.id) setOpenSub(null);
        }}
        onKeyDown={(event) => {
          if (!row.options || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          setOpenSub(row.id);
        }}
      >
        <span className="bp-menu__icon">{row.icon}</span>
        <span className="bp-menu__label">{row.label}</span>
        {row.value ? <span className="view-menu__value">{row.value}</span> : null}
        {row.hint ? <span className="view-menu__value is-mono">{row.hint}</span> : null}
        {keys ? <Keys keys={keys.caps} /> : null}
        <span className="bp-menu__icon view-menu__end">
          {row.options ? <ChevronRightIcon /> : row.checked ? <CheckIcon size={12} /> : null}
        </span>
      </button>
    );
  };
  const rowOf = (row: MenuRow) =>
    row.kind === "custom" ? <Fragment key={row.id}>{row.render()}</Fragment> : item(row);

  const subRow = openSub ? findRow(spec, openSub) : null;
  return (
    <div ref={rootRef} className="view-menu">
      {/* The rows scroll when the window is short; the sub-menu stays outside
          this box so the scroll never clips it. It was placed against its row,
          so a scroll closes it. */}
      <div
        className="view-menu__rows"
        onScroll={() => {
          if (!openSub) return;
          const inSub = rootRef.current?.querySelector(".view-menu__sub")?.contains(document.activeElement) ?? false;
          setOpenSub(null);
          if (inSub) rootRef.current?.querySelector<HTMLElement>(`[data-view-row="${CSS.escape(openSub)}"]`)?.focus({ preventScroll: true });
        }}
      >
        {menuSections(spec).map((section) =>
          section.id === "zoom" ? (
            <ZoomRow key="zoom" zoom={section.zoom} />
          ) : (
            <div key={section.id} role="group" aria-label={section.title ?? undefined}>
              {section.title ? (
                <div className="bp-menu__head" aria-hidden>
                  {section.title}
                </div>
              ) : null}
              {section.rows.map(rowOf)}
            </div>
          ),
        )}
        {spec.note ? <div className="bp-menu__note">{spec.note}</div> : null}
      </div>
      {subRow?.options ? (
        <Submenu
          id={subId}
          row={subRow}
          boundsRef={boundsRef}
          onPick={(pick) => {
            if (!subRow.multiple) onDone();
            pick();
          }}
          onBack={closeSub}
        />
      ) : null}
    </div>
  );
}

function findRow(spec: ViewMenuSpec, id: string): MenuItemRow | null {
  for (const section of menuSections(spec)) {
    if (section.id === "zoom") continue;
    for (const row of section.rows) if (row.kind !== "custom" && row.id === id) return row;
  }
  return null;
}

/** One cap per key, as `rowShortcut` gives them. */
export function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="view-menu__keys">
      {keys.map((key, index) => (
        <span key={`${key}-${index}`} className="spark-kbd">
          {key}
        </span>
      ))}
    </span>
  );
}

// Minus, the level and plus. They are menu items so the arrows reach them,
// and they leave the menu open: zooming takes a few steps.
function ZoomRow({ zoom }: { zoom: ZoomRowSpec }) {
  return (
    <div role="group" aria-label="Zoom" className="view-menu__zoom">
      <span className="bp-menu__icon">
        <ZoomIcon />
      </span>
      <span className="view-menu__zoom-label" aria-hidden>
        Zoom
      </span>
      <span className="view-menu__zoom-controls">
        <button type="button" role="menuitem" className="spark-btn view-menu__step" title="Zoom out" aria-label="Zoom out" onClick={zoom.onZoomOut}>
          −
        </button>
        <button
          type="button"
          role="menuitem"
          className="view-menu__level"
          title={`Zoom level. ${zoom.resetHint ?? RESET_TO_OPENED}`}
          aria-label={`Zoom ${zoom.text}, reset`}
          onClick={zoom.onReset}
        >
          {zoom.text}
        </button>
        <button type="button" role="menuitem" className="spark-btn view-menu__step" title="Zoom in" aria-label="Zoom in" onClick={zoom.onZoomIn}>
          +
        </button>
      </span>
      <span className="bp-menu__icon view-menu__end" />
    </div>
  );
}

// A list's choices. Placed after it renders (it needs its own size): beside
// the menu when the pane has room on the left, else under its row. Until it
// is placed it is see-through rather than hidden: Chromium will not focus a
// hidden element, and its first choice takes focus as it opens.
export function Submenu({
  id,
  row,
  boundsRef,
  onPick,
  onBack,
}: {
  id?: string;
  row: MenuItemRow;
  boundsRef?: RefObject<HTMLElement | null>;
  onPick: (run: () => void) => void;
  onBack: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<(SubmenuPlacement & { x: number; y: number }) | null>(null);

  useLayoutEffect(() => {
    const panel = ref.current;
    const menu = panel?.offsetParent as HTMLElement | null;
    const anchor = menu?.querySelector<HTMLElement>(`[data-view-row="${CSS.escape(row.id)}"]`);
    if (!panel || !menu || !anchor) return;
    const menuBox = menu.getBoundingClientRect();
    const bounds = boundsRef?.current?.getBoundingClientRect() ?? {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
    };
    const at = placeSubmenu(menuBox, anchor.getBoundingClientRect(), { width: panel.offsetWidth, height: panel.offsetHeight }, bounds);
    // Absolute inside the fixed menu: its padding box is the origin.
    setPlace({ ...at, x: at.left - menuBox.left - menu.clientLeft, y: at.top - menuBox.top - menu.clientTop });
    const start = panel.querySelector<HTMLElement>(SUB_START) ?? panel.querySelector<HTMLElement>(SUB_ROWS);
    start?.focus({ preventScroll: true });
  }, [row.id, boundsRef]);

  return (
    <div
      ref={ref}
      id={id}
      role="menu"
      aria-label={row.label}
      className="spark-menu bp-menu view-menu__sub"
      data-side={place?.side}
      style={{ left: place?.x ?? 0, top: place?.y ?? 0, opacity: place ? 1 : 0, pointerEvents: place ? undefined : "none" }}
      onKeyDown={(event) => {
        // The outer menu walks its own rows; these keys stay here.
        const rows = Array.from(ref.current?.querySelectorAll<HTMLElement>(SUB_ROWS) ?? []);
        const index = rows.indexOf(document.activeElement as HTMLElement);
        let next: number | null = null;
        if (event.key === "ArrowDown") next = (index + 1) % rows.length;
        else if (event.key === "ArrowUp") next = (index - 1 + rows.length) % rows.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = rows.length - 1;
        else if (["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          onBack();
          return;
        } else return;
        event.preventDefault();
        event.stopPropagation();
        rows[next]?.focus();
      }}
    >
      {row.options?.map((option) => (
        <button
          key={option.id}
          type="button"
          role={row.multiple ? "menuitemcheckbox" : "menuitemradio"}
          aria-checked={Boolean(option.selected)}
          className="spark-menu-item"
          disabled={option.disabled}
          onClick={() => onPick(option.onSelect)}
        >
          <span className="bp-menu__label">{option.label}</span>
          {option.hint ? <span className="view-menu__value is-mono">{option.hint}</span> : null}
          <span className="bp-menu__icon view-menu__end">{option.selected ? <CheckIcon size={12} /> : null}</span>
        </button>
      ))}
    </div>
  );
}
