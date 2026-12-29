import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

/** A stretch of the draft drawn as a chip. With an `icon`, that takes the place of its first character. */
export interface DraftMark { start: number; end: number; icon?: ReactNode }

// A textarea holds only plain text, so chips are a copy of the text laid over
// it: same box, font and wrapping, all of it transparent except the marks.
// It never takes the pointer, so caret, selection, undo and spelling stay the
// textarea's own.
export function DraftMarks({ text, marks, textarea }: { text: string; marks: readonly DraftMark[]; textarea: RefObject<HTMLTextAreaElement | null> }) {
  const copy = useRef<HTMLDivElement>(null);
  const some = marks.length > 0;
  useLayoutEffect(() => {
    const field = textarea.current;
    if (!field || !some) return;
    const align = () => {
      if (!copy.current) return;
      // The scrollbar narrows the text, and only clientWidth knows by how much.
      copy.current.style.width = field.clientWidth + "px";
      copy.current.style.transform = `translateY(${-field.scrollTop}px)`;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(field);
    field.addEventListener("scroll", align, { passive: true });
    return () => {
      observer.disconnect();
      field.removeEventListener("scroll", align);
    };
  }, [some, textarea]);
  if (!some) return null;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const { start, end, icon } of marks) {
    parts.push(text.slice(last, start), icon
      ? <span key={start} className="ce-draft-mark"><i>{text[start]}{icon}</i>{text.slice(start + 1, end)}</span>
      : <span key={start} className="ce-draft-mark is-picture">{text.slice(start, end)}</span>);
    last = end;
  }
  return <div className="ce-draft-marks" aria-hidden="true"><div ref={copy}>{parts}{text.slice(last)}</div></div>;
}
