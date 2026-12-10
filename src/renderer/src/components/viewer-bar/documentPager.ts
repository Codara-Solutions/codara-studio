import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ScrollRestore } from "../viewerMemory";
import type { DocumentViewHandle } from "./documentMenus";
import { usePublishViewerControl, type ViewerPagerHandle } from "./viewerControls";

// The page field of a paged document (PDF, Word, slides): which page is being
// read, and a jump to a page's top. The document stays one continuous scroll,
// so the page comes from the scroll and nothing new is saved on the tab.

/** A scroll this close to where a jump left it is the jump's own. */
const HELD_SLOP = 2;
/** How long after keep(), or the last layout change since, the page still comes back. */
const KEEP_MS = 400;

export interface PageBox {
  top: number;
  bottom: number;
}

/**
 * The page being read: the one that fills the most of the pane, the first of
 * them on a tie (short slides all in view: the top one). `pages` are in scroll
 * coordinates, in order; 0 when there are none.
 */
export function pageAt(pages: PageBox[], scrollTop: number, viewHeight: number): number {
  const viewBottom = scrollTop + viewHeight;
  let page = 0;
  let most = -Infinity;
  pages.forEach((box, i) => {
    const shown = Math.min(box.bottom, viewBottom) - Math.max(box.top, scrollTop);
    if (shown > most + 0.5) {
      most = shown;
      page = i + 1;
    }
  });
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

function measure(scroller: HTMLElement, selector: string): PageBox[] {
  const origin = scroller.getBoundingClientRect().top - scroller.scrollTop;
  return Array.from(scroller.querySelectorAll(selector), (el) => {
    const box = el.getBoundingClientRect();
    return { top: box.top - origin, bottom: box.bottom - origin };
  });
}

/**
 * Hands the document's page field up to the tab's bar while the viewer is
 * mounted. `ready` turns true once every page is in the scroller; `layout`
 * changes whenever the pages change size (the zoom). `stopScrollRestore` is
 * the viewer's (useViewerZoom): the field sits outside the viewer, so a jump
 * must stop a saved-scroll restore that would otherwise write over it.
 * Returns the page being read and the jump, so Whole page can show that page,
 * and `keep`: the page being read comes back once a layout change it is
 * called before (Whole slide) has resized the pages.
 */
export function usePublishDocumentPager({
  scrollerRef,
  selector,
  unit,
  ready,
  layout,
  stopScrollRestore,
}: {
  scrollerRef: RefObject<HTMLElement>;
  selector: string;
  unit: ViewerPagerHandle["unit"];
  ready: boolean;
  layout: unknown;
  stopScrollRestore: () => void;
}): { page: number; go: (page: number) => void; keep: () => void } {
  const [place, setPlace] = useState({ current: 0, count: 0 });
  // A jump to a short last page cannot bring it to the top: the page asked
  // for stays shown until someone scrolls away from where the jump left it.
  const held = useRef<{ page: number; scrollTop: number } | null>(null);

  const update = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !ready) return;
    const pages = measure(scroller, selector);
    const hold = held.current;
    if (hold && Math.abs(scroller.scrollTop - hold.scrollTop) <= HELD_SLOP && hold.page <= pages.length) {
      setPlace((prev) => (prev.current === hold.page && prev.count === pages.length ? prev : { current: hold.page, count: pages.length }));
      return;
    }
    held.current = null;
    const current = pageAt(pages, scroller.scrollTop, scroller.clientHeight);
    setPlace((prev) => (prev.current === current && prev.count === pages.length ? prev : { current, count: pages.length }));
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
      const pages = measure(scroller, selector);
      const target = clampPage(page, pages.length);
      if (target < 1) return;
      stopScrollRestore();
      const padding = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
      scroller.scrollTop = Math.max(0, pages[target - 1].top - padding);
      held.current = { page: target, scrollTop: scroller.scrollTop };
      setPlace({ current: target, count: pages.length });
    },
    [scrollerRef, selector, stopScrollRestore],
  );
  const focus = useCallback(() => scrollerRef.current?.focus({ preventScroll: true }), [scrollerRef]);

  // The kept page lasts until KEEP_MS after keep() or the last layout change
  // since, so a toggle that changed nothing (a tall pane) leaves no mark for a
  // later resize to jump back to. A scroll or a jump by hand drops it at once.
  const kept = useRef<number | null>(null);
  const keptTimer = useRef(0);
  const placeRef = useRef(place);
  placeRef.current = place;
  const holdKept = useCallback(() => {
    window.clearTimeout(keptTimer.current);
    keptTimer.current = window.setTimeout(() => {
      kept.current = null;
    }, KEEP_MS);
  }, []);
  const keep = useCallback(() => {
    kept.current = placeRef.current.current || 1;
    holdKept();
  }, [holdKept]);
  useLayoutEffect(() => {
    const page = kept.current;
    if (page === null || !ready) return;
    holdKept();
    const frame = requestAnimationFrame(() => go(page));
    return () => cancelAnimationFrame(frame);
  }, [layout, ready, go, holdKept]);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !ready) return;
    const release = () => {
      kept.current = null;
    };
    scroller.addEventListener("wheel", release, { capture: true, passive: true });
    scroller.addEventListener("pointerdown", release, true);
    scroller.addEventListener("keydown", release, true);
    return () => {
      scroller.removeEventListener("wheel", release, true);
      scroller.removeEventListener("pointerdown", release, true);
      scroller.removeEventListener("keydown", release, true);
    };
  }, [scrollerRef, ready]);
  useEffect(() => () => window.clearTimeout(keptTimer.current), []);
  const jump = useCallback(
    (page: number) => {
      kept.current = null;
      go(page);
    },
    [go],
  );

  const handle = useMemo<ViewerPagerHandle | undefined>(
    () => (ready && place.count > 0 ? { unit, current: place.current, count: place.count, go: jump, focus } : undefined),
    [ready, unit, place, jump, focus],
  );
  usePublishViewerControl("pager", handle);
  return { page: place.current, go, keep };
}

