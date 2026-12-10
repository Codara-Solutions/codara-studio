import { createContext, useContext, useEffect, useMemo, useRef, type RefObject } from "react";
import type { EditorViewPatch, EditorViewState, EditorViewSurface } from "../tabs/editorView";

// The way a viewer inside an editor tab reads and saves what the person set
// (zoom, scroll) on that tab's record (EditorTab.view). EditorPane provides
// it; a viewer shown anywhere else (no tab) has none and remembers nothing.
export interface ViewerMemory {
  /** The record for the file on screen, as it was when the viewer mounted. */
  read: () => EditorViewState | undefined;
  save: (patch: EditorViewPatch) => void;
}

export const ViewerMemoryContext = createContext<ViewerMemory | null>(null);

export function useViewerMemory(): ViewerMemory | null {
  return useContext(ViewerMemoryContext);
}

// A restore waits this many painted frames for the content to reach its saved
// size (a PDF's pages placed, a lazy chunk rendered) before it settles for the
// same proportion of whatever size it has.
const RESTORE_FRAMES = 90;

// A restore that ended by itself still counts as restoring for this many
// frames: what reads the place from the scroll (a pager's page) is a frame
// or two behind the scroll the restore just made.
const SETTLE_FRAMES = 4;

/**
 * Stops a restore still running; `restoring` says whether one is, or has
 * just ended by itself with its readers still catching up.
 */
export type ScrollRestore = (() => void) & { restoring: () => boolean };

/**
 * Puts `scrollerRef` back where it was saved for `surface` once `enabled`, and
 * saves where it is after every scroll. The scroll listener sits on `rootRef`
 * (capturing), which outlives a scroller that remounts (a virtual list).
 * `instance` restarts it for a new scroller (an editor view built again).
 * Returns a stop for a restore still running, for moves the person makes
 * outside `rootRef` (a toolbar zoom, a link to a line).
 */
export function useScrollMemory({
  rootRef,
  scrollerRef,
  surface,
  enabled = true,
  instance,
  memory: own,
}: {
  rootRef: RefObject<HTMLElement>;
  scrollerRef: RefObject<HTMLElement>;
  surface: EditorViewSurface;
  enabled?: boolean;
  instance?: unknown;
  /** For the component that provides the memory, which cannot read it from context. */
  memory?: ViewerMemory;
}): ScrollRestore {
  const provided = useViewerMemory();
  const memory = own ?? provided;
  const stopRef = useRef<() => void>(() => {});
  const restoringRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    const root = rootRef.current;
    if (!memory || !enabled || !root) return;
    const saved = memory.read()?.scroll?.[surface];
    let restoring = !!saved && (saved.top > 0 || saved.left > 0);
    let settling = false;
    let frames = 0;
    let frame = 0;
    let observer: ResizeObserver | null = null;
    const stop = () => {
      restoring = false;
      settling = false;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      observer = null;
    };
    // The restore is over, and not by a move of the person's.
    const finish = () => {
      stop();
      settling = true;
      let left = SETTLE_FRAMES;
      const tick = () => {
        if (--left > 0) frame = requestAnimationFrame(tick);
        else settling = false;
      };
      frame = requestAnimationFrame(tick);
    };
    stopRef.current = stop;
    restoringRef.current = () => restoring || settling;
    const restore = () => {
      const scroller = scrollerRef.current;
      if (!restoring || !saved) return;
      if (scroller && scroller.clientHeight === 0) {
        // Not laid out (a CSV table behind its Source view): try again once
        // it has a size, without spinning frames meanwhile.
        if (!observer) {
          observer = new ResizeObserver(() => {
            if (scroller.clientHeight > 0) {
              observer?.disconnect();
              observer = null;
              restore();
            }
          });
          observer.observe(scroller);
        }
        return;
      }
      if (scroller) {
        const exact = Math.abs(scroller.scrollHeight - saved.height) < 2 && Math.abs(scroller.scrollWidth - saved.width) < 2;
        scroller.scrollTop = exact || saved.height === 0 ? saved.top : (saved.top / saved.height) * scroller.scrollHeight;
        scroller.scrollLeft = exact || saved.width === 0 ? saved.left : (saved.left / saved.width) * scroller.scrollWidth;
        if (exact) {
          finish();
          return;
        }
      }
      if (++frames < RESTORE_FRAMES) frame = requestAnimationFrame(restore);
      else finish();
    };
    restore();
    // The person scrolling or zooming takes over from the restore.
    const takeOver = () => {
      if (restoring || settling) stop();
    };
    const onScroll = (event: Event) => {
      const scroller = scrollerRef.current;
      if (restoring || !scroller || event.target !== scroller) return;
      memory.save({
        scroll: {
          [surface]: {
            top: Math.round(scroller.scrollTop),
            left: Math.round(scroller.scrollLeft),
            height: scroller.scrollHeight,
            width: scroller.scrollWidth,
          },
        },
      });
    };
    root.addEventListener("wheel", takeOver, { capture: true, passive: true });
    root.addEventListener("pointerdown", takeOver, true);
    root.addEventListener("keydown", takeOver, true);
    root.addEventListener("scroll", onScroll, true);
    return () => {
      stop();
      stopRef.current = () => {};
      restoringRef.current = () => false;
      root.removeEventListener("wheel", takeOver, true);
      root.removeEventListener("pointerdown", takeOver, true);
      root.removeEventListener("keydown", takeOver, true);
      root.removeEventListener("scroll", onScroll, true);
    };
  }, [memory, enabled, rootRef, scrollerRef, surface, instance]);
  return useMemo(() => Object.assign(() => stopRef.current(), { restoring: () => restoringRef.current() }), []);
}
