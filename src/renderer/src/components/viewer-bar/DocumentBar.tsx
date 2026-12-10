import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { zoomPercent } from "../zoom/zoom-math";
import { ChevronRightIcon } from "./icons";
import ViewerBar, { ZoomChip } from "./ViewerBar";
import { documentViewMenu, type DocumentMenuInput } from "./documentMenus";
import { parsePage } from "./documentPager";
import { useViewerControls, type ViewerControlsStore, type ViewerPagerHandle } from "./viewerControls";
import "./document-bar.css";

// The bar of a PDF, Word or slides tab: the page field on the left, the zoom
// chip and View on the right. Only it reads what the viewer hands up, so a
// page turn or a zoom step re-renders the bar and not the editor pane.

export default function DocumentBar({
  store,
  menu,
  viewButtonRef,
  boundsRef,
  notice,
  fullscreen,
  menuZIndex,
  shown,
}: {
  store: ViewerControlsStore;
  menu: Omit<DocumentMenuInput, "zoom" | "slides" | "onCopied">;
  viewButtonRef: RefObject<HTMLButtonElement>;
  boundsRef: RefObject<HTMLElement | null>;
  notice: string | null;
  fullscreen: boolean;
  menuZIndex?: number;
  shown: boolean;
}) {
  const { zoom, pager, slides } = useViewerControls(store);
  // A deck's Copy text runs here, not in the tab, so its "Copied" is kept here.
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  const onCopied = useCallback(() => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    setCopied(true);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1200);
  }, []);
  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
  }, []);
  return (
    <ViewerBar
      left={pager ? <DocumentPager pager={pager} /> : null}
      chip={
        zoom ? (
          <ZoomChip
            text={zoomPercent(zoom.level)}
            onReset={() => {
              zoom.apply("reset");
              zoom.focus();
            }}
          />
        ) : null
      }
      menu={documentViewMenu({ ...menu, zoom: zoom ?? null, slides: slides ?? null, onCopied })}
      viewButtonRef={viewButtonRef}
      boundsRef={boundsRef}
      notice={copied ? "Copied" : notice}
      forceLocal={fullscreen}
      shown={shown}
      menuZIndex={menuZIndex}
    />
  );
}

/**
 * Previous, the page being read (type a number and Enter to go there), "of N",
 * next. A move hands focus back to the document, so Escape and the zoom keys
 * reach it, and a step button that turns disabled does not drop focus. A step
 * button pressed from the keyboard keeps focus until it reaches the end, so
 * Enter or Space pages on.
 */
function DocumentPager({ pager }: { pager: ViewerPagerHandle }) {
  const [draft, setDraft] = useState<string | null>(null);
  const { unit, current, count } = pager;
  const Unit = unit === "page" ? "Page" : "Slide";
  const digits = String(count).length;
  return (
    <span className="viewer-pager" role="group" aria-label={`${Unit}s`}>
      <button
        type="button"
        className="spark-btn viewer-pager__step viewer-pager__step--back"
        title={`Previous ${unit}`}
        aria-label={`Previous ${unit}`}
        disabled={current <= 1}
        onClick={(event) => {
          pager.go(current - 1);
          if (event.detail > 0 || current - 1 <= 1) pager.focus();
        }}
      >
        <ChevronRightIcon size={12} />
      </button>
      <input
        className="bp-chip viewer-pager__field"
        aria-label={`${Unit}, of ${count}`}
        title={`Go to ${unit}: type its number and press Enter`}
        inputMode="numeric"
        spellCheck={false}
        autoComplete="off"
        style={{ width: `calc(${digits}ch + 16px)` }}
        value={draft ?? String(current)}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            const page = draft === null ? null : parsePage(draft, count);
            setDraft(null);
            if (page !== null) pager.go(page);
            pager.focus();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setDraft(null);
            pager.focus();
          }
        }}
      />
      <span className="viewer-pager__count" aria-hidden>
        of {count}
      </span>
      <button
        type="button"
        className="spark-btn viewer-pager__step"
        title={`Next ${unit}`}
        aria-label={`Next ${unit}`}
        disabled={current >= count}
        onClick={(event) => {
          pager.go(current + 1);
          if (event.detail > 0 || current + 1 >= count) pager.focus();
        }}
      >
        <ChevronRightIcon size={12} />
      </button>
    </span>
  );
}