/**
 * Hands a PDF's or Word document's own rows up to the tab's bar: Whole page
 * (the zoom's fit to the page, which then shows the page that was being read
 * from its top, and shows it again from its top when the pane is resized).
 */
export function usePublishDocumentRows({
  ready,
  zoom,
  pager,
}: {
  ready: boolean;
  zoom: { zoom: number; wholePage: boolean; fitPage: () => void; apply: (action: "reset") => void; stopScrollRestore: ScrollRestore };
  pager: { page: number; go: (page: number) => void };
}): void {
  const pagerRef = useRef(pager);
  pagerRef.current = pager;
  const { zoom: level, wholePage, fitPage, apply, stopScrollRestore } = zoom;

  // Whole page follows the pane: a resize changes its level and every page's
  // size, but not the scroll, which would leave the view part way down the
  // page. The page read before the resize is shown from its top again. Only
  // a change of a level Whole page already showed counts (not the first
  // measure of a tab that reopens in it), and never while a saved scroll is
  // restoring: the page read then is not the saved one yet, and a scrollbar
  // that comes with the pages moves the level without resizing them.
  const shown = useRef<{ level: number; page: number } | null>(null);
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = ready && wholePage ? { level, page: pager.page } : null;
    if (!before || !shown.current || before.level === level || before.page < 1 || stopScrollRestore.restoring()) return;
    const page = before.page;
    shown.current = { level, page };
    // Booked here, before the pager books its own frame to read the page, so
    // the pager reads the page this jump holds. Never cancelled: the next
    // render may already carry the page the resize scrolled to.
    requestAnimationFrame(() => pagerRef.current.go(page));
  }, [ready, wholePage, level, pager.page, stopScrollRestore]);

  const toggleWholePage = useCallback(() => {
    if (wholePage) {
      apply("reset");
      return;
    }
    const page = pagerRef.current.page;
    fitPage();
    // After the render that sizes the pages to the new zoom.
    if (page > 0) requestAnimationFrame(() => pagerRef.current.go(page));
  }, [wholePage, fitPage, apply]);
  const handle = useMemo<DocumentViewHandle | undefined>(
    () => (ready ? { wholePage, toggleWholePage } : undefined),
    [ready, wholePage, toggleWholePage],
  );
  usePublishViewerControl("document", handle);
}
