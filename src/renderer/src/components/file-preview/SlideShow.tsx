import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { isShown } from "../find/find-router";
import { PRESENT_CHORD } from "../viewer-bar/slidesMenus";
import { chordMatches } from "../../shortcuts/chord";
import { copySlide, moveSlide, showMove, slideFit, SLIDE_SELECTOR } from "./slides";
import "./slides.css";

// Present: the slides over the whole window, one at a time. Arrows, Space,
// Enter and a click move; Escape leaves. Like the tab's Full screen it covers
// the renderer and never calls the browser's Fullscreen API, which would
// change the app window itself (PreviewFullscreenButton.tsx).

/** Over the tab's full screen (EditorPane's FULLSCREEN_Z) and its menus. */
const SHOW_Z = 10_050;

export default function SlideShow({
  sourceRef,
  baseWidth,
  slideHeight,
  count,
  slide,
  drawing,
  onMove,
  onLeave,
}: {
  /** The deck's drawing; the show ends once it is no longer on screen. */
  sourceRef: RefObject<HTMLElement>;
  baseWidth: number;
  slideHeight: number;
  count: number;
  /** 1-based. The deck holds it, so the deck shows it once the show ends. */
  slide: number;
  /**
   * Bumps each time the deck has drawn. A reload (the file changed on disk)
   * leaves the show up on the slide it had copied, and its new drawing
   * replaces that copy once the deck has drawn again.
   */
  drawing: number;
  onMove: (slide: number) => void;
  /** `focusDeck` false when focus already went somewhere else. */
  onLeave: (focusDeck?: boolean) => void;
}) {
  const slideRef = useRef(slide);
  slideRef.current = slide;
  const moveRef = useRef(onMove);
  moveRef.current = onMove;
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;
  const rootRef = useRef<HTMLDivElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });

  useLayoutEffect(() => {
    const drawn = sourceRef.current?.querySelectorAll(SLIDE_SELECTOR)[slide - 1];
    if (drawn) holderRef.current?.replaceChildren(copySlide(drawn));
  }, [sourceRef, slide, drawing]);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
    const onResize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    // Capturing on the window, after the app's shortcuts (added there first):
    // a key bound to a command never reaches the show, which is why Present's
    // row shows F5 only while no command is bound to it (shownPresentChord).
    const onKeyDown = (event: KeyboardEvent) => {
      // A deck no longer on screen (its tab hidden, as the deck itself also
      // sees) has no show: the key is the tab's in front.
      if (!isShown(sourceRef.current)) {
        leaveRef.current();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      // The show is the only thing on screen: Tab stays in it, so no key
      // lands out of sight behind it.
      if (event.key === "Tab") {
        event.preventDefault();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        leaveRef.current();
        return;
      }
      // Present's key again keeps the show as it is.
      const again = chordMatches(PRESENT_CHORD, event);
      const move = again ? null : showMove(event.key);
      if (!move && !again) return;
      event.preventDefault();
      event.stopPropagation();
      if (move) moveRef.current(moveSlide(slideRef.current, move, count));
    };
    // Focus taken elsewhere (a shortcut that opens Settings, say) ends the
    // show, so what took it is on screen; the deck leaves that focus alone.
    const onFocusIn = (event: FocusEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) leaveRef.current(false);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [sourceRef, count]);

  // The whole slide fits the window: the width fit, times Whole slide's share of it.
  const fit = slideFit(size, { width: baseWidth, height: slideHeight }, { x: 0, y: 0 });
  const scale = fit.scale * (fit.whole ?? 1);
  return createPortal(
    <div
      ref={rootRef}
      className="slide-show"
      role="dialog"
      aria-modal="true"
      aria-label={`Presenting, slide ${slide} of ${count}`}
      tabIndex={-1}
      style={{ zIndex: SHOW_Z }}
      onClick={() => onMove(moveSlide(slide, "next", count))}
      onContextMenu={(event) => {
        event.preventDefault();
        onMove(moveSlide(slide, "previous", count));
      }}
    >
      <div className="slide-show__frame" style={{ width: baseWidth * scale, height: slideHeight * scale }}>
        <div ref={holderRef} style={{ width: baseWidth, zoom: scale }} />
      </div>
      <div className="slide-show__count" aria-hidden>
        {slide} / {count}
      </div>
    </div>,
    document.body,
  );
}
