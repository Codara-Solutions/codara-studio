import { memo, useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { safeLink, type OutlineItem, type PageSize, type PdfDest } from "./pdfParts";
import "./slides.css";

// Beside a PDF: its pages as small pictures, or the chapters of a file that
// has them. A picture is drawn only near the view, one at a time, and let go
// when it leaves, so a book costs what a few pages do.

const THUMB_WIDTH = 116;

export default function PdfSidebar({
  doc,
  first,
  sizes,
  current,
  chapters,
  onPage,
  onChapter,
}: {
  doc: PDFDocumentProxy;
  /** Page 1's size, which stands in for a page whose own is not read yet. */
  first: PageSize;
  sizes: PageSize[];
  /** 1-based. */
  current: number;
  chapters: OutlineItem[];
  onPage: (page: number) => void;
  onChapter: (dest: PdfDest) => void;
}) {
  const [picked, setPicked] = useState<"pages" | "chapters" | null>(null);
  const tab = chapters.length === 0 ? "pages" : (picked ?? "chapters");
  const listRef = useRef<HTMLDivElement>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const go = useRef(onPage);
  go.current = onPage;

  // Only the list scrolls to the page being read, never the panes around it.
  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>(`[data-thumb="${current}"]`);
    if (!list || !item) return;
    const top = item.offsetTop - 8;
    const bottom = item.offsetTop + item.offsetHeight + 8;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [current, tab]);

  return (
    <nav className="pdf-side" aria-label="Pages">
      {chapters.length > 0 && (
        <div className="pdf-side__tabs">
          {(["chapters", "pages"] as const).map((id) => (
            <button key={id} type="button" className="bp-tool" aria-pressed={tab === id} onClick={() => setPicked(id)}>
              {id === "pages" ? "Pages" : "Chapters"}
            </button>
          ))}
        </div>
      )}
      <div ref={listRef} className="pdf-side__list" key={tab}>
        {tab === "chapters"
          ? chapters.map((item, index) => (
              <button
                key={index}
                type="button"
                className="pdf-side__chapter"
                title={item.title}
                style={{ paddingLeft: 10 + Math.min(item.depth, 6) * 12 }}
                onClick={() => {
                  const url = safeLink(item.url);
                  if (item.dest) onChapter(item.dest);
                  else if (url) void window.spark.openExternal(url);
                }}
              >
                {item.title}
              </button>
            ))
          : Array.from({ length: doc.numPages }, (_, index) => {
              const size = sizes[index] ?? first;
              return (
                <Thumb
                  key={index}
                  doc={doc}
                  page={index + 1}
                  height={Math.round((THUMB_WIDTH * size.h) / size.w)}
                  current={index + 1 === current}
                  queue={queue}
                  go={go}
                />
              );
            })}
      </div>
    </nav>
  );
}

const Thumb = memo(function Thumb({
  doc,
  page,
  height,
  current,
  queue,
  go,
}: {
  doc: PDFDocumentProxy;
  page: number;
  height: number;
  current: boolean;
  queue: React.MutableRefObject<Promise<unknown>>;
  go: React.MutableRefObject<(page: number) => void>;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => setNear(entries[entries.length - 1].isIntersecting), {
      root: el.parentElement,
      rootMargin: "300px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!near) return;
    let gone = false;
    const canvas = document.createElement("canvas");
    const draw = async () => {
      if (gone) return;
      const it = await doc.getPage(page);
      const one = it.getViewport({ scale: 1 });
      const viewport = it.getViewport({ scale: (THUMB_WIDTH * Math.min(window.devicePixelRatio || 1, 2)) / one.width });
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await it.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport }).promise;
      if (!gone) frameRef.current?.replaceChildren(canvas);
    };
    queue.current = queue.current.then(draw).catch(() => undefined);
    return () => {
      gone = true;
      canvas.remove();
      canvas.width = 0;
    };
  }, [near, doc, page, queue]);

  return (
    <button
      ref={ref}
      type="button"
      className="slide-strip__item pdf-side__page"
      data-thumb={page}
      aria-label={`Page ${page}`}
      aria-current={current ? "page" : undefined}
      onClick={() => go.current(page)}
    >
      <span ref={frameRef} className="slide-strip__frame" style={{ width: THUMB_WIDTH, height, background: "#fff" }} />
      <span className="slide-strip__number">{page}</span>
    </button>
  );
});
