import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

const NEAR = 32;

/** Whether a scroll means the reader left the end or came back to it. */
export function nextPinned(pinned: boolean, before: { top: number; height: number }, now: { top: number; height: number; view: number }): boolean {
  const gap = now.height - now.view - now.top;
  if (gap <= 2) return true;
  // Content that shrinks moves the scroll position up by itself.
  if (now.top < before.top - 1 && now.height >= before.height) return false;
  return pinned || gap <= NEAR && now.top > before.top;
}

/**
 * Follows the end of a growing log until the reader scrolls up, and again once
 * they return. The observer runs before paint, so a new line never flashes
 * below the fold.
 */
export function useStickToBottom(scroller: RefObject<HTMLElement>, content: RefObject<HTMLElement>, visible: boolean, items: unknown) {
  const pinned = useRef(true);
  const last = useRef({ top: 0, height: 0 });
  const [away, setAway] = useState(false);
  const [unseen, setUnseen] = useState(false);

  const jump = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    pinned.current = true;
    node.scrollTop = node.scrollHeight;
    last.current = { top: node.scrollTop, height: node.scrollHeight };
    setAway(false);
    setUnseen(false);
  }, [scroller]);

  /** Something else is about to choose what is in view. */
  const unpin = useCallback(() => { pinned.current = false; }, []);

  useLayoutEffect(() => {
    if (visible && pinned.current) jump();
  }, [visible, jump]);

  // Opening a row also makes the page longer. Only new items are news.
  const seen = useRef(items);
  useEffect(() => {
    if (seen.current !== items && !pinned.current) setUnseen(true);
    seen.current = items;
  }, [items]);

  useEffect(() => {
    const node = scroller.current;
    const inner = content.current;
    if (!node || !inner) return;
    const settle = (next: boolean) => {
      pinned.current = next;
      setAway(!next);
      if (next) setUnseen(false);
    };
    const onScroll = () => {
      const now = { top: node.scrollTop, height: node.scrollHeight, view: node.clientHeight };
      if (!now.view) return;
      settle(nextPinned(pinned.current, last.current, now));
      last.current = now;
    };
    // The wheel says "up" before the scroll lands, so a fast stream cannot win the race.
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && !event.ctrlKey && node.scrollTop > 0) settle(false);
    };
    // The row someone opens must stay under the pointer, not run off the top.
    const onClick = (event: MouseEvent) => {
      if ((event.target as Element).closest?.("[aria-expanded]")) pinned.current = false;
    };
    const observer = new ResizeObserver(() => {
      if (!node.clientHeight) return;
      if (pinned.current && !selecting(node)) node.scrollTop = node.scrollHeight;
      else settle(node.scrollHeight - node.clientHeight - node.scrollTop <= 2);
      last.current = { top: node.scrollTop, height: node.scrollHeight };
    });
    observer.observe(inner);
    observer.observe(node);
    node.addEventListener("scroll", onScroll, { passive: true });
    node.addEventListener("wheel", onWheel, { passive: true });
    node.addEventListener("click", onClick, true);
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("click", onClick, true);
    };
  }, [scroller, content]);

  return { away, unseen, jump, unpin };
}

function selecting(node: HTMLElement): boolean {
  const selection = document.getSelection();
  return !!selection && !selection.isCollapsed && node.contains(selection.anchorNode);
}
