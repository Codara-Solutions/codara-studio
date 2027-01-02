import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "./icons";
import { quoteOf, replySelection } from "./quote";

// A small toolbar by the selection, as T3 Code's AssistantSelectionMenu
// (github.com/pingdotgg/t3code, MIT, (c) T3 Tools Inc.).

const SETTLE_MS = 80;
const GAP = 6;

/** Offers to quote the selected part of an agent's reply. Lies in the content, so it scrolls with the words. */
export function QuoteButton({ content, scroller, onQuote }: {
  content: RefObject<HTMLElement>;
  scroller: RefObject<HTMLElement>;
  onQuote(markdown: string): void;
}) {
  const [at, setAt] = useState<{ top: number; bottom: number; right: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let timer = 0;
    let dragging = false;
    const inside = (event: Event) => !!button.current?.contains(event.target as Node);
    const settle = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const page = content.current;
        const found = page && replySelection(document.getSelection());
        const rects = found && page.contains(found.reply) ? [...found.range.getClientRects()].filter(rect => rect.width > 0) : [];
        if (!page || !rects.length) return setAt(null);
        const box = page.getBoundingClientRect();
        const last = rects[rects.length - 1];
        setAt({ top: rects[0].top - box.top, bottom: last.bottom - box.top, right: last.right - box.left });
      }, SETTLE_MS);
    };
    const onDown = (event: Event) => {
      if (inside(event)) return;
      dragging = true;
      setAt(null);
    };
    const onUp = (event: Event) => {
      dragging = false;
      if (!inside(event)) settle();
    };
    const onChange = () => { if (!dragging) settle(); };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
    document.addEventListener("selectionchange", onChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [content]);

  // Below the last word, or above the first one when that is out of view.
  useLayoutEffect(() => {
    const node = button.current;
    const page = content.current;
    const view = scroller.current;
    if (!at || !node || !page || !view) return;
    const top = page.getBoundingClientRect().top;
    const low = at.bottom + GAP;
    const fits = top + low + node.offsetHeight <= view.getBoundingClientRect().bottom;
    node.style.top = (fits ? low : Math.max(at.top - GAP - node.offsetHeight, view.getBoundingClientRect().top - top + GAP)) + "px";
    node.style.left = Math.max(GAP, Math.min(at.right - node.offsetWidth / 2, page.clientWidth - node.offsetWidth - GAP)) + "px";
  }, [at, content, scroller]);

  if (!at) return null;
  return <button ref={button} type="button" className="ce-btn ce-quote" data-find-skip="" title="Add to your message"
    // The selection must survive the press, also to be copied after it.
    onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}
    onKeyDown={event => { if (event.key === "Escape") setAt(null); }}
    onClick={() => {
      const selection = document.getSelection();
      const found = replySelection(selection);
      const text = found && quoteOf(found);
      setAt(null);
      if (!text) return;
      selection?.removeAllRanges();
      onQuote(text);
    }}><Icon name="quote" size={14} />Quote</button>;
}
