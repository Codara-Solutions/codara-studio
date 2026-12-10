import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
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
  start,
  onLeave,
}: {
  sourceRef: RefObject<HTMLElement>;
  baseWidth: number;
  slideHeight: number;
  count: number;
  /** 1-based. */
  start: number;
  /** With the slide shown last, 1-based. */
  onLeave: (slide: number) => void;
}) {
  const [slide, setSlide] = useState(start);
  const slideRef = useRef(slide);
  slideRef.current = slide;
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;
  const rootRef = useRef<HTMLDivElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });

  useLayoutEffect(() => {
    const drawn = sourceRef.current?.querySelectorAll(SLIDE_SELECTOR)[slide - 1];
    if (drawn) holderRef.current?.replaceChildren(copySlide(drawn));
  }, [sourceRef, slide]);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
    const onResize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    // Capturing on the window, ahead of the app's shortcuts: while the show
    // is up its keys are its own.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        leaveRef.current(slideRef.current);
        return;
      }
      // F5 again keeps the show as it is.
      const move = event.key === "F5" ? null : showMove(event.key);
      if (!move && event.key !== "F5") return;
      event.preventDefault();
      event.stopPropagation();
      if (move) setSlide((current) => moveSlide(current, move, count));
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [count]);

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
      onClick={() => setSlide((current) => moveSlide(current, "next", count))}
      onContextMenu={(event) => {
        event.preventDefault();
        setSlide((current) => moveSlide(current, "previous", count));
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
