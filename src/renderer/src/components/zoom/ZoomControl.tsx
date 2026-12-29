import { useEffect, useRef, useState } from "react";
import AnchoredMenu from "../chat/composer/AnchoredMenu";
import { CheckIcon } from "../Preview/toolbar/icons";
import type { ViewerZoomHandle } from "../viewer-bar/viewerControls";
import { zoomChoices, zoomPercent, zoomText } from "./zoom-math";
import "./zoom-control.css";

// Minus, the level and plus: the one zoom control of every viewer and of a
// browser tab. The level opens the list of fits and levels. Docked, it sits in
// the pane chrome's pointer-none slot, so its CSS re-enables the pointer.

export default function ZoomControl({
  zoom,
  shown = true,
  menuZIndex,
}: {
  zoom: ViewerZoomHandle;
  /** Whether its tab is on screen: the list, drawn on the page body, closes as the tab hides. */
  shown?: boolean;
  menuZIndex?: number;
}) {
  const levelRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);
  const text = zoomText(zoom);
  const percent = zoomPercent(zoom.level);
  const fit = zoom.fits?.find((it) => it.on);
  // A mouse press hands focus to the document, so the zoom keys reach it and
  // not the window; from the keyboard the button keeps it, to press again.
  const step = (action: "in" | "out") => (event: React.MouseEvent) => {
    zoom.apply(action);
    if (event.detail > 0) zoom.focus();
  };
  return (
    <span className="zoom-control" role="group" aria-label="Zoom">
      <button type="button" className="bp-tool zoom-control__step" title="Zoom out" aria-label="Zoom out" onClick={step("out")}>
        −
      </button>
      <button
        ref={levelRef}
        type="button"
        className="bp-tool zoom-control__level"
        data-testid="viewer-zoom-level"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Zoom ${fit ? `${fit.label}, ` : ""}${percent}`}
        title={fit ? `${fit.label}, ${percent}` : "Zoom level"}
        onClick={() => setOpen(!open)}
      >
        {text}
      </button>
      <button type="button" className="bp-tool zoom-control__step" title="Zoom in" aria-label="Zoom in" onClick={step("in")}>
        +
      </button>
      <AnchoredMenu
        anchorRef={levelRef}
        open={open && shown}
        onClose={(reason) => {
          setOpen(false);
          if (reason === "escape") levelRef.current?.focus();
        }}
        className="spark-menu bp-menu zoom-control__menu"
        role="menu"
        ariaLabel="Zoom level"
        placement="below"
        align="end"
        zIndex={menuZIndex}
        menuItems
      >
        {zoomChoices(zoom).map((choice) => (
          <button
            key={choice.id}
            type="button"
            role="menuitemradio"
            aria-checked={choice.selected}
            data-menu-autofocus={choice.selected || undefined}
            className={`spark-menu-item${choice.startsLevels ? " zoom-control__first-level" : ""}`}
            onClick={() => {
              setOpen(false);
              choice.run();
              zoom.focus();
            }}
          >
            <span className="bp-menu__label">{choice.label}</span>
            <span className="bp-menu__icon">{choice.selected ? <CheckIcon size={12} /> : null}</span>
          </button>
        ))}
      </AnchoredMenu>
    </span>
  );
}
