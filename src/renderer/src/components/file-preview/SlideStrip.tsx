import { useEffect, useId, useLayoutEffect, useRef, type RefObject } from "react";
import { copySlide, SLIDE_SELECTOR } from "./slides";
import "./slides.css";

// The small slides beside the large one (View, Slide strip). Each is a still
// copy of the slide the deck drew, so the strip costs no second parse; a
// chart that draws late, or a recovery render, copies them again. A click
// picks a slide; the deck walks it with the arrows (PptxPreview).

const THUMB_WIDTH = 128;

export default function SlideStrip({
  sourceRef,
  baseWidth,
  slideHeight,
  count,
  current,
  onPick,
}: {
  /** Where the deck drew its slides. */
  sourceRef: RefObject<HTMLElement>;
  baseWidth: number;
  slideHeight: number;
  count: number;
  /** 1-based. */
  current: number;
  onPick: (slide: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const scale = THUMB_WIDTH / baseWidth;

  useLayoutEffect(() => {
    const source = sourceRef.current;
    const list = listRef.current;
    if (!source || !list) return;
    let frame = 0;
    const copyAll = () => {
      frame = 0;
      const slides = source.querySelectorAll(SLIDE_SELECTOR);
      list.querySelectorAll<HTMLElement>("[data-slide-copy]").forEach((holder, index) => {
        const slide = slides[index];
        if (slide) holder.replaceChildren(copySlide(slide));
      });
    };
    copyAll();
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(copyAll);
    });
    observer.observe(source, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [sourceRef, count]);

  // The picked slide stays in view; only the strip scrolls, never the panes around it.
  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>(`[data-slide="${current}"]`);
    if (!list || !item) return;
    // The strip is the items' offset parent (position: relative).
    const top = item.offsetTop;
    const pad = 8;
    if (top - pad < list.scrollTop) list.scrollTop = Math.max(0, top - pad);
    else if (top + item.offsetHeight + pad > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + item.offsetHeight + pad - list.clientHeight;
    }
  }, [current]);

  return (
    <div
      ref={listRef}
      className="slide-strip"
      role="listbox"
      aria-label="Slide strip"
      aria-activedescendant={`${id}-${current}`}
      tabIndex={0}
    >
      {Array.from({ length: count }, (_, index) => {
        const slide = index + 1;
        return (
          <div
            key={slide}
            id={`${id}-${slide}`}
            role="option"
            aria-selected={slide === current}
            aria-label={`Slide ${slide}`}
            className="slide-strip__item"
            data-slide={slide}
            onClick={() => {
              onPick(slide);
              listRef.current?.focus({ preventScroll: true });
            }}
          >
            <span className="slide-strip__number" aria-hidden>
              {slide}
            </span>
            <span className="slide-strip__frame" style={{ width: THUMB_WIDTH, height: Math.round(slideHeight * scale) }}>
              <span data-slide-copy style={{ display: "block", width: baseWidth, zoom: scale }} />
            </span>
          </div>
        );
      })}
    </div>
  );
}
