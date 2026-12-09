import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { usePublishViewerControl, type ViewerPagerHandle } from "./viewerControls";

// The page field of a paged document (PDF, Word, slides): which page is being
// read, and a jump to a page's top. The document stays one continuous scroll,
// so the page comes from the scroll and nothing new is saved on the tab.

/** How far down the pane a page's top may sit and still be the page being read. */
const READING_LINE = 0.4;
/** A scroll this close to where a jump left it is the jump's own. */
const HELD_SLOP = 2;

/**
 * The page being read: the last one whose top is above the reading line.
 * `tops` are the pages' tops in scroll coordinates, in order; 0 when there are
 * none.
 */
export function pageAt(tops: number[], scrollTop: number, viewHeight: number): number {
  const line = scrollTop + viewHeight * READING_LINE;
  let page = 0;
  for (const top of tops) {
    if (page > 0 && top > line) break;
    page += 1;
  }
  return page;
}

/** A typed or stepped page, kept inside the document. */
export function clampPage(page: number, count: number): number {
  if (count < 1) return 0;
  if (!Number.isFinite(page)) return 1;
  return Math.min(count, Math.max(1, Math.round(page)));
}

/** Reads what was typed in the page field: a page, or null for nothing usable. */
export function parsePage(text: string, count: number): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return clampPage(Number(trimmed), count);
}

function measure(scroller: HTMLElement, selector: string): number[] {
  const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
  return Array.from(scroller.querySelectorAll(selector), (el) => el.getBoundingClientRect().top - origin);
}

/**
 * Hands the document's page field up to the tab's bar while the viewer is
 * mounted. `ready` turns true once every page is in the scroller; `layout`
 * changes whenever the pages change size (the zoom).
 */
export function usePublishDocumentPager({
  scrollerRef,
  selector,
  unit,
  ready,
  layout,
}: {
  scrollerRef: RefObject<HTMLElement>;
  selector: string;
  unit: ViewerPagerHandle["unit"];
  ready: boolean;
  layout: unknown;
}): void {
  const [place, setPlace] = useState({ current: 0, count: 0 });
  // A jump to a short last page cannot bring it to the top: the page asked
  // for stays shown until someone scrolls away from where the jump left it.
  const held = useRef<{ page: number; scrollTop: number } | null>(null);

  const update = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !ready) return;
    const tops = measure(scroller, selector);
    const hold = held.current;
    if (hold && Math.abs(scroller.scrollTop - hold.scrollTop) <= HELD_SLOP && hold.page <= tops.length) {
      setPlace((prev) => (prev.current === hold.page && prev.count === tops.length ? prev : { current: hold.page, count: tops.length }));
      return;
    }
    held.current = null;
    const current = pageAt(tops, scroller.scrollTop, scroller.clientHeight);
    setPlace((prev) => (prev.current === current && prev.count === tops.length ? prev : { current, count: tops.length }));
  }, [scrollerRef, selector, ready]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !ready) return;
    let frame = 0;
    const schedule = () => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          update();
        });
      }
    };
    update();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(scroller);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
      ro.disconnect();
    };
  }, [scrollerRef, ready, update]);

  // A zoom resizes the pages and moves the scroll after this render.
  useEffect(() => {
    const frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [layout, update]);

  const go = useCallback(
    (page: number) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const tops = measure(scroller, selector);
      const target = clampPage(page, tops.length);
      if (target < 1) return;
      const padding = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
      scroller.scrollTop = Math.max(0, tops[target - 1] - padding);
      held.current = { page: target, scrollTop: scroller.scrollTop };
      setPlace({ current: target, count: tops.length });
    },
    [scrollerRef, selector],
  );
  const focus = useCallback(() => scrollerRef.current?.focus({ preventScroll: true }), [scrollerRef]);

  const handle = useMemo<ViewerPagerHandle | undefined>(
    () => (ready && place.count > 0 ? { unit, current: place.current, count: place.count, go, focus } : undefined),
    [ready, unit, place, go, focus],
  );
  usePublishViewerControl("pager", handle);
}
